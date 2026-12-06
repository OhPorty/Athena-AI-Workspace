// Scheduled tasks: a prompt that runs on its own, on a schedule, in its own
// conversation. Nobody is watching, so a run gets only what the task allows:
// reading files and the web by default; editing files, running commands and
// MCP tools are switched on per task. Anything that would ask is declined.
//
// One task runs at a time, and only while no conversation is mid-reply, so a
// task never fights a person for the GPU. A task whose time passed while the
// server was off runs once when it comes back, not once per missed time.

import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import type { DatabaseSync as DB } from "node:sqlite";
import { checkSchedule, describeSchedule, nextRun, type RunOptions, type Schedule, type Tool } from "@athena/core";
import type { ServerMessage } from "./protocol.ts";
import type { SessionManager, Viewer } from "./sessions.ts";

const { DatabaseSync } = await import("node:sqlite");

export interface TaskPowers {
  /** Create and change files in the workspace. */
  edit?: boolean;
  /** Run commands that change things (read-only commands are always allowed). */
  commands?: boolean;
  /** Use tools from configured MCP servers. */
  mcp?: boolean;
}

export interface Task {
  id: string;
  accountId?: string;
  title: string;
  prompt: string;
  workspace: string;
  /** "<provider>:<model>"; the server's default when missing. */
  model?: string;
  schedule: Schedule;
  powers: TaskPowers;
  active: boolean;
  /** The task's conversation, once it has run. */
  sessionId?: string;
  nextRunAt?: number;
  lastRunAt?: number;
  lastResult?: { ok: boolean; summary: string };
  createdAt: number;
}

/** A task as clients see it: with its schedule in words and whether it's running now. */
export interface TaskView extends Task {
  scheduleText: string;
  running: boolean;
}

export type TaskInput = Partial<Pick<Task, "title" | "prompt" | "workspace" | "model" | "schedule" | "powers" | "active">>;

interface Row {
  id: string;
  account_id: string | null;
  data: string;
  next_run_at: number | null;
}

export class TaskStore {
  private db: DB;

