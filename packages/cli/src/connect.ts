// Find the Athena server, starting it in the background when it isn't running.
// The server keeps running after the terminal app quits, so the web app and
// later sessions can use it; `athena stop` ends it.

import { spawn } from "node:child_process";
import { openSync, promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CONFIG_DIR, codeVersion } from "@athena/core";
import { AthenaClient, DEFAULT_PORT, TOKEN_PATH } from "@athena/server";

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "athena.js");
export const SERVER_LOG = path.join(CONFIG_DIR, "server.log");

async function health(port: number): Promise<{ version?: number; busy?: boolean } | undefined> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(1000) });
    const body = (await res.json()) as { name?: string; version?: number; busy?: boolean };
    return res.ok && body.name === "athena" ? body : undefined;
  } catch {
    return undefined;
  }
}
const healthy = async (port: number) => !!(await health(port));

const PORT = Number(process.env.ATHENA_PORT) || DEFAULT_PORT;

export async function ensureServer(port: number = PORT, onStarting?: () => void): Promise<AthenaClient> {
  port = Number(process.env.ATHENA_PORT) || port || DEFAULT_PORT;
  // A server started before Athena was updated runs the old code: restart it, unless it's mid-reply.
  const h = await health(port);
  let announced = false;
  if (h && (h.version ?? 0) < codeVersion() && !h.busy) {
    onStarting?.();
    announced = true;
    await stopServer(port);
    const until = Date.now() + 10_000;
    while ((await healthy(port)) && Date.now() < until) await new Promise((r) => setTimeout(r, 200));
  }
  if (!(await healthy(port))) {
    if (!announced) onStarting?.();
    await fs.mkdir(CONFIG_DIR, { recursive: true });
    const log = openSync(SERVER_LOG, "a");
    const child = spawn(process.execPath, [BIN, "serve", "--port", String(port)], {
      detached: true,
      stdio: ["ignore", log, log],
      env: process.env,
    });
    child.unref();
    const deadline = Date.now() + 20_000;
    while (!(await healthy(port))) {
      if (Date.now() > deadline) throw new Error(`The Athena server didn't start. See ${SERVER_LOG}.`);
      await new Promise((r) => setTimeout(r, 250));
    }
  }
  const token = (await fs.readFile(TOKEN_PATH, "utf8")).trim();
  return new AthenaClient(`http://127.0.0.1:${port}`, token);
}

export async function stopServer(port: number = PORT): Promise<boolean> {
  port = Number(process.env.ATHENA_PORT) || port || DEFAULT_PORT;
  if (!(await healthy(port))) return false;
  const token = (await fs.readFile(TOKEN_PATH, "utf8")).trim();
  await fetch(`http://127.0.0.1:${port}/api/shutdown`, { method: "POST", headers: { authorization: `Bearer ${token}` } }).catch(() => undefined);
  return true;
}
