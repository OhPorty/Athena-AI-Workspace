// Which version of Athena's code is on disk: the newest change time of its
// source files. The server reports the version it started with, so clients can
// tell when it's running older code than what's installed (and restart it).

import { readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const PACKAGES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

function newest(dir: string): number {
  let t = 0;
  let entries: import("node:fs").Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const e of entries) {
    if (e.name === "node_modules" || e.name === "dist" || e.name.startsWith(".")) continue;
    const p = path.join(dir, e.name);
    t = Math.max(t, e.isDirectory() ? newest(p) : statSync(p).mtimeMs);
  }
  return t;
}

/** A number that grows whenever the engine, server or terminal app code changes. */
export function codeVersion(): number {
  return Math.floor(Math.max(...["core", "server", "cli"].map((p) => newest(path.join(PACKAGES, p, "src")))));
}
