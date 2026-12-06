// Research runs, kept per account: a question and its follow-ups form a thread.

import { mkdirSync } from "node:fs";
import path from "node:path";
import type { DatabaseSync as DB } from "node:sqlite";
import type { ResearchRun } from "./pipeline.ts";

const { DatabaseSync } = await import("node:sqlite");

export class ResearchStore {
  private db: DB;

  constructor(file: string) {
    if (file !== ":memory:") mkdirSync(path.dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS research_runs (id TEXT PRIMARY KEY, account_id TEXT, root_id TEXT, status TEXT, created_at REAL, data TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS research_owner ON research_runs(account_id, created_at);
    `);
  }

  save(run: ResearchRun) {
    this.db
      .prepare("INSERT INTO research_runs (id, account_id, root_id, status, created_at, data) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET status = excluded.status, data = excluded.data")
      .run(run.id, run.accountId ?? null, run.rootId ?? null, run.status, run.createdAt, JSON.stringify(run));
  }

  get(id: string): ResearchRun | undefined {
    const r = this.db.prepare("SELECT data FROM research_runs WHERE id = ?").get(id) as { data: string } | undefined;
    return r && (JSON.parse(r.data) as ResearchRun);
  }

  list(accountId: string | undefined): ResearchRun[] {
    return (this.db.prepare("SELECT data FROM research_runs WHERE account_id IS ? ORDER BY created_at").all(accountId ?? null) as { data: string }[]).map((r) => JSON.parse(r.data) as ResearchRun);
  }

  /** The first question and every follow-up under it, oldest first. */
  thread(id: string): ResearchRun[] {
    const run = this.get(id);
    if (!run) return [];
    const root = run.rootId ?? run.id;
    return this.list(run.accountId).filter((r) => r.id === root || r.rootId === root);
  }

  delete(id: string) {
    this.db.prepare("DELETE FROM research_runs WHERE id = ? OR root_id = ?").run(id, id);
  }

  /** Runs that were going when the server stopped aren't going now. */
  markInterrupted() {
    for (const r of this.db.prepare("SELECT data FROM research_runs WHERE status IN ('queued', 'running')").all() as { data: string }[]) {
      const run = JSON.parse(r.data) as ResearchRun;
      Object.assign(run, { status: "error", error: "Athena was restarted while this was running.", finishedAt: Date.now() });
      this.save(run);
    }
  }
}

const stores = new Map<string, ResearchStore>();
export function openResearch(file: string): ResearchStore {
  let s = stores.get(file);
  if (!s) {
    s = new ResearchStore(file);
    stores.set(file, s);
  }
  return s;
}
