// Lossless storage for conversations: every message exactly as it happened,
// plus the summaries LCM writes over them. One SQLite file for all
// workspaces; every row carries its session id, and every query is scoped by
// it, so conversations never mix. Each session also records a hash of its
// workspace path.

import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, realpathSync } from "node:fs";
import path from "node:path";
import type { DatabaseSync as DB } from "node:sqlite";
import type { ImagePart, Message, ToolCall, Usage } from "../providers/types.ts";

// node:sqlite prints an "experimental" warning on first use; it's stable enough for this and the warning is noise.
const originalEmit = process.emitWarning;
process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
  const text = typeof warning === "string" ? warning : warning.message;
  if (/SQLite is an experimental feature/.test(text)) return;
  return (originalEmit as (...a: unknown[]) => void).call(process, warning, ...rest);
}) as typeof process.emitWarning;
const { DatabaseSync } = await import("node:sqlite");

export interface StoredMessage {
  seq: number;
  turn: number;
  message: Message;
  /** True once its tool output has been replaced by a stub in the model's context. */
  compacted: boolean;
  /** Summary node that covers this message, if any. */
  coveredBy?: number;
}

export interface SummaryNode {
  id: number;
  summary: string;
  level: number;
  coversSeqs: number[];
  coversNodes: number[];
  coveredBy?: number;
}

export interface TurnRecord {
  turn: number;
  /** The model this turn ran on (a conversation can switch between turns). */
  model: string;
  tier?: string;
  thinking?: string;
  contextWindow?: number;
}

/** One call to the model. */
/** One model step as stored: tokens (prompt ones include `cached`), and times in ms. */
export interface RoundStat {
  turn: number;
  round: number;
  outcome: string;
  input?: number;
  cached?: number;
  output?: number;
  firstMs?: number;
  totalMs: number;
  promptMs?: number;
  outputMs?: number;
  at: number;
}

export interface RoundStats {
  recent: RoundStat[];
  /** `outputPerSec` and `readPerSec` (uncached prompt tokens read a second) over the steps whose engine timed them. */
  totals: { rounds: number; input: number; cached: number; output: number; totalMs: number; outputPerSec?: number; readPerSec?: number; firstMs?: number; since?: number };
}

export interface RoundRecord {
  turn: number;
  round: number;
  model: string;
  /** The stop reason, or "repeated", "aborted" or "error". */
  outcome: string;
  error?: string;
  toolCalls: number;
  toolsOffered: number;
  /** What Athena thought it was sending: the messages, and the tools' descriptions. */
  estTokens: number;
  estToolTokens: number;
  usage?: Usage;
  /** Time to the first piece of the reply, and to its end. */
  firstMs?: number;
  totalMs: number;
}

export interface SessionInfo {
  id: string;
  workspace: string;
  workspaceHash: string;
  model: string;
  createdAt: number;
  lastActive: number;
  title?: string;
  /** The session's permission mode. */
  mode?: string;
  /** The account that owns it (none for sessions from before accounts existed). */
  accountId?: string;
  settings?: SessionSettings;
  /**
   * Who can drive it: "web" (started on the website), "terminal" (started in a terminal; the website watches),
   * "remote" (a terminal ran athena rc: the website can drive it too), "ended" (that terminal closed).
   * Missing on older sessions, which count as "web".
   */
  control?: SessionControl;
}

export type SessionControl = "web" | "terminal" | "remote" | "ended";

export interface SessionSettings {
  thinking?: string;
  contextWindow?: number;
}

export function workspaceHash(workspace: string): string {
  let real = workspace;
  try {
    real = realpathSync(workspace);
  } catch {
    /* not on disk; hash the path as given */
  }
  return createHash("sha256").update(real).digest("hex").slice(0, 16);
}

export class MemoryStore {
  private db: DB;

