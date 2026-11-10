// Long-term memory: short facts Athena keeps across conversations. Two kinds:
// about the person (every conversation on their account) and about a project
// (conversations in that folder). Athena saves them itself with the memory
// tool and says so; the person can see, change and delete them on the Memory
// page. Separate from conversation memory (memory.ts), which keeps one
// conversation small; this keeps what should outlive it.

import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import type { DatabaseSync as DB } from "node:sqlite";
import type { Tool } from "../tools/types.ts";

const { DatabaseSync } = await import("node:sqlite");

export type MemoryScope = "user" | "project";

export interface Fact {
  id: string;
  accountId?: string;
  scope: MemoryScope;
  /** For project facts: the workspace folder. */
  workspace?: string;
  text: string;
  createdAt: number;
  updatedAt: number;
}

const MAX_TEXT = 400;
const MAX_PER_SCOPE = 100;
/** How many facts of each kind go into a conversation's instructions. */
const IN_PROMPT = 40;

interface Row {
  id: string;
  account_id: string | null;
  scope: MemoryScope;
  workspace: string | null;
  text: string;
  created_at: number;
  updated_at: number;
}

const toFact = (r: Row): Fact => ({
  id: r.id,
  accountId: r.account_id ?? undefined,
  scope: r.scope,
  workspace: r.workspace ?? undefined,
  text: r.text,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

export class Memories {
  private db: DB;

  constructor(file: string) {
    if (file !== ":memory:") mkdirSync(path.dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS facts (
        id TEXT PRIMARY KEY,
        account_id TEXT,
        scope TEXT NOT NULL,
        workspace TEXT,
        text TEXT NOT NULL,
        created_at REAL NOT NULL,
        updated_at REAL NOT NULL
      );
      CREATE INDEX IF NOT EXISTS facts_owner ON facts(account_id, scope, workspace);
    `);
  }

  /** The account's facts: about them, and about every project (or one project). */
  list(accountId: string | undefined, opts: { workspace?: string } = {}): Fact[] {
    const rows = this.db.prepare("SELECT * FROM facts WHERE account_id IS ? ORDER BY updated_at").all(accountId ?? null) as unknown as Row[];
    return rows.map(toFact).filter((f) => f.scope === "user" || !opts.workspace || f.workspace === opts.workspace);
  }

  get(id: string): Fact | undefined {
    const r = this.db.prepare("SELECT * FROM facts WHERE id = ?").get(id) as Row | undefined;
    return r && toFact(r);
  }

  add(accountId: string | undefined, scope: MemoryScope, text: string, workspace?: string): Fact {
    const clean = text.trim().replace(/\s+/g, " ");
    if (!clean) throw new Error("A memory needs some text.");
    if (clean.length > MAX_TEXT) throw new Error(`Keep a memory under ${MAX_TEXT} characters: one fact, said briefly.`);
    if (scope === "project" && !workspace) throw new Error("A project memory needs its folder.");
    const same = this.list(accountId).filter((f) => f.scope === scope && (scope === "user" || f.workspace === workspace));
    const dup = same.find((f) => f.text.toLowerCase() === clean.toLowerCase());
    if (dup) return dup;
    if (same.length >= MAX_PER_SCOPE) throw new Error(`There are already ${MAX_PER_SCOPE} memories of this kind. Update or forget old ones first.`);
    const now = Date.now();
    const f: Fact = { id: randomBytes(4).toString("hex"), accountId, scope, workspace: scope === "project" ? workspace : undefined, text: clean, createdAt: now, updatedAt: now };
    this.db
      .prepare("INSERT INTO facts (id, account_id, scope, workspace, text, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(f.id, accountId ?? null, scope, f.workspace ?? null, f.text, now, now);
    return f;
  }

  update(id: string, text: string): Fact | undefined {
    const clean = text.trim().replace(/\s+/g, " ");
    if (!clean) throw new Error("A memory needs some text.");
    if (clean.length > MAX_TEXT) throw new Error(`Keep a memory under ${MAX_TEXT} characters.`);
    this.db.prepare("UPDATE facts SET text = ?, updated_at = ? WHERE id = ?").run(clean, Date.now(), id);
    return this.get(id);
  }

  delete(id: string): boolean {
    return Number(this.db.prepare("DELETE FROM facts WHERE id = ?").run(id).changes) > 0;
  }
}

const memoriesByFile = new Map<string, Memories>();
export function openMemories(file: string): Memories {
  let m = memoriesByFile.get(file);
  if (!m) {
    m = new Memories(file);
    memoriesByFile.set(file, m);
  }
  return m;
}

/** The instructions section: what Athena remembers, and when to save more. */
export function describeMemories(facts: Fact[]): string {
  const user = facts.filter((f) => f.scope === "user").slice(-IN_PROMPT);
  const project = facts.filter((f) => f.scope === "project").slice(-IN_PROMPT);
  const lines = [
    "Memory: facts kept from earlier conversations.",
    ...(user.length ? ["About the person:", ...user.map((f) => `- [${f.id}] ${f.text}`)] : []),
    ...(project.length ? ["About this project:", ...project.map((f) => `- [${f.id}] ${f.text}`)] : []),
    ...(user.length || project.length ? [] : ["(nothing yet)"]),
    "When the person tells you something lasting that will matter in later conversations (a preference, how they like to work, a decision or fact about this project), save it with the memory tool and mention in your reply that you did. If a memory turns out to be wrong or outdated, update or forget it.",
  ];
  return lines.join("\n");
}

/** The memory tool for one conversation: its account and workspace. */
export function makeMemoryTool(store: Memories, who: { accountId?: string; workspace: string }): Tool {
  const mine = (id: string) => {
    const f = store.get(id);
    return f && f.accountId === who.accountId ? f : undefined;
  };
  return {
    name: "memory",
    // It doesn't touch the workspace: saving a memory never needs a yes.
    readOnly: true,
    description:
      'Keep a fact for later conversations. action save with about "you" (the person: preferences, how they work) or "project" (this folder: decisions, conventions); update or forget a saved one by its id.',
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["save", "update", "forget"], description: "Default: save" },
        about: { type: "string", enum: ["you", "project"], description: 'save: "you" for the person, "project" for this folder' },
        text: { type: "string", description: "The fact, in one short sentence" },
        id: { type: "string", description: "update or forget: the memory's id" },
      },
    },
    async run(args) {
      const action = String(args.action ?? "save");
      try {
        if (action === "save") {
          const scope: MemoryScope = String(args.about ?? "you") === "project" ? "project" : "user";
          const f = store.add(who.accountId, scope, String(args.text ?? ""), who.workspace);
          return { content: `Remembered (${scope === "user" ? "about the person" : "about this project"}) [${f.id}]: ${f.text}` };
        }
        const f = mine(String(args.id ?? ""));
        if (!f) return { content: `No memory with id ${String(args.id ?? "")}. The ids are in your instructions.`, isError: true };
        if (action === "forget") {
          store.delete(f.id);
          return { content: `Forgot [${f.id}]: ${f.text}` };
        }
        const u = store.update(f.id, String(args.text ?? ""));
        return { content: `Updated [${f.id}]: ${u?.text}` };
      } catch (e) {
        return { content: (e as Error).message, isError: true };
      }
    },
  };
}

// Small models rarely save memories on their own, however the instructions put
// it. So when a message sounds like it holds something lasting and the model
// didn't save anything that turn, one short extraction call picks the facts
// out and saves them. The cue check keeps that call off ordinary messages.
const CUES =
  /\b(remember|from now on|going forward|for the future|in (the )?future|always|never|i prefer|i'd prefer|i like|i don't like|i hate|i want you to|please (always|don't|do not)|my name is|call me|i'm a|i am a|i work (as|on|at)|this (project|repo|app|codebase|site) (uses|is|runs|deploys|needs|targets)|we use|we deploy|we're using|our (stack|team|project|app))\b/i;

export function soundsLasting(text: string): boolean {
  return CUES.test(text);
}

/** Facts in the person's message worth keeping, by a short model call. */
export async function extractFacts(
  complete: (system: string, user: string) => Promise<string>,
  message: string,
): Promise<{ user: string[]; project: string[] }> {
  const system = "You pick out facts worth remembering for future conversations. You answer with JSON only.";
  const user = `The person wrote:\n"""\n${message.slice(0, 4000)}\n"""\n\nList only lasting facts: how they want things done, facts about them, or facts about this project (tools, deployment, conventions). Skip questions, one-off requests and anything only about this moment. Write each fact as one short sentence.\nAnswer with JSON only: {"you": ["..."], "project": ["..."]}. Use empty lists if there is nothing lasting.`;
  const raw = await complete(system, user);
  const json = raw.match(/\{[\s\S]*\}/)?.[0];
  if (!json) return { user: [], project: [] };
  try {
    const o = JSON.parse(json) as { you?: unknown; project?: unknown };
    const list = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.trim().length > 3).slice(0, 3) : []);
    return { user: list(o.you), project: list(o.project) };
  } catch {
    return { user: [], project: [] };
  }
}
