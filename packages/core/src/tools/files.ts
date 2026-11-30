import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { allowRead, declinedOutside, missingOutside, writableRoots } from "./access.ts";
import { editDiagnostics } from "../lsp/diagnostics.ts";
import { syntaxNote } from "./checks.ts";
import { fitNote } from "./fit.ts";
import { displayPath, isInside, resolvePath } from "./paths.ts";
import { mayHavePrefix, meantContent, meantEdit, PREFIX_NOTE } from "./prefix.ts";
import { fail, ok, type Tool, type ToolContext } from "./types.ts";

const DEFAULT_LINES = 2000;
const MAX_LINE_CHARS = 2000;

async function mtime(p: string): Promise<number | undefined> {
  try {
    return (await fs.stat(p)).mtimeMs;
  } catch {
    return undefined;
  }
}

/** What files held when they were read: one that was only touched since, or put back, hasn't changed. */
const held = new WeakMap<Map<string, number>, Map<string, string>>();
const hash = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");

function markRead(ctx: ToolContext, abs: string, at: number, content: Buffer | string) {
  ctx.readFiles.set(abs, at);
  let files = held.get(ctx.readFiles);
  if (!files) held.set(ctx.readFiles, (files = new Map()));
  files.set(abs, `${at}:${hash(content)}`);
}

async function changedSince(ctx: ToolContext, abs: string, readAt: number, current: number): Promise<boolean> {
  if (readAt === current) return false;
  const was = held.get(ctx.readFiles)?.get(abs);
  if (was !== `${readAt}:${hash(await fs.readFile(abs))}`) return true;
  markRead(ctx, abs, current, await fs.readFile(abs));
  return false;
}

function looksBinary(buf: Buffer): boolean {
  const n = Math.min(buf.length, 8000);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
  return false;
}

/** Writing outside the workspace always needs a yes. */
export async function allowWrite(ctx: ToolContext, tool: string, abs: string, verb: string): Promise<boolean> {
  if (writableRoots(ctx).some((root) => isInside(root, abs))) return true;
  return ctx.ask({ tool, summary: `${verb} ${abs}`, reason: "This file is outside the workspace." });
}

export const readTool: Tool = {
  name: "read",
  description:
    "Read a file. Returns numbered lines (number, tab, text). Reads up to 2000 lines; use offset and limit for a part of a longer file. Read a file before editing or overwriting it.",
  readOnly: true,
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "File path, relative to the workspace or absolute" },
      offset: { type: "integer", description: "First line to read, starting at 1" },
      limit: { type: "integer", description: "How many lines to read" },
    },
    required: ["path"],
  },
  async run(args, ctx) {
    const abs = resolvePath(ctx.cwd, String(args.path));
    const missing = await missingOutside(ctx, abs);
    if (missing) return fail(missing);
    if (!(await allowRead(ctx, "read", abs))) return fail(declinedOutside(abs));
    let stat;
    try {
      stat = await fs.stat(abs);
    } catch {
      return fail(`No file at ${displayPath(ctx.cwd, abs)}.`);
    }
    if (stat.isDirectory()) return fail(`${displayPath(ctx.cwd, abs)} is a directory. Use glob to list files.`);
    const buf = await fs.readFile(abs);
    if (looksBinary(buf)) return fail(`${displayPath(ctx.cwd, abs)} is a binary file (${buf.length} bytes).`);
    markRead(ctx, abs, stat.mtimeMs, buf);
    const all = buf.toString("utf8").split("\n");
    if (all.at(-1) === "") all.pop();
    if (all.length === 0) return ok(`${displayPath(ctx.cwd, abs)} is empty.`);
    const start = Math.max(1, Number(args.offset ?? 1));
    const limit = Math.max(1, Number(args.limit ?? DEFAULT_LINES));
    const slice = all.slice(start - 1, start - 1 + limit);
    const body = slice
      .map((line, i) => `${start + i}\t${line.length > MAX_LINE_CHARS ? line.slice(0, MAX_LINE_CHARS) + " [line cut]" : line}`)
      .join("\n");
    const end = start + slice.length - 1;
    const more = end < all.length ? `\n[Showing lines ${start}-${end} of ${all.length}. Use offset ${end + 1} to read on.]` : "";
    return ok(body + more);
  },
};

export const writeTool: Tool = {
  name: "write",
  description:
    "Create a file or replace a file's whole content. Parent folders are created. To change part of an existing file, use edit instead. An existing file must be read first.",
  readOnly: false,
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "File path, relative to the workspace or absolute" },
      content: { type: "string", description: "The complete new file content" },
    },
    required: ["path", "content"],
  },
  async run(args, ctx) {
    const abs = resolvePath(ctx.cwd, String(args.path));
    // Text written to report.docx isn't a Word file; make_file builds real ones.
    if (/\.(docx|xlsx|pptx|pdf)$/i.test(abs)) return fail(`${path.basename(abs)} is a binary format; write would only save text under that name. Use make_file to make it.`);
    const shown = displayPath(ctx.cwd, abs);
    const current = await mtime(abs);
    if (current !== undefined) {
      const readAt = ctx.readFiles.get(abs);
      if (readAt === undefined) return fail(`${shown} already exists. Read it first, then write or edit it.`);
      if (await changedSince(ctx, abs, readAt, current)) return fail(`${shown} changed since you read it. Read it again first.`);
    }
    if (!(await allowWrite(ctx, "write", abs, current === undefined ? "Create" : "Overwrite"))) return fail("The person declined this write.");
    let content = String(args.content ?? "");
    let note = "";
    if (current !== undefined && mayHavePrefix(content)) {
      const meant = meantContent(await fs.readFile(abs, "utf8"), content);
      if (meant.changed) [content, note] = [meant.content, PREFIX_NOTE];
    }
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, content);
    markRead(ctx, abs, (await mtime(abs)) ?? Date.now(), content);
    // A trailing newline ends the last line; it doesn't start another one.
    const lines = content === "" ? 0 : content.replace(/\n$/, "").split("\n").length;
    const check = await checks(ctx, abs, content);
    return ok(changed(`${current === undefined ? "Created" : "Wrote"} ${shown} (${lines} line${lines === 1 ? "" : "s"})`, note, check));
  },
};