  constructor(file: string) {
    if (file !== ":memory:") mkdirSync(path.dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        account_id TEXT,
        data TEXT NOT NULL,
        next_run_at REAL
      );
      CREATE INDEX IF NOT EXISTS tasks_due ON tasks(next_run_at);
    `);
  }

  private parse(r: Row): Task {
    return JSON.parse(r.data) as Task;
  }

  save(t: Task) {
    this.db
      .prepare("INSERT INTO tasks (id, account_id, data, next_run_at) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET account_id = excluded.account_id, data = excluded.data, next_run_at = excluded.next_run_at")
      .run(t.id, t.accountId ?? null, JSON.stringify(t), t.active && t.nextRunAt !== undefined ? t.nextRunAt : null);
  }

  get(id: string): Task | undefined {
    const r = this.db.prepare("SELECT * FROM tasks WHERE id = ?").get(id) as Row | undefined;
    return r && this.parse(r);
  }

  list(): Task[] {
    return (this.db.prepare("SELECT * FROM tasks").all() as unknown as Row[]).map((r) => this.parse(r)).sort((a, b) => a.createdAt - b.createdAt);
  }

  due(now: number): Task[] {
    return (this.db.prepare("SELECT * FROM tasks WHERE next_run_at IS NOT NULL AND next_run_at <= ? ORDER BY next_run_at").all(now) as unknown as Row[]).map((r) => this.parse(r));
  }

  delete(id: string) {
    this.db.prepare("DELETE FROM tasks WHERE id = ?").run(id);
  }
}

const EDIT_TOOLS = new Set(["write", "edit", "make_file"]);
const COMMAND_TOOLS = new Set(["bash", "bash_output", "kill_shell"]);

/** What a run of this task may use. */
export function taskRunOptions(powers: TaskPowers): RunOptions {
  return {
    planFirst: false,
    // "ask" whatever the conversation's own mode is: what the task may do is pre-approved below; everything else asks, and nobody answers.
    mode: "ask",
    only: (t: Tool) => {
      if (t.name === "schedule") return false; // tasks don't make more tasks
      if (t.name.startsWith("mcp__")) return !!powers.mcp;
      if (EDIT_TOOLS.has(t.name)) return !!powers.edit;
      if (t.name === "task") return !!powers.edit && !!powers.commands; // helpers run in the session's mode, so only for tasks that may do everything
      return t.readOnly || COMMAND_TOOLS.has(t.name); // bash: read-only commands; others ask and are declined unless allowed
    },
    preapproved: (name) => (name.startsWith("mcp__") && !!powers.mcp) || (EDIT_TOOLS.has(name) && !!powers.edit) || (COMMAND_TOOLS.has(name) && !!powers.commands),
  };
}

export class Scheduler {
  private timer?: NodeJS.Timeout;
  private running?: string;
  private ticking = false;

  constructor(
    private store: TaskStore,
    private manager: SessionManager,
    /** The server's default model as it is now (settings can change it while the server runs). */
    private defaultModel: () => string | undefined,
    private intervalMs = 30_000,
  ) {}

  start() {
    this.timer = setInterval(() => void this.tick(), this.intervalMs);
    this.timer.unref();
    void this.tick();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
  }

  view(t: Task): TaskView {
    return { ...t, scheduleText: describeSchedule(t.schedule), running: this.running === t.id };
  }

  /** Tasks this viewer may see: their own; the owner also sees tasks made without an account. */
  list(viewer: Viewer): TaskView[] {
    return this.store
      .list()
      .filter((t) => (viewer.accountId ? t.accountId === viewer.accountId || (viewer.owner && !t.accountId) : viewer.owner))
      .map((t) => this.view(t));
  }

  get(id: string, viewer: Viewer): Task | undefined {
    const t = this.store.get(id);
    if (!t) return undefined;
    const mine = viewer.accountId ? t.accountId === viewer.accountId || (viewer.owner && !t.accountId) : viewer.owner;
    return mine ? t : undefined;
  }

  create(input: TaskInput, viewer: Viewer): TaskView {
    const prompt = (input.prompt ?? "").trim();
    if (!prompt) throw new Error("Give the task a prompt: what Athena should do each time.");
    if (!input.workspace) throw new Error("Give the task a workspace folder.");
    if (!input.schedule) throw new Error("Give the task a schedule.");
    const schedule = checkSchedule(input.schedule);
    const now = Date.now();
    const t: Task = {
      id: randomUUID(),
      accountId: viewer.accountId,
      title: (input.title ?? "").trim() || prompt.split("\n")[0]!.slice(0, 60),
      prompt,
      workspace: path.resolve(input.workspace),
      model: input.model || undefined,
      schedule,
      powers: { edit: !!input.powers?.edit, commands: !!input.powers?.commands, mcp: !!input.powers?.mcp },
      active: input.active ?? true,
      nextRunAt: nextRun(schedule, now),
      createdAt: now,
    };
    if (schedule.kind === "once" && schedule.at < now - 60_000) throw new Error("That time has already passed.");
    this.store.save(t);
    return this.view(t);
  }

  update(id: string, input: TaskInput, viewer: Viewer): TaskView | undefined {
    const t = this.get(id, viewer);
    if (!t) return undefined;
    const schedule = input.schedule ? checkSchedule(input.schedule) : t.schedule;
    const next: Task = {
      ...t,
      title: input.title?.trim() || t.title,
      prompt: input.prompt?.trim() || t.prompt,
      workspace: input.workspace ? path.resolve(input.workspace) : t.workspace,
      model: input.model === undefined ? t.model : input.model || undefined,
      powers: input.powers ? { edit: !!input.powers.edit, commands: !!input.powers.commands, mcp: !!input.powers.mcp } : t.powers,
      schedule,
      active: input.active ?? t.active,
    };
    // A new schedule, or switching a task back on, starts counting from now.
    if (input.schedule || (input.active && !t.active)) next.nextRunAt = nextRun(schedule, Date.now());
    this.store.save(next);
    return this.view(next);
  }

  delete(id: string, viewer: Viewer): boolean {
    if (!this.get(id, viewer)) return false;
    this.store.delete(id);
    return true;
  }

  /** Run a task now, outside its schedule (still with only its powers). */
  async runNow(id: string, viewer: Viewer): Promise<TaskView | undefined> {
    const t = this.get(id, viewer);
    if (!t) return undefined;
    if (this.running) throw new Error("Another task is running; try again when it finishes.");
    await this.run(t, false);
    return this.view(this.store.get(id) ?? t);
  }

  async tick(): Promise<void> {
    if (this.ticking || this.running) return;
    this.ticking = true;
    try {
      for (const t of this.store.due(Date.now())) {
        // People first: wait while any conversation is mid-reply.
        if (this.manager.list().some((s) => s.busy)) return;
        await this.run(t, true);
      }
    } finally {
      this.ticking = false;
    }
  }

  private async run(t: Task, scheduled: boolean): Promise<void> {
    this.running = t.id;
    const startedAt = Date.now();
    let result: { ok: boolean; summary: string };
    try {
      result = await this.runInConversation(t);
    } catch (e) {
      result = { ok: false, summary: (e as Error).message };
    } finally {
      this.running = undefined;
    }
    const latest = this.store.get(t.id);
    if (!latest) return; // deleted while running
    latest.lastRunAt = startedAt;
    latest.lastResult = result;
    if (scheduled || latest.schedule.kind !== "once") {
      latest.nextRunAt = nextRun(latest.schedule, Date.now(), startedAt);
      if (latest.nextRunAt === undefined) latest.active = false;
    }
    this.store.save(latest);
  }

  private async runInConversation(t: Task): Promise<{ ok: boolean; summary: string }> {
    const viewer: Viewer = { accountId: t.accountId, owner: !t.accountId };
    let live;
    const model = t.model ?? this.defaultModel();
    if (t.sessionId) live = await this.manager.get(t.sessionId, viewer).catch(() => undefined);
    // The task's conversation from earlier runs, unless the task has moved to another folder since.
    if (live && path.resolve(live.agent.session.workspace) !== t.workspace) live = undefined;
    if (live && !live.busy && model && live.agent.settings().model !== model) await live.configure({ model }); // its model changed since
    if (!live) {
      live = await this.manager.open({ workspace: t.workspace, model }, viewer);
      live.agent.session.title = `⏱ ${t.title}`;
      this.manager.setTitle(live.id, `⏱ ${t.title}`);
      const latest = this.store.get(t.id);
      if (latest) this.store.save({ ...latest, sessionId: live.id });
    }
    if (live.busy) return { ok: false, summary: "Skipped: its conversation was busy." };
    let answer = "";
    let end: Extract<ServerMessage, { type: "event" }>["event"] | undefined;
    const listener = {
      send: (m: ServerMessage) => {
        if (m.type !== "event") return;
        if (m.event.type === "text") answer += m.event.text;
        if (m.event.type === "round_end" && m.event.stopReason === "tool_calls") answer = "";
        if (m.event.type === "turn_end") end = m.event;
      },
    };
    live.listeners.add(listener);
    try {
      const text = `[Scheduled task "${t.title}". It runs on its own: nobody can answer questions, and anything that needs permission is declined. Do what you can and report.]\n\n${t.prompt}`;
      await live.prompt(text, [], { unattended: true, run: taskRunOptions(t.powers) });
    } finally {
      live.listeners.delete(listener);
    }
    const ok = end?.type === "turn_end" && end.reason === "done";
    const summary = ok ? answer.trim().split("\n").find((l) => l.trim())?.slice(0, 200) ?? "Done." : end?.type === "turn_end" ? (end.error ?? end.reason) : "The run didn't finish.";
    return { ok, summary };
  }
}

const DAY_INDEX: Record<string, number> = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 };

/** "2026-11-12 09:30", "09:30" (the next 9:30) or an ISO time. */
function parseWhen(text: string, now = Date.now()): number | undefined {
  const t = text.trim();
  const clock = t.match(/^(\d{1,2}):(\d{2})$/);
  if (clock) {
    const d = new Date(now);
    d.setHours(Number(clock[1]), Number(clock[2]), 0, 0);
    if (d.getTime() <= now) d.setDate(d.getDate() + 1);
    return d.getTime();
  }
  const local = t.match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{1,2}):(\d{2})$/);
  if (local) return new Date(Number(local[1]), Number(local[2]) - 1, Number(local[3]), Number(local[4]), Number(local[5])).getTime();
  const ms = Date.parse(t);
  return Number.isNaN(ms) ? undefined : ms;
}

/** The schedule tool: lets a conversation set up, list and cancel its person's tasks. */
export function makeScheduleTool(scheduler: Scheduler, who: { viewer: Viewer; cwd: string; model: () => string | undefined }): Tool {
  return {
    name: "schedule",
    readOnly: false,
    description:
      "Set up a task that runs a prompt later or on a schedule, in its own conversation (e.g. 'every weekday at 8:00 summarize the news on X'). " +
      "Give exactly one of: at, in_minutes, every_minutes, daily_at (with optional days), cron. Tasks can read files and the web; the person can allow more on the Tasks page. " +
      "action list shows this person's tasks; action cancel removes one by id.",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["create", "list", "cancel"], description: "Default: create" },
        prompt: { type: "string", description: "What Athena should do each time it runs, written as a full request" },
        title: { type: "string", description: "Short name for the task" },
        at: { type: "string", description: 'Run once at this time: "2026-11-12 09:30", or "09:30" for the next 9:30' },
        in_minutes: { type: "number", description: "Run once, this many minutes from now" },
        every_minutes: { type: "number", description: "Repeat every N minutes (at least 5)" },
        daily_at: { type: "string", description: 'Repeat each day at this time, e.g. "08:30"' },
        days: { type: "array", items: { type: "string" }, description: 'With daily_at: only these days, e.g. ["mon","tue","wed","thu","fri"]' },
        cron: { type: "string", description: 'A cron expression, e.g. "30 8 * * 1-5"' },
        id: { type: "string", description: "cancel: the task's id" },
      },
    },
    async run(args) {
      const action = String(args.action ?? "create");
      if (action === "list") {
        const tasks = scheduler.list(who.viewer);
        if (!tasks.length) return { content: "No scheduled tasks." };
        return {
          content: tasks
            .map((t) => `${t.id.slice(0, 8)} · ${t.title} · ${t.scheduleText}${t.active ? (t.nextRunAt ? ` · next ${new Date(t.nextRunAt).toLocaleString()}` : "") : " · paused"}${t.lastResult ? ` · last: ${t.lastResult.ok ? "ok" : "failed"}` : ""}`)
            .join("\n"),
        };
      }
      if (action === "cancel") {
        const id = String(args.id ?? "");
        const match = scheduler.list(who.viewer).filter((t) => t.id === id || (id.length >= 6 && t.id.startsWith(id)));
        if (match.length !== 1) return { content: id ? `No task ${id}. Use action list to see ids.` : "Give the id of the task to cancel.", isError: true };
        scheduler.delete(match[0]!.id, who.viewer);
        return { content: `Cancelled "${match[0]!.title}".` };
      }
      let schedule: Schedule | undefined;
      try {
        const given = ["at", "in_minutes", "every_minutes", "daily_at", "cron"].filter((k) => args[k] !== undefined && args[k] !== "");
        if (given.length !== 1) return { content: "Say when with exactly one of: at, in_minutes, every_minutes, daily_at, cron.", isError: true };
        if (args.at !== undefined) {
          const at = parseWhen(String(args.at));
          if (at === undefined) return { content: 'at should look like "2026-11-12 09:30" or "09:30".', isError: true };
          schedule = { kind: "once", at };
        } else if (args.in_minutes !== undefined) schedule = { kind: "once", at: Date.now() + Number(args.in_minutes) * 60_000 };
        else if (args.every_minutes !== undefined) schedule = { kind: "every", minutes: Number(args.every_minutes) };
        else if (args.daily_at !== undefined) {
          const days = (Array.isArray(args.days) ? args.days : []).map((d) => DAY_INDEX[String(d).slice(0, 3).toLowerCase()]).filter((d): d is number => d !== undefined);
          schedule = { kind: "daily", time: String(args.daily_at), days };
        } else schedule = { kind: "cron", expr: String(args.cron) };
        const t = scheduler.create({ title: args.title as string | undefined, prompt: String(args.prompt ?? ""), workspace: who.cwd, model: who.model(), schedule }, who.viewer);
        return {
          content: `Scheduled "${t.title}" (${t.scheduleText}${t.nextRunAt ? `; first run ${new Date(t.nextRunAt).toLocaleString()}` : ""}). It runs in its own conversation and can read files and the web; the person can allow more on the Tasks page. Id: ${t.id.slice(0, 8)}.`,
        };
      } catch (e) {
        return { content: (e as Error).message, isError: true };
      }
    },
  };
}
