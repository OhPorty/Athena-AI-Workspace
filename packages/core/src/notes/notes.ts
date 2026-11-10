// Notes: the person's own documents, written in a word-processor style editor
// in the web app and kept as HTML. Each note belongs to an account and can be
// shared with other accounts, each share either view or edit. Saves carry the
// version they started from, so two people editing at once can't silently
// overwrite each other. Athena reads and writes notes (as Markdown) with the
// notes tool when the person asks.

import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import type { DatabaseSync as DB } from "node:sqlite";
import { marked } from "marked";
import { parseHTML } from "linkedom";
import TurndownService from "turndown";
import type { Tool } from "../tools/types.ts";

const { DatabaseSync } = await import("node:sqlite");

export interface Note {
  id: string;
  ownerId?: string;
  title: string;
  html: string;
  version: number;
  createdAt: number;
  updatedAt: number;
  updatedBy?: string;
}

export interface NoteShare {
  accountId: string;
  canEdit: boolean;
}

export interface NoteSummary {
  id: string;
  ownerId?: string;
  title: string;
  excerpt: string;
  updatedAt: number;
  /** What this viewer may do. */
  access: "owner" | "edit" | "view";
  shared: boolean;
}

export class NoteConflict extends Error {
  constructor(readonly current: Note) {
    super("Someone else saved this note since you opened it.");
  }
}

const MAX_HTML = 5_000_000;

interface Row {
  id: string;
  owner_id: string | null;
  title: string;
  html: string;
  version: number;
  created_at: number;
  updated_at: number;
  updated_by: string | null;
}
const toNote = (r: Row): Note => ({
  id: r.id,
  ownerId: r.owner_id ?? undefined,
  title: r.title,
  html: r.html,
  version: r.version,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
  updatedBy: r.updated_by ?? undefined,
});

/** Plain text of a note's HTML (for excerpts and search). */
export function noteText(html: string): string {
  const { document } = parseHTML(`<!doctype html><html><body>${html}</body></html>`);
  for (const el of document.querySelectorAll("p, h1, h2, h3, h4, li, tr, br, div, blockquote")) el.append(document.createTextNode("\n"));
  return (document.body.textContent ?? "").replace(/\n{3,}/g, "\n\n").trim();
}

export class NoteStore {
  private db: DB;

