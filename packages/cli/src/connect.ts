// Find the Athena server, starting it in the background when it isn't running.
// The server keeps running after the terminal app quits, so the web app and
// later sessions can use it; `athena stop` ends it.

import { spawn } from "node:child_process";
import { existsSync, openSync, promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CONFIG_DIR, codeVersion, loadConfig } from "@athena/core";
import { restartService, serviceState, startService, stopService, UNIT_PATH } from "./service.ts";
import { AthenaClient, DEFAULT_PORT, TOKEN_PATH } from "@athena/server";

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "athena.js");
export const SERVER_LOG = path.join(CONFIG_DIR, "server.log");

export async function health(port: number): Promise<{ version?: number; busy?: boolean; startedAt?: number } | undefined> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(1000) });
    const body = (await res.json()) as { name?: string; version?: number; busy?: boolean; startedAt?: number };
    return res.ok && body.name === "athena" ? body : undefined;
  } catch {
    return undefined;
  }
}
const healthy = async (port: number) => !!(await health(port));

const PORT = Number(process.env.ATHENA_PORT) || DEFAULT_PORT;

export const BIN_PATH = BIN;

/** Whether the systemd service runs the server on this port (it uses the configured one). */
async function viaService(port: number): Promise<boolean> {
  if (!existsSync(UNIT_PATH)) return false;
  const cfg = await loadConfig();
  return port === (cfg.server?.port ?? DEFAULT_PORT);
}

async function waitUntil(ok: () => Promise<boolean>, ms: number, what: string) {
  const deadline = Date.now() + ms;
  while (!(await ok())) {
    if (Date.now() > deadline) throw new Error(`The Athena server didn't ${what}. See ${SERVER_LOG}.`);
    await new Promise((r) => setTimeout(r, 250));
  }
}

/** Start the server without a terminal: through the service when there is one, else as a detached process. */
export async function startServerInBackground(port: number = PORT): Promise<"service" | "process"> {
  port = Number(process.env.ATHENA_PORT) || port || DEFAULT_PORT;
  let how: "service" | "process";
  if (await viaService(port)) {
    const r = await startService();
    if (!r.ok) throw new Error(`systemctl couldn't start the Athena service: ${r.out}`);
    how = "service";
  } else {
    await fs.mkdir(CONFIG_DIR, { recursive: true });
    const log = openSync(SERVER_LOG, "a");
    const child = spawn(process.execPath, [BIN, "serve", "--foreground", "--port", String(port)], {
      detached: true,
      stdio: ["ignore", log, log],
      env: process.env,
    });
    child.unref();
    how = "process";
  }
  await waitUntil(() => healthy(port), 20_000, "start");
  return how;
}

export async function ensureServer(port: number = PORT, onStarting?: () => void): Promise<AthenaClient> {
  port = Number(process.env.ATHENA_PORT) || port || DEFAULT_PORT;
  // A server started before Athena was updated runs the old code: restart it, unless it's mid-reply.
  const h = await health(port);
  if (h && (h.version ?? 0) < codeVersion() && !h.busy) {
    onStarting?.();
    if (await viaService(port)) {
      await restartService();
      await waitUntil(async () => ((await health(port))?.version ?? 0) >= codeVersion(), 20_000, "restart");
    } else {
      await stopServer(port);
      const until = Date.now() + 10_000;
      while ((await healthy(port)) && Date.now() < until) await new Promise((r) => setTimeout(r, 200));
    }
  }
  if (!(await healthy(port))) {
    if (!h) onStarting?.();
    await startServerInBackground(port);
  }
  const token = (await fs.readFile(TOKEN_PATH, "utf8")).trim();
  return new AthenaClient(`http://127.0.0.1:${port}`, token);
}

export async function stopServer(port: number = PORT): Promise<boolean> {
  port = Number(process.env.ATHENA_PORT) || port || DEFAULT_PORT;
  if (!(await healthy(port))) return false;
  // Stopped through systemd, so the service knows it was meant to stop.
  if ((await viaService(port)) && (await serviceState()).active) {
    await stopService();
    return true;
  }
  const token = (await fs.readFile(TOKEN_PATH, "utf8")).trim();
  await fetch(`http://127.0.0.1:${port}/api/shutdown`, { method: "POST", headers: { authorization: `Bearer ${token}` } }).catch(() => undefined);
  return true;
}