  constructor(file: string) {
    if (file !== ":memory:") mkdirSync(path.dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        workspace TEXT NOT NULL,
        workspace_hash TEXT NOT NULL,
        model TEXT NOT NULL,
        title TEXT,
        created_at REAL NOT NULL,
        last_active REAL NOT NULL
      );
      CREATE INDEX IF NOT EXISTS sessions_by_workspace ON sessions (workspace_hash, last_active);
      CREATE TABLE IF NOT EXISTS messages (
        session_id TEXT NOT NULL REFERENCES sessions(id),
        seq INTEGER NOT NULL,
        turn INTEGER NOT NULL,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        tool_calls TEXT,
        tool_call_id TEXT,
        tool_name TEXT,
        is_error INTEGER NOT NULL DEFAULT 0,
        thinking TEXT,
        compacted INTEGER NOT NULL DEFAULT 0,
        covered_by INTEGER,
        created_at REAL NOT NULL,
        PRIMARY KEY (session_id, seq)
      );
      CREATE TABLE IF NOT EXISTS nodes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL REFERENCES sessions(id),
        summary TEXT NOT NULL,
        level INTEGER NOT NULL,
        covers_seqs TEXT NOT NULL,
        covers_nodes TEXT NOT NULL,
        covered_by INTEGER,
        created_at REAL NOT NULL
      );
      CREATE INDEX IF NOT EXISTS nodes_by_session ON nodes (session_id);
    `);
    const cols = (this.db.prepare("PRAGMA table_info(sessions)").all() as { name: string }[]).map((c) => c.name);
    if (!cols.includes("mode")) this.db.exec("ALTER TABLE sessions ADD COLUMN mode TEXT");
    if (!cols.includes("account_id")) this.db.exec("ALTER TABLE sessions ADD COLUMN account_id TEXT");
    if (!cols.includes("settings")) this.db.exec("ALTER TABLE sessions ADD COLUMN settings TEXT");
    if (!cols.includes("control")) this.db.exec("ALTER TABLE sessions ADD COLUMN control TEXT");
    if (!cols.includes("checks")) this.db.exec("ALTER TABLE sessions ADD COLUMN checks TEXT");
    if (!cols.includes("trials")) this.db.exec("ALTER TABLE sessions ADD COLUMN trials TEXT");
    if (!cols.includes("working_notes")) this.db.exec("ALTER TABLE sessions ADD COLUMN working_notes TEXT");
    const msgCols = (this.db.prepare("PRAGMA table_info(messages)").all() as { name: string }[]).map((c) => c.name);
    if (!msgCols.includes("images")) this.db.exec("ALTER TABLE messages ADD COLUMN images TEXT");
    // What each turn ran on and how it ended, and what each model call cost. A turn with no reason yet is either
    // still running or was cut off with the server.
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS turns (
        session_id TEXT NOT NULL REFERENCES sessions(id),
        turn INTEGER NOT NULL,
        model TEXT NOT NULL,
        tier TEXT,
        thinking TEXT,
        context_window INTEGER,
        reason TEXT,
        error TEXT,
        started_at REAL NOT NULL,
        ended_at REAL,
        PRIMARY KEY (session_id, turn)
      );
      CREATE TABLE IF NOT EXISTS rounds (
        session_id TEXT NOT NULL REFERENCES sessions(id),
        turn INTEGER NOT NULL,
        round INTEGER NOT NULL,
        model TEXT NOT NULL,
        outcome TEXT NOT NULL,
        error TEXT,
        tool_calls INTEGER NOT NULL,
        tools_offered INTEGER NOT NULL,
        est_tokens INTEGER NOT NULL,
        est_tool_tokens INTEGER NOT NULL,
        input_tokens INTEGER,
        cached_tokens INTEGER,
        output_tokens INTEGER,
        first_ms INTEGER,
        total_ms INTEGER NOT NULL,
        load_ms INTEGER,
        prompt_ms INTEGER,
        output_ms INTEGER,
        created_at REAL NOT NULL,
        PRIMARY KEY (session_id, turn, round)
      );
    `);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS model_levels (
        model TEXT PRIMARY KEY,
        levels TEXT NOT NULL,
        seen_at REAL NOT NULL
      );
    `);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS snapshots (
        session_id TEXT NOT NULL REFERENCES sessions(id),
        turn INTEGER NOT NULL,
        snapshot TEXT NOT NULL,
        undone INTEGER NOT NULL DEFAULT 0,
        created_at REAL NOT NULL
      );
    `);
  }

  startTurn(sessionId: string, t: TurnRecord) {
    this.db
      .prepare("INSERT OR REPLACE INTO turns (session_id, turn, model, tier, thinking, context_window, started_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(sessionId, t.turn, t.model, t.tier ?? null, t.thinking ?? null, t.contextWindow ?? null, Date.now());
  }

  endTurn(sessionId: string, turn: number, reason: string, error?: string) {
    this.db.prepare("UPDATE turns SET reason = ?, error = ?, ended_at = ? WHERE session_id = ? AND turn = ?").run(reason, error ?? null, Date.now(), sessionId, turn);
  }

  addRound(sessionId: string, r: RoundRecord) {
    const int = (n: number | undefined) => (n === undefined || !Number.isFinite(n) ? null : Math.round(n));
    this.db
      .prepare(
        `INSERT OR REPLACE INTO rounds (session_id, turn, round, model, outcome, error, tool_calls, tools_offered, est_tokens, est_tool_tokens,
         input_tokens, cached_tokens, output_tokens, first_ms, total_ms, load_ms, prompt_ms, output_ms, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        sessionId, r.turn, r.round, r.model, r.outcome, r.error ?? null, r.toolCalls, r.toolsOffered, r.estTokens, r.estToolTokens,
        int(r.usage?.inputTokens), int(r.usage?.cachedTokens), int(r.usage?.outputTokens), int(r.firstMs), Math.round(r.totalMs),
        int(r.usage?.loadMs), int(r.usage?.promptMs), int(r.usage?.outputMs), Date.now(),
      );
  }

  /**
   * The conversation's latest model steps (at most `limit`, oldest first) with what each took, and totals over all of
   * them. Prompt tokens include the cached ones.
   */
  roundStats(sessionId: string, limit = 30): RoundStats {
    const recent = (
      this.db
        .prepare(
          `SELECT turn, round, outcome, input_tokens AS input, cached_tokens AS cached, output_tokens AS output, first_ms AS firstMs,
           total_ms AS totalMs, prompt_ms AS promptMs, output_ms AS outputMs, created_at AS at
           FROM rounds WHERE session_id = ? ORDER BY turn DESC, round DESC LIMIT ?`,
        )
        .all(sessionId, limit) as unknown as RoundStat[]
    ).reverse();
    const t = this.db
      .prepare(
        `SELECT COUNT(*) AS rounds, COALESCE(SUM(input_tokens), 0) AS input, COALESCE(SUM(cached_tokens), 0) AS cached,
         COALESCE(SUM(output_tokens), 0) AS output, COALESCE(SUM(total_ms), 0) AS totalMs,
         SUM(CASE WHEN output_ms > 0 THEN output_tokens END) AS timedOutput, SUM(CASE WHEN output_ms > 0 THEN output_ms END) AS outputMs,
         SUM(CASE WHEN prompt_ms > 0 THEN input_tokens - COALESCE(cached_tokens, 0) END) AS timedRead, SUM(CASE WHEN prompt_ms > 0 THEN prompt_ms END) AS promptMs,
         AVG(first_ms) AS firstMs, MIN(created_at) AS since
         FROM rounds WHERE session_id = ?`,
      )
      .get(sessionId) as unknown as Record<string, number | null>;
    const rate = (tokens: number | null, ms: number | null) => (tokens && ms ? Math.round((tokens / ms) * 10_000) / 10 : undefined);
    return {
      recent: recent.map((r) => Object.fromEntries(Object.entries(r).filter(([, v]) => v !== null)) as RoundStat),
      totals: {
        rounds: t.rounds ?? 0, input: t.input ?? 0, cached: t.cached ?? 0, output: t.output ?? 0, totalMs: t.totalMs ?? 0,
        outputPerSec: rate(t.timedOutput ?? null, t.outputMs ?? null), readPerSec: rate(t.timedRead ?? null, t.promptMs ?? null),
        firstMs: t.firstMs === null || t.firstMs === undefined ? undefined : Math.round(t.firstMs), since: t.since ?? undefined,
      },
    };
  }

  /** Changes tried in vain at a fault that is still there (see tools/trials.ts). */
  setTrials(sessionId: string, trials: string | null) {
    this.db.prepare("UPDATE sessions SET trials = ? WHERE id = ?").run(trials, sessionId);
  }

  /** The checks of what the person asked for (see checks/book.ts). */
  setChecks(sessionId: string, checks: string) {
    this.db.prepare("UPDATE sessions SET checks = ? WHERE id = ?").run(checks, sessionId);
  }

  checks(sessionId: string): string | undefined {
    return (this.db.prepare("SELECT checks FROM sessions WHERE id = ?").get(sessionId) as { checks: string | null } | undefined)?.checks ?? undefined;
  }

  /** The model's working notes for the conversation (see ConversationMemory.updateNotes), as JSON. */
  setWorkingNotes(sessionId: string, notes: string) {
    this.db.prepare("UPDATE sessions SET working_notes = ? WHERE id = ?").run(notes, sessionId);
  }

  workingNotes(sessionId: string): string | undefined {
    return (this.db.prepare("SELECT working_notes FROM sessions WHERE id = ?").get(sessionId) as { working_notes: string | null } | undefined)?.working_notes ?? undefined;
  }

  trials(sessionId: string): string | undefined {
    return (this.db.prepare("SELECT trials FROM sessions WHERE id = ?").get(sessionId) as { trials: string | null } | undefined)?.trials ?? undefined;
  }

  addSnapshot(sessionId: string, turn: number, snapshot: string) {
    this.db.prepare("INSERT INTO snapshots (session_id, turn, snapshot, created_at) VALUES (?, ?, ?, ?)").run(sessionId, turn, snapshot, Date.now());
  }

  /** The newest snapshot not yet undone: the state before the latest turn that changed files. */
  lastSnapshot(sessionId: string): { turn: number; snapshot: string } | undefined {
    return this.db
      .prepare("SELECT turn, snapshot FROM snapshots WHERE session_id = ? AND undone = 0 ORDER BY turn DESC, created_at DESC LIMIT 1")
      .get(sessionId) as { turn: number; snapshot: string } | undefined;
  }

  markUndone(sessionId: string, turn: number) {
    this.db.prepare("UPDATE snapshots SET undone = 1 WHERE session_id = ? AND turn = ?").run(sessionId, turn);
  }

  /** Per-conversation settings (thinking level, context window) and the model in use. */
  setSettings(sessionId: string, model: string, settings: SessionSettings) {
    this.db.prepare("UPDATE sessions SET model = ?, settings = ? WHERE id = ?").run(model, JSON.stringify(settings), sessionId);
  }

  setControl(sessionId: string, control: SessionControl) {
    this.db.prepare("UPDATE sessions SET control = ? WHERE id = ?").run(control, sessionId);
  }

  /** The thinking levels a model's engine reported ("provider:model"), kept so they're known while it isn't loaded. */
  thinkingLevels(model: string): string[] | undefined {
    const row = this.db.prepare("SELECT levels FROM model_levels WHERE model = ?").get(model) as { levels: string } | undefined;
    return row ? (JSON.parse(row.levels) as string[]) : undefined;
  }

  /** All models' reported thinking levels, by "provider:model". */
  allThinkingLevels(): Record<string, string[]> {
    const rows = this.db.prepare("SELECT model, levels FROM model_levels").all() as { model: string; levels: string }[];
    return Object.fromEntries(rows.map((r) => [r.model, JSON.parse(r.levels) as string[]]));
  }

  saveThinkingLevels(model: string, levels: string[]) {
    this.db.prepare("INSERT OR REPLACE INTO model_levels (model, levels, seen_at) VALUES (?, ?, ?)").run(model, JSON.stringify(levels), Date.now());
  }

  setMode(sessionId: string, mode: string) {
    this.db.prepare("UPDATE sessions SET mode = ? WHERE id = ?").run(mode, sessionId);
  }

  createSession(workspace: string, model: string, accountId?: string): SessionInfo {
    const now = Date.now();
    const info: SessionInfo = { id: randomUUID(), workspace, workspaceHash: workspaceHash(workspace), model, createdAt: now, lastActive: now, accountId };
    this.db
      .prepare("INSERT INTO sessions (id, workspace, workspace_hash, model, created_at, last_active, account_id) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(info.id, info.workspace, info.workspaceHash, info.model, now, now, accountId ?? null);
    return info;
  }

  getSession(id: string): SessionInfo | undefined {
    const row = this.db.prepare("SELECT * FROM sessions WHERE id = ?").get(id) as Record<string, any> | undefined;
    return row ? toSession(row) : undefined;
  }

  /**
   * Sessions, newest first; only one workspace's when given. With an account,
   * only that account's sessions (sessions from before accounts existed count
   * as the owner's, so pass includeUnowned for the owner).
   */
  listSessions(workspace?: string, limit = 100, account?: { id: string; includeUnowned?: boolean }): SessionInfo[] {
    const where: string[] = [];
    const params: (string | number)[] = [];
    if (workspace) {
      where.push("workspace_hash = ?");
      params.push(workspaceHash(workspace));
    }
    if (account) {
      where.push(account.includeUnowned ? "(account_id = ? OR account_id IS NULL)" : "account_id = ?");
      params.push(account.id);
    }
    const sql = `SELECT * FROM sessions ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY last_active DESC LIMIT ?`;
    return (this.db.prepare(sql).all(...params, limit) as Record<string, any>[]).map(toSession);
  }

  /** The most recently used session for a workspace. */
  latestSession(workspace: string): SessionInfo | undefined {
    const row = this.db
      .prepare("SELECT * FROM sessions WHERE workspace_hash = ? ORDER BY last_active DESC LIMIT 1")
      .get(workspaceHash(workspace)) as Record<string, any> | undefined;
    return row ? toSession(row) : undefined;
  }

  /**
   * Delete a conversation for good: its messages, summaries and undo records.
   * Returns the images it used that no other conversation uses (the caller removes their files).
   */
  deleteSession(sessionId: string): { deleted: boolean; unusedImages: string[] } {
    const refs = new Set<string>();
    for (const r of this.db.prepare("SELECT images FROM messages WHERE session_id = ? AND images IS NOT NULL").all(sessionId) as { images: string }[]) {
      for (const im of JSON.parse(r.images) as { ref?: string }[]) if (im.ref) refs.add(im.ref);
    }
    let deleted = false;
    this.db.exec("BEGIN");
    try {
      for (const table of ["messages", "nodes", "snapshots", "turns", "rounds"]) this.db.prepare(`DELETE FROM ${table} WHERE session_id = ?`).run(sessionId);
      deleted = Number(this.db.prepare("DELETE FROM sessions WHERE id = ?").run(sessionId).changes) > 0;
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
    const stillUsed = this.db.prepare("SELECT 1 FROM messages WHERE images LIKE ? LIMIT 1");
    return { deleted, unusedImages: [...refs].filter((ref) => !stillUsed.get(`%${ref}%`)) };
  }

  setTitle(sessionId: string, title: string) {
    this.db.prepare("UPDATE sessions SET title = ? WHERE id = ?").run(title, sessionId);
  }

  /** The first message names a conversation, unless it already has a name. */
  setTitleIfMissing(sessionId: string, title: string) {
    this.db.prepare("UPDATE sessions SET title = ? WHERE id = ? AND (title IS NULL OR title = '')").run(title, sessionId);
  }

  addMessage(sessionId: string, m: StoredMessage) {
    const msg = m.message as Message & { toolCalls?: ToolCall[]; toolCallId?: string; toolName?: string; isError?: boolean; thinking?: string; images?: ImagePart[] };
    // Images are stored by reference only; their bytes live in the blob store.
    const images = msg.images?.length ? JSON.stringify(msg.images.map(({ data: _d, ...ref }) => ref)) : null;
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO messages (session_id, seq, turn, role, content, tool_calls, tool_call_id, tool_name, is_error, thinking, compacted, created_at, images)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        sessionId, m.seq, m.turn, msg.role, msg.content,
        msg.toolCalls?.length ? JSON.stringify(msg.toolCalls) : null,
        msg.toolCallId ?? null, msg.toolName ?? null, msg.isError ? 1 : 0, msg.thinking ?? null,
        m.compacted ? 1 : 0, now, images,
      );
    this.db.prepare("UPDATE sessions SET last_active = ? WHERE id = ?").run(now, sessionId);
  }

  setToolCalls(sessionId: string, seq: number, calls: ToolCall[]) {
    this.db.prepare("UPDATE messages SET tool_calls = ? WHERE session_id = ? AND seq = ?").run(JSON.stringify(calls), sessionId, seq);
  }

  markCompacted(sessionId: string, seqs: number[]) {
    const stmt = this.db.prepare("UPDATE messages SET compacted = 1 WHERE session_id = ? AND seq = ?");
    for (const seq of seqs) stmt.run(sessionId, seq);
  }

  addNode(sessionId: string, node: Omit<SummaryNode, "id">): number {
    const res = this.db
      .prepare("INSERT INTO nodes (session_id, summary, level, covers_seqs, covers_nodes, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(sessionId, node.summary, node.level, JSON.stringify(node.coversSeqs), JSON.stringify(node.coversNodes), Date.now());
    const id = Number(res.lastInsertRowid);
    const msg = this.db.prepare("UPDATE messages SET covered_by = ? WHERE session_id = ? AND seq = ?");
    for (const seq of node.coversSeqs) msg.run(id, sessionId, seq);
    const sub = this.db.prepare("UPDATE nodes SET covered_by = ? WHERE session_id = ? AND id = ?");
    for (const nid of node.coversNodes) sub.run(id, sessionId, nid);
    return id;
  }

  load(sessionId: string): { messages: StoredMessage[]; nodes: SummaryNode[] } {
    const rows = this.db.prepare("SELECT * FROM messages WHERE session_id = ? ORDER BY seq").all(sessionId) as Record<string, any>[];
    const nodes = this.db.prepare("SELECT * FROM nodes WHERE session_id = ? ORDER BY id").all(sessionId) as Record<string, any>[];
    return {
      messages: rows.map((r) => ({
        seq: r.seq,
        turn: r.turn,
        compacted: !!r.compacted,
        coveredBy: r.covered_by ?? undefined,
        message: toMessage(r),
      })),
      nodes: nodes.map((n) => ({
        id: n.id,
        summary: n.summary,
        level: n.level,
        coversSeqs: JSON.parse(n.covers_seqs),
        coversNodes: JSON.parse(n.covers_nodes),
        coveredBy: n.covered_by ?? undefined,
      })),
    };
  }

  close() {
    this.db.close();
  }
}

function toSession(r: Record<string, any>): SessionInfo {
  return {
    id: r.id, workspace: r.workspace, workspaceHash: r.workspace_hash, model: r.model,
    createdAt: r.created_at, lastActive: r.last_active, title: r.title ?? undefined, mode: r.mode ?? undefined, accountId: r.account_id ?? undefined, control: r.control ?? undefined,
    settings: r.settings ? (JSON.parse(r.settings) as SessionSettings) : undefined,
  };
}

function toMessage(r: Record<string, any>): Message {
  switch (r.role) {
    case "assistant":
      return {
        role: "assistant",
        content: r.content,
        ...(r.tool_calls ? { toolCalls: JSON.parse(r.tool_calls) as ToolCall[] } : {}),
        ...(r.thinking ? { thinking: r.thinking } : {}),
      };
    case "tool":
      return { role: "tool", toolCallId: r.tool_call_id, toolName: r.tool_name, content: r.content, ...(r.is_error ? { isError: true } : {}), ...(r.images ? { images: JSON.parse(r.images) as ImagePart[] } : {}) };
    case "user":
      return { role: "user", content: r.content, ...(r.images ? { images: JSON.parse(r.images) as ImagePart[] } : {}) };
    default:
      return { role: r.role, content: r.content };
  }
}