export const editTool: Tool = {
  name: "edit",
  description:
    "Replace exact text in a file. old_text must match the file exactly, including indentation, and appear once (or set replace_all). Copy it from what read returned, without the line numbers. Read the file first.",
  readOnly: false,
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "File path, relative to the workspace or absolute" },
      old_text: { type: "string", description: "Exact text to replace" },
      new_text: { type: "string", description: "Text to put in its place" },
      replace_all: { type: "boolean", description: "Replace every occurrence instead of exactly one" },
    },
    required: ["path", "old_text", "new_text"],
  },
  async run(args, ctx) {
    const abs = resolvePath(ctx.cwd, String(args.path));
    const shown = displayPath(ctx.cwd, abs);
    const current = await mtime(abs);
    if (current === undefined) return fail(`No file at ${shown}. Use write to create it.`);
    const readAt = ctx.readFiles.get(abs);
    if (readAt === undefined) return fail(`Read ${shown} first, then edit it.`);
    if (await changedSince(ctx, abs, readAt, current)) return fail(`${shown} changed since you read it. Read it again first.`);
    if (String(args.old_text ?? "") === "") return fail("old_text is empty. Give the exact text to replace.");
    const text = await fs.readFile(abs, "utf8");
    const { oldText, newText, changed: bare } = meantEdit(text, String(args.old_text), String(args.new_text ?? ""));
    if (oldText === newText) return fail("old_text and new_text are the same, so nothing would change.");
    const count = text.split(oldText).length - 1;
    if (count === 0) return fail(`old_text was not found in ${shown}.${closestHint(text, oldText)}`);
    if (count > 1 && !args.replace_all) {
      return fail(`old_text appears ${count} times in ${shown}. Include more surrounding lines so it matches once, or set replace_all.`);
    }
    if (!(await allowWrite(ctx, "edit", abs, "Edit"))) return fail("The person declined this edit.");
    const updated = args.replace_all ? text.split(oldText).join(newText) : text.replace(oldText, () => newText);
    await fs.writeFile(abs, updated);
    markRead(ctx, abs, (await mtime(abs)) ?? Date.now(), updated);
    const check = await checks(ctx, abs, updated);
    return ok(changed(`Edited ${shown}${count > 1 ? ` (${count} replacements)` : ""}`, bare ? PREFIX_NOTE : "", check));
  },
};

/** What a change came to. A problem comes first and alone: next to "passed", models read past it. */
function changed(what: string, note: string, { check, fit }: { check: string; fit: string }): string {
  const failed = /FAILED|errors in this file now/.test(check);
  if (!failed && !fit) return `${what}.${note}${check}`;
  return `${what}, but there is a problem to fix:${failed ? check : ""}${fit}${note ? `\n${note.trim()}` : ""}`;
}

/** What a changed file's own checks say (problems only), as one text; "" when there are none. */
export async function fileProblems(ctx: ToolContext, abs: string): Promise<string> {
  const content = await fs.readFile(abs, "utf8").catch(() => undefined);
  if (content === undefined) return "";
  const { check, fit } = await checks(ctx, abs, content);
  return `${/FAILED|errors in this file now/.test(check) ? check : ""}${fit}`.trim();
}

async function checks(ctx: ToolContext, abs: string, content: string): Promise<{ check: string; fit: string }> {
  return {
    check: (await editDiagnostics(ctx, abs, content)) || (await syntaxNote(abs, ctx.cwd, ctx.wrapShell)),
    fit: await fitNote(ctx.cwd, abs).catch(() => ""),
  };
}

/** When old_text misses, show the file lines that look most like its first line. */
export function closestHint(text: string, oldText: string): string {
  const first = oldText.split("\n").find((l) => l.trim()) ?? "";
  const needle = first.trim();
  if (!needle) return "";
  const lines = text.split("\n");
  let best = -1;
  let bestScore = 0;
  for (let i = 0; i < lines.length; i++) {
    const score = similarity(lines[i]!.trim(), needle);
    if (score > bestScore) {
      bestScore = score;
      best = i;
    }
  }
  if (best < 0 || bestScore < 0.5) return "";
  const from = Math.max(0, best - 2);
  const snippet = lines.slice(from, best + 3).map((l, i) => `${from + i + 1}\t${l}`).join("\n");
  return ` The closest text is around line ${best + 1}:\n${snippet}`;
}

function similarity(a: string, b: string): number {
  if (a === b) return 1;
  if (!a || !b) return 0;
  const grams = (s: string) => {
    const m = new Map<string, number>();
    for (let i = 0; i < s.length - 1; i++) m.set(s.slice(i, i + 2), (m.get(s.slice(i, i + 2)) ?? 0) + 1);
    return m;
  };
  const ga = grams(a);
  const gb = grams(b);
  let shared = 0;
  for (const [g, n] of ga) shared += Math.min(n, gb.get(g) ?? 0);
  return (2 * shared) / (Math.max(1, a.length - 1) + Math.max(1, b.length - 1));
}
