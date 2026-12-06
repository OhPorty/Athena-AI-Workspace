// Running the server as a systemd user service: started at boot, restarted if
// it crashes, kept running after logging out (systemd "linger"). `athena
// serve` sets it up unless config server.startAtLogin is false, in which case
// it takes the service away again and runs the server as a background process.

import { execFile } from "node:child_process";
import { existsSync, promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { CONFIG_DIR } from "@athena/core";

const run = promisify(execFile);
export const UNIT = "athena.service";
export const UNIT_PATH = path.join(os.homedir(), ".config", "systemd", "user", UNIT);
/** Optional KEY=value lines (API keys you keep in the environment) for the service. */
export const ENV_FILE = path.join(CONFIG_DIR, "env");

async function sh(cmd: string, args: string[]): Promise<{ ok: boolean; out: string }> {
  try {
    const { stdout } = await run(cmd, args, { timeout: 15_000 });
    return { ok: true, out: stdout.trim() };
  } catch (e) {
    const err = e as { stdout?: string; stderr?: string; message: string };
    return { ok: false, out: (err.stdout || err.stderr || err.message).trim() };
  }
}

export async function systemdAvailable(): Promise<boolean> {
  if (process.platform !== "linux") return false;
  const r = await sh("systemctl", ["--user", "is-system-running"]);
  return r.ok || /running|degraded|starting/.test(r.out);
}

export function unitText(bin: string, log: string): string {
  return `# Made by \`athena serve\`. Turn it off with: athena config server.startAtLogin off (then athena serve)
[Unit]
Description=Athena server
After=network-online.target

[Service]
ExecStart=${process.execPath} ${bin} serve --foreground
Restart=on-failure
RestartSec=3
WorkingDirectory=%h
Environment=PATH=${process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin"}
EnvironmentFile=-${ENV_FILE}
StandardOutput=append:${log}
StandardError=append:${log}

[Install]
WantedBy=default.target
`;
}

export interface ServiceState {
  installed: boolean;
  enabled: boolean;
  active: boolean;
  linger: boolean;
}

export async function serviceState(): Promise<ServiceState> {
  const installed = existsSync(UNIT_PATH);
  const [enabled, active, linger] = await Promise.all([
    installed ? sh("systemctl", ["--user", "is-enabled", UNIT]) : Promise.resolve({ ok: false, out: "" }),
    installed ? sh("systemctl", ["--user", "is-active", UNIT]) : Promise.resolve({ ok: false, out: "" }),
    sh("loginctl", ["show-user", os.userInfo().username, "-p", "Linger"]),
  ]);
  return { installed, enabled: enabled.out === "enabled", active: active.out === "active", linger: /Linger=yes/.test(linger.out) };
}

/** Write (or update) the unit, enable it and make sure linger is on. Returns notes for the person. */
export async function installService(bin: string, log: string): Promise<string[]> {
  const notes: string[] = [];
  const text = unitText(bin, log);
  const old = await fs.readFile(UNIT_PATH, "utf8").catch(() => "");
  if (old !== text) {
    await fs.mkdir(path.dirname(UNIT_PATH), { recursive: true });
    await fs.writeFile(UNIT_PATH, text);
    await sh("systemctl", ["--user", "daemon-reload"]);
    notes.push(old ? "Updated the Athena service." : "Installed the Athena service: it starts at boot and restarts if it stops unexpectedly.");
  }
  const en = await sh("systemctl", ["--user", "enable", UNIT]);
  if (!en.ok) notes.push(`Couldn't enable the service: ${en.out}`);
  const state = await serviceState();
  if (!state.linger) {
    const l = await sh("loginctl", ["enable-linger", os.userInfo().username]);
    if (l.ok) notes.push("Turned on linger, so Athena keeps running after you log out.");
    else notes.push(`To keep Athena running after you log out, run once: sudo loginctl enable-linger ${os.userInfo().username}`);
  }
  return notes;
}

export async function removeService(): Promise<string[]> {
  if (!existsSync(UNIT_PATH)) return [];
  await sh("systemctl", ["--user", "disable", "--now", UNIT]);
  await fs.unlink(UNIT_PATH);
  await sh("systemctl", ["--user", "daemon-reload"]);
  return ["Removed the Athena service (server.startAtLogin is off). The server now runs as a background process until you stop it or log out."];
}

export const startService = () => sh("systemctl", ["--user", "start", UNIT]);
export const restartService = () => sh("systemctl", ["--user", "restart", UNIT]);
export const stopService = () => sh("systemctl", ["--user", "stop", UNIT]);
