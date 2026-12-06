// After a turn that changed things: which documents and images it made, so
// clients can offer them as downloads. A bounded walk of the workspace, by
// modification time; source code and folders like node_modules are skipped.

import { promises as fs } from "node:fs";
import path from "node:path";

export const SHOWN_TYPES = new Set([".docx", ".xlsx", ".pptx", ".pdf", ".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".csv"]);
const SKIP = new Set(["node_modules", ".git", "dist", "build", "target", "venv", ".venv", "__pycache__", ".next", "coverage"]);
const MAX_DEPTH = 5;
const MAX_ENTRIES = 5000;
const MAX_FILES = 20;

export interface MadeFile {
  /** Relative to the workspace, with forward slashes. */
  path: string;
  bytes: number;
}

export async function findMadeFiles(cwd: string, since: number): Promise<MadeFile[]> {
  const out: (MadeFile & { mtime: number })[] = [];
  let seen = 0;
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > MAX_DEPTH || seen > MAX_ENTRIES) return;
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const e of entries) {
      if (++seen > MAX_ENTRIES) return;
      const abs = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (!e.name.startsWith(".") && !SKIP.has(e.name)) await walk(abs, depth + 1);
      } else if (e.isFile() && SHOWN_TYPES.has(path.extname(e.name).toLowerCase())) {
        const st = await fs.stat(abs).catch(() => undefined);
        if (st && st.mtimeMs >= since) out.push({ path: path.relative(cwd, abs).split(path.sep).join("/"), bytes: st.size, mtime: st.mtimeMs });
      }
    }
  };
  await walk(cwd, 0);
  return out
    .sort((a, b) => b.mtime - a.mtime)
    .slice(0, MAX_FILES)
    .map(({ path: p, bytes }) => ({ path: p, bytes }));
}
