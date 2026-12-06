// Which code files a command (or anything else that isn't write or edit)
// changed. Models also change files with sed, scripts or generators, and what
// holds for an edit has to hold for those: by the files, not by the tool.

import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";

const SKIP = new Set(["node_modules", "dist", "build", "out", "target", "coverage", "vendor", "__pycache__", "venv", "env", "site-packages", "bower_components"]);
const CODE = /\.(m?js|cjs|jsx|tsx?|mts|cts|html?|css|py|rs|go|java|kt|cs|c|cc|cpp|h|hpp|glsl|vert|frag|wgsl|sh|bash|rb|php|swift|lua|vue|svelte|sql)$/i;
/** A folder with more than this isn't a project (a home folder, say); it isn't watched. */
const MAX_FILES = 12_000;

type Files = Map<string, string>;

export interface Changes {
  changed: string[];
  deleted: string[];
  /** Written again with what was in them already. */
  same: string[];
}

async function look(root: string): Promise<Files | undefined> {
  const files: Files = new Map();
  let seen = 0;
  const walk = async (dir: string, depth: number): Promise<boolean> => {
    if (depth > 12) return true;
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    if ((seen += entries.length) > MAX_FILES * 4) return false;
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (!SKIP.has(e.name) && !e.name.startsWith(".") && !(await walk(p, depth + 1))) return false;
      } else if (e.isFile() && CODE.test(e.name)) {
        if (files.size >= MAX_FILES) return false;
        const st = await fs.stat(p).catch(() => undefined);
        if (st) files.set(p, `${st.mtimeMs}:${st.size}`);
      }
    }
    return true;
  };
  return (await walk(root, 0)) ? files : undefined;
}

export class FileWatch {
  private files?: Files;
  private off = false;
  /** What changed files held, to tell a change from the same thing written again. */
  private held = new Map<string, string>();

  constructor(private root: string) {}

  /** From now on, changes are what differs from this. */
  async start(): Promise<void> {
    if (this.off || this.files) return;
    this.files = await look(this.root);
    if (!this.files) this.off = true;
  }

  /** What changed since the last time (absolute paths, newest first), and from here on it counts as seen. */
  async changes(): Promise<Changes> {
    const before = this.files;
    if (!before) return { changed: [], deleted: [], same: [] };
    const now = await look(this.root);
    if (!now) {
      this.off = true;
      this.files = undefined;
      return { changed: [], deleted: [], same: [] };
    }
    this.files = now;
    const changed = [...now].filter(([p, v]) => before.get(p) !== v).sort((a, b) => parseFloat(b[1]) - parseFloat(a[1]));
    const out: Changes = { changed: [], deleted: [...before.keys()].filter((p) => !now.has(p)), same: [] };
    for (const p of out.deleted) this.held.delete(p);
    for (const [p] of changed) {
      const text = await fs.readFile(p).catch(() => undefined);
      const hash = text && createHash("sha256").update(text).digest("hex");
      (hash && this.held.get(p) === hash ? out.same : out.changed).push(p);
      if (hash) this.held.set(p, hash);
    }
    return out;
  }
}