  constructor(file: string) {
    if (file !== ":memory:") mkdirSync(path.dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS notes (
        id TEXT PRIMARY KEY,
        owner_id TEXT,
        title TEXT NOT NULL,
        html TEXT NOT NULL,
        version INTEGER NOT NULL,
        created_at REAL NOT NULL,
        updated_at REAL NOT NULL,
        updated_by TEXT
      );
      CREATE TABLE IF NOT EXISTS note_shares (
        note_id TEXT NOT NULL,
        account_id TEXT NOT NULL,
        can_edit INTEGER NOT NULL,
        PRIMARY KEY (note_id, account_id)
      );
    `);
  }

  get(id: string): Note | undefined {
    const r = this.db.prepare("SELECT * FROM notes WHERE id = ?").get(id) as Row | undefined;
    return r && toNote(r);
  }

  shares(id: string): NoteShare[] {
    return (this.db.prepare("SELECT account_id, can_edit FROM note_shares WHERE note_id = ?").all(id) as { account_id: string; can_edit: number }[]).map((r) => ({
      accountId: r.account_id,
      canEdit: !!r.can_edit,
    }));
  }

  /** What this account may do with the note, or undefined if it can't see it. */
  access(note: Note, accountId: string | undefined): NoteSummary["access"] | undefined {
    if (note.ownerId === accountId) return "owner";
    if (!accountId) return undefined;
    const share = this.shares(note.id).find((s) => s.accountId === accountId);
    return share ? (share.canEdit ? "edit" : "view") : undefined;
  }

  /** The account's own notes and the ones shared with it, newest first. */
  list(accountId: string | undefined): NoteSummary[] {
    const own = this.db.prepare("SELECT * FROM notes WHERE owner_id IS ?").all(accountId ?? null) as unknown as Row[];
    const shared = accountId
      ? (this.db.prepare("SELECT n.*, s.can_edit FROM notes n JOIN note_shares s ON s.note_id = n.id WHERE s.account_id = ?").all(accountId) as unknown as (Row & { can_edit: number })[])
      : [];
    const sharedIds = new Set((this.db.prepare("SELECT DISTINCT note_id FROM note_shares").all() as { note_id: string }[]).map((r) => r.note_id));
    const summary = (r: Row, access: NoteSummary["access"]): NoteSummary => ({
      id: r.id,
      ownerId: r.owner_id ?? undefined,
      title: r.title,
      excerpt: noteText(r.html).slice(0, 160),
      updatedAt: r.updated_at,
      access,
      shared: access !== "owner" || sharedIds.has(r.id),
    });
    return [...own.map((r) => summary(r, "owner")), ...shared.map((r) => summary(r, r.can_edit ? "edit" : "view"))].sort((a, b) => b.updatedAt - a.updatedAt);
  }

  create(ownerId: string | undefined, title: string, html: string): Note {
    if (html.length > MAX_HTML) throw new Error("That note is too large.");
    const now = Date.now();
    const n: Note = { id: randomUUID(), ownerId, title: title.trim() || "Untitled", html, version: 1, createdAt: now, updatedAt: now, updatedBy: ownerId };
    this.db
      .prepare("INSERT INTO notes (id, owner_id, title, html, version, created_at, updated_at, updated_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(n.id, ownerId ?? null, n.title, html, 1, now, now, ownerId ?? null);
    return n;
  }

  /** Save a change made from `baseVersion`. Throws NoteConflict if someone saved in between (unless forced). */
  update(id: string, change: { title?: string; html?: string }, by: string | undefined, baseVersion?: number): Note {
    const n = this.get(id);
    if (!n) throw new Error("No such note.");
    if (baseVersion !== undefined && baseVersion !== n.version) throw new NoteConflict(n);
    const html = change.html ?? n.html;
    if (html.length > MAX_HTML) throw new Error("That note is too large.");
    const next: Note = { ...n, title: change.title?.trim() || n.title, html, version: n.version + 1, updatedAt: Date.now(), updatedBy: by };
    this.db.prepare("UPDATE notes SET title = ?, html = ?, version = ?, updated_at = ?, updated_by = ? WHERE id = ?").run(next.title, html, next.version, next.updatedAt, by ?? null, id);
    return next;
  }

  setShares(id: string, shares: NoteShare[]) {
    this.db.prepare("DELETE FROM note_shares WHERE note_id = ?").run(id);
    const add = this.db.prepare("INSERT INTO note_shares (note_id, account_id, can_edit) VALUES (?, ?, ?)");
    for (const s of shares) add.run(id, s.accountId, s.canEdit ? 1 : 0);
  }

  delete(id: string) {
    this.db.prepare("DELETE FROM note_shares WHERE note_id = ?").run(id);
    this.db.prepare("DELETE FROM notes WHERE id = ?").run(id);
  }
}

const stores = new Map<string, NoteStore>();
export function openNotes(file: string): NoteStore {
  let s = stores.get(file);
  if (!s) {
    s = new NoteStore(file);
    stores.set(file, s);
  }
  return s;
}

// --- Markdown <-> the editor's HTML, for Athena ---

const turndown = new TurndownService({ headingStyle: "atx", bulletListMarker: "-", codeBlockStyle: "fenced" });
turndown.addRule("checklist", {
  filter: (node) => node.nodeName === "LI" && (node as HTMLElement).getAttribute("data-type") === "taskItem",
  replacement: (content, node) => `- [${(node as HTMLElement).getAttribute("data-checked") === "true" ? "x" : " "}] ${content.trim().replace(/\n+/g, " ")}\n`,
});
turndown.addRule("table", {
  filter: "table",
  replacement: (_content, node) => {
    const rows = Array.from((node as HTMLElement).querySelectorAll("tr")).map((tr) => Array.from(tr.querySelectorAll("th, td")).map((c) => (c.textContent ?? "").trim().replace(/\|/g, "\\|").replace(/\n+/g, " ")));
    if (!rows.length) return "";
    const cols = Math.max(...rows.map((r) => r.length));
    const line = (r: string[]) => `| ${Array.from({ length: cols }, (_, i) => r[i] ?? "").join(" | ")} |`;
    return `\n\n${[line(rows[0]!), `| ${Array(cols).fill("---").join(" | ")} |`, ...rows.slice(1).map(line)].join("\n")}\n\n`;
  },
});
turndown.addRule("image", {
  filter: "img",
  replacement: (_c, node) => `![${(node as HTMLElement).getAttribute("alt") ?? "image"}](${(node as HTMLElement).getAttribute("src") ?? ""})`,
});

export function noteToMarkdown(html: string): string {
  const { document } = parseHTML(`<!doctype html><html><body>${html || ""}</body></html>`);
  return turndown.turndown(document.body as unknown as HTMLElement).trim();
}

/** Markdown from Athena as the editor's HTML: "- [ ]" lines become checklists. */
export function markdownToNote(md: string): string {
  const html = marked.parse(md, { async: false, gfm: true, breaks: false }) as string;
  const { document } = parseHTML(`<!doctype html><html><body>${html}</body></html>`);
  for (const ul of document.querySelectorAll("ul")) {
    const items = [...ul.children].filter((li) => li.tagName === "LI");
    if (!items.length || !items.every((li) => li.querySelector('input[type="checkbox"]'))) continue;
    ul.setAttribute("data-type", "taskList");
    for (const li of items) {
      const box = li.querySelector('input[type="checkbox"]')!;
      li.setAttribute("data-type", "taskItem");
      li.setAttribute("data-checked", box.hasAttribute("checked") ? "true" : "false");
      box.remove();
      li.innerHTML = `<label><input type="checkbox"${li.getAttribute("data-checked") === "true" ? " checked" : ""}><span></span></label><div><p>${li.innerHTML.trim()}</p></div>`;
    }
  }
  for (const s of document.querySelectorAll("script, style, iframe, object, embed")) s.remove();
  return document.body.innerHTML;
}

// --- the notes tool ---

export function makeNotesTool(store: NoteStore, who: { accountId?: string }): Tool {
  const find = (ref: string) => {
    const all = store.list(who.accountId);
    const r = ref.trim().toLowerCase();
    return all.find((n) => n.id === ref || n.id.startsWith(r)) ?? all.find((n) => n.title.toLowerCase() === r) ?? all.find((n) => n.title.toLowerCase().includes(r));
  };
  return {
    name: "notes",
    readOnly: false,
    description:
      "The person's notes (documents they keep in Athena). list; search (text); read (by title or id, as Markdown); create (title + content in Markdown); append (add Markdown to the end); replace (new Markdown for the whole note). Only change notes when the person asks.",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["list", "search", "read", "create", "append", "replace"] },
        note: { type: "string", description: "read/append/replace: the note's title or id" },
        query: { type: "string", description: "search: text to find" },
        title: { type: "string", description: "create: the title; replace: a new title (optional)" },
        content: { type: "string", description: "create/append/replace: Markdown (headings, lists, - [ ] checklists, tables)" },
      },
      required: ["action"],
    },
    async run(args) {
      const action = String(args.action);
      try {
        switch (action) {
          case "list": {
            const all = store.list(who.accountId);
            if (!all.length) return { content: "No notes yet." };
            return { content: all.map((n) => `${n.id.slice(0, 8)} · ${n.title}${n.access !== "owner" ? ` (shared with them, ${n.access === "edit" ? "can edit" : "view only"})` : ""} · ${new Date(n.updatedAt).toLocaleDateString()}`).join("\n") };
          }
          case "search": {
            const q = String(args.query ?? "").toLowerCase();
            if (!q) return { content: "Give a query.", isError: true };
            const hits = store
              .list(who.accountId)
              .map((s) => ({ s, text: noteText(store.get(s.id)!.html) }))
              .filter(({ s, text }) => s.title.toLowerCase().includes(q) || text.toLowerCase().includes(q));
            if (!hits.length) return { content: `No notes mention "${args.query}".` };
            return {
              content: hits
                .map(({ s, text }) => {
                  const i = text.toLowerCase().indexOf(q);
                  return `${s.id.slice(0, 8)} · ${s.title}${i >= 0 ? `: …${text.slice(Math.max(0, i - 60), i + 100).replace(/\s+/g, " ")}…` : ""}`;
                })
                .join("\n"),
            };
          }
          case "read": {
            const s = find(String(args.note ?? ""));
            if (!s) return { content: `No note called "${args.note}". Use action list.`, isError: true };
            const n = store.get(s.id)!;
            return { content: `# ${n.title}\n(id ${n.id.slice(0, 8)}, ${s.access === "view" ? "view only" : "editable"}, updated ${new Date(n.updatedAt).toLocaleString()})\n\n${noteToMarkdown(n.html)}` };
          }
          case "create": {
            const n = store.create(who.accountId, String(args.title ?? "Untitled"), markdownToNote(String(args.content ?? "")));
            return { content: `Created the note "${n.title}" (id ${n.id.slice(0, 8)}).` };
          }
          case "append":
          case "replace": {
            const s = find(String(args.note ?? ""));
            if (!s) return { content: `No note called "${args.note}". Use action list.`, isError: true };
            if (s.access === "view") return { content: `"${s.title}" is shared with the person view-only, so it can't be changed.`, isError: true };
            const n = store.get(s.id)!;
            const added = markdownToNote(String(args.content ?? ""));
            const html = action === "append" ? `${n.html}${added}` : added;
            const saved = store.update(n.id, { html, title: action === "replace" ? (args.title as string | undefined) : undefined }, who.accountId);
            return { content: `${action === "append" ? "Added to" : "Rewrote"} "${saved.title}".` };
          }
          default:
            return { content: "action must be list, search, read, create, append or replace.", isError: true };
        }
      } catch (e) {
        return { content: (e as Error).message, isError: true };
      }
    },
  };
}
