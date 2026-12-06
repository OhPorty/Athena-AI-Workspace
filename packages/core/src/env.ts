// Athena often runs as a service, which doesn't read shell startup files, so
// tools installed per user (Rust's ~/.cargo/bin, pip's ~/.local/bin) would be
// missing from its PATH. Add the ones that exist, after what's already there.

import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export const USER_BIN_DIRS = () => [path.join(os.homedir(), ".cargo", "bin"), path.join(os.homedir(), ".local", "bin")];

export function extendPath(env: NodeJS.ProcessEnv = process.env): void {
  const parts = (env.PATH ?? "").split(path.delimiter).filter(Boolean);
  for (const dir of USER_BIN_DIRS()) if (existsSync(dir) && !parts.includes(dir)) parts.push(dir);
  env.PATH = parts.join(path.delimiter);
}
