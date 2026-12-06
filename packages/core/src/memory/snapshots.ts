// Undo: before a turn first changes the workspace, Athena records the
// workspace in a private git store outside the project. Restoring brings
// every file back to that moment, removing files created since. It works
// whether or not the project uses git, and never touches the project's own
// git history (the project's .gitignore is respected, its .git folder is
// skipped).

import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";

const IDENTITY = ["-c", "user.name=Athena", "-c", "user.email=athena@localhost", "-c", "core.autocrlf=false", "-c", "commit.gpgsign=false"];

export class Snapshots {
  constructor(
    private gitDir: string,
    private workTree: string,
  ) {}

  private git(args: string[], timeoutMs = 120_000): Promise<string> {
    return new Promise((resolve, reject) => {
      execFile(
        "git",
        [...IDENTITY, `--git-dir=${this.gitDir}`, `--work-tree=${this.workTree}`, ...args],
        { cwd: this.workTree, timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 },
        (err, stdout, stderr) => (err ? reject(new Error(stderr.trim() || err.message)) : resolve(stdout)),
      );
    });
  }

  private async ensure() {
    try {
      await fs.stat(path.join(this.gitDir, "HEAD"));
    } catch {
      await fs.mkdir(this.gitDir, { recursive: true });
      await this.git(["init", "--quiet"]);
    }
  }

  /** Record the workspace as it is now. Returns the snapshot id. */
  async take(label: string): Promise<string> {
    await this.ensure();
    await this.git(["add", "--all", "--", "."]);
    await this.git(["commit", "--quiet", "--allow-empty", "--no-verify", "-m", label]);
    return (await this.git(["rev-parse", "HEAD"])).trim();
  }

  /**
   * Put the workspace back to a snapshot. The current state is recorded first,
   * so an undo can itself be undone.
   */
  async restore(id: string): Promise<{ restored: string[]; removed: string[]; before: string }> {
    const before = await this.take(`before restoring ${id.slice(0, 8)}`);
    const added = (await this.git(["diff", "--name-only", "--diff-filter=A", id, before])).split("\n").filter(Boolean);
    const changed = (await this.git(["diff", "--name-only", "--diff-filter=MDT", id, before])).split("\n").filter(Boolean);
    for (const file of added) await fs.rm(path.join(this.workTree, file), { force: true });
    if (changed.length) await this.git(["checkout", id, "--", ...changed]);
    await removeEmptyDirs(this.workTree, added);
    return { restored: changed, removed: added, before };
  }
}

async function removeEmptyDirs(root: string, files: string[]) {
  const dirs = [...new Set(files.map((f) => path.dirname(f)).filter((d) => d !== "."))].sort((a, b) => b.length - a.length);
  for (const d of dirs) {
    try {
      await fs.rmdir(path.join(root, d));
    } catch {
      /* not empty or gone */
    }
  }
}
