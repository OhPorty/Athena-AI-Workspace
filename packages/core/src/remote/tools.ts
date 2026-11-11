// Athena's file and command tools for a folder on another computer. Same
// names, parameters and rules as the local ones (read before editing, refuse
// edits to a file that changed since it was read, ask before destructive
// commands), so the model sees no difference. The connector resolves every
// path and refuses anything outside the folder; commands run in its sandbox.

import { classifyCommand } from "../permissions/commands.ts";
import { closestHint } from "../tools/files.ts";
import { fail, ok, type Tool, type ToolContext } from "../tools/types.ts";
import type { ExecResult, ReadResult, RemoteHost, StatResult } from "./host.ts";

const DEFAULT_LINES = 2000;
const MAX_LINE_CHARS = 2000;
const DEFAULT_TIMEOUT = 120_000;
const MAX_TIMEOUT = 600_000;
const MAX_OUTPUT = 30_000;

/** The connector's reasons are already plain; a refusal is the model's to see. */
async function call<T>(host: RemoteHost, op: string, args: Record<string, unknown>, timeoutMs?: number): Promise<T | string> {
  if (!host.connected) return `The connection to ${host.info.machine} is closed, so its folder can't be reached.`;
  try {
    return await host.request<T>(op, args, timeoutMs);
  } catch (e) {
    return (e as Error).message;
  }
}

const isErr = (v: unknown): v is string => typeof v === "string";

/** read-before-edit is tracked by the path the connector reports (relative to the folder). */
const key = (p: string) => `remote:${p}`;

function clip(text: string): string {
  if (text.length <= MAX_OUTPUT) return text;
  return `${text.slice(0, MAX_OUTPUT / 2)}\n[... ${text.length - MAX_OUTPUT} characters cut from the middle ...]\n${text.slice(-MAX_OUTPUT / 2)}`;
}

export function remoteTools(host: RemoteHost): Tool[] {
  const where = `${host.info.machine}'s folder`;
  const shell = host.info.shell;

  /**
   * A path as the model wrote it, made relative to the folder: empty means the folder itself, and the folder's
   * full name (or a path inside it written in full) becomes relative. The connector still checks every path.
   */
  const place = (value: unknown): string => {
    let p = String(value ?? "").trim().replace(/^["'`]+|["'`]+$/g, "");
    const suffix = ` on ${host.info.machine}`;
    if (p.toLowerCase().endsWith(suffix.toLowerCase())) p = p.slice(0, -suffix.length).trim();
    if (!p) return ".";
    const windows = host.info.os === "windows";
    const slashes = (s: string) => s.replace(/\\/g, "/").replace(/\/+$/, "");
    const same = (s: string) => (windows ? s.toLowerCase() : s);
    const folder = slashes(host.info.folder);
    const path = slashes(p);
    if (same(path) === same(folder)) return ".";
    if (same(path).startsWith(same(folder) + "/")) return path.slice(folder.length + 1) || ".";
    return p;
  };

  const read: Tool = {
    name: "read",
    description: `Read a file in ${where}. Returns numbered lines (number, tab, text). Reads up to 2000 lines; use offset and limit for a part of a longer file. Read a file before editing or overwriting it.`,
    readOnly: true,
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "File path, relative to the folder" },
        offset: { type: "integer", description: "First line to read, starting at 1" },
        limit: { type: "integer", description: "How many lines to read" },
      },
      required: ["path"],
    },
    async run(args, ctx) {
      const r = await call<ReadResult>(host, "read", { path: place(args.path) });
      if (isErr(r)) return fail(r);
      if (r.binary) return fail(`${r.path} is a binary file (${r.size} bytes).`);
      ctx.readFiles.set(key(r.path), r.mtime);
      const all = (r.text ?? "").split("\n");
      if (all.at(-1) === "") all.pop();
      if (!all.length) return ok(`${r.path} is empty.`);
      const start = Math.max(1, Number(args.offset ?? 1));
      const limit = Math.max(1, Number(args.limit ?? DEFAULT_LINES));
      const slice = all.slice(start - 1, start - 1 + limit);
      const body = slice.map((line, i) => `${start + i}\t${line.length > MAX_LINE_CHARS ? `${line.slice(0, MAX_LINE_CHARS)} [line cut]` : line}`).join("\n");
      const end = start + slice.length - 1;
      return ok(body + (end < all.length ? `\n[Showing lines ${start}-${end} of ${all.length}. Use offset ${end + 1} to read on.]` : ""));
    },
  };

  const write: Tool = {
    name: "write",
    description: `Create a file in ${where} or replace a file's whole content. Parent folders are created. To change part of an existing file, use edit instead. An existing file must be read first.`,
    readOnly: false,
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "File path, relative to the folder" },
        content: { type: "string", description: "The complete new file content" },
      },
      required: ["path", "content"],
    },
    async run(args, ctx) {
      const st = await call<StatResult>(host, "stat", { path: place(args.path) });
      if (isErr(st)) return fail(st);
      if (st.dir) return fail(`${st.path} is a folder.`);
      if (st.exists) {
        const readAt = ctx.readFiles.get(key(st.path));
        if (readAt === undefined) return fail(`${st.path} already exists. Read it first, then write or edit it.`);
        if (readAt !== st.mtime) return fail(`${st.path} changed since you read it. Read it again first.`);
      }
      const content = String(args.content ?? "");
      const w = await call<{ path: string; mtime: number }>(host, "write", { path: place(args.path), text: content });
      if (isErr(w)) return fail(w);
      ctx.readFiles.set(key(w.path), w.mtime);
      const lines = content === "" ? 0 : content.replace(/\n$/, "").split("\n").length;
      return ok(`${st.exists ? "Wrote" : "Created"} ${w.path} (${lines} line${lines === 1 ? "" : "s"}).`);
    },
  };

  const edit: Tool = {
    name: "edit",
    description: `Replace exact text in a file in ${where}. old_text must match the file exactly, including indentation, and appear once (or set replace_all). Copy it from what read returned, without the line numbers. Read the file first.`,
    readOnly: false,
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "File path, relative to the folder" },
        old_text: { type: "string", description: "Exact text to replace" },
        new_text: { type: "string", description: "Text to put in its place" },
        replace_all: { type: "boolean", description: "Replace every occurrence instead of exactly one" },
      },
      required: ["path", "old_text", "new_text"],
    },
    async run(args, ctx) {
      const oldText = String(args.old_text ?? "");
      const newText = String(args.new_text ?? "");
      if (oldText === "") return fail("old_text is empty. Give the exact text to replace.");
      if (oldText === newText) return fail("old_text and new_text are the same, so nothing would change.");
      const r = await call<ReadResult>(host, "read", { path: place(args.path) });
      if (isErr(r)) return fail(/no such|not found|doesn't exist/i.test(r) ? `No file at ${place(args.path)}. Use write to create it.` : r);
      if (r.binary) return fail(`${r.path} is a binary file.`);
      const readAt = ctx.readFiles.get(key(r.path));
      if (readAt === undefined) return fail(`Read ${r.path} first, then edit it.`);
      if (readAt !== r.mtime) return fail(`${r.path} changed since you read it. Read it again first.`);
      const text = r.text ?? "";
      const count = text.split(oldText).length - 1;
      if (count === 0) return fail(`old_text was not found in ${r.path}.${closestHint(text, oldText)}`);
      if (count > 1 && !args.replace_all) return fail(`old_text appears ${count} times in ${r.path}. Include more surrounding lines so it matches once, or set replace_all.`);
      const updated = args.replace_all ? text.split(oldText).join(newText) : text.replace(oldText, () => newText);
      const w = await call<{ path: string; mtime: number }>(host, "write", { path: r.path, text: updated, expectMtime: r.mtime });
      if (isErr(w)) return fail(w);
      ctx.readFiles.set(key(w.path), w.mtime);
      return ok(`Edited ${w.path}${count > 1 ? ` (${count} replacements)` : ""}.`);
    },
  };

  const glob: Tool = {
    name: "glob",
    description: `Find files in ${where} by name pattern, e.g. "**/*.ts" or "src/**/test_*.py". Returns paths, most recently changed first. Skips files ignored by .gitignore.`,
    readOnly: true,
    parameters: {
      type: "object",
      properties: { pattern: { type: "string", description: "Glob pattern" }, path: { type: "string", description: "Folder to search in (default: the whole folder)" } },
      required: ["pattern"],
    },
    async run(args) {
      const r = await call<{ matches: string[]; total: number }>(host, "glob", { pattern: String(args.pattern ?? ""), path: place(args.path) });
      if (isErr(r)) return fail(r);
      if (!r.matches.length) return ok("No files matched.");
      return ok(r.matches.join("\n") + (r.total > r.matches.length ? `\n[${r.total - r.matches.length} more not shown. Narrow the pattern.]` : ""));
    },
  };

  const grep: Tool = {
    name: "grep",
    description: `Search file contents in ${where} with a regular expression. By default lists the files that match; set output to "content" for matching lines with line numbers, or "count" for counts per file.`,
    readOnly: true,
    parameters: {
      type: "object",
      properties: {
        pattern: { type: "string", description: "Regular expression to search for" },
        path: { type: "string", description: "File or folder to search (default: the whole folder)" },
        glob: { type: "string", description: 'Only search files matching this glob, e.g. "*.py"' },
        output: { type: "string", enum: ["files", "content", "count"], description: "What to return (default files)" },
        ignore_case: { type: "boolean", description: "Case-insensitive search" },
        context: { type: "integer", description: "Lines of context around each match (content output only)" },
      },
      required: ["pattern"],
    },
    async run(args) {
      const r = await call<{ lines: string[]; total: number }>(host, "grep", {
        pattern: String(args.pattern ?? ""),
        path: place(args.path),
        glob: args.glob ? String(args.glob) : undefined,
        output: String(args.output ?? "files"),
        ignoreCase: !!args.ignore_case,
        context: Number(args.context ?? 0),
      });
      if (isErr(r)) return fail(r);
      if (!r.lines.length) return ok("No matches.");
      return ok(r.lines.join("\n") + (r.total > r.lines.length ? `\n[${r.total - r.lines.length} more lines not shown. Narrow the search.]` : ""));
    },
  };

  const tools: Tool[] = [read, write, edit, glob, grep];
  if (!host.info.commands) return tools;

  /** Destructive commands still ask, even though they can't leave the folder. */
  async function allowed(command: string, ctx: ToolContext): Promise<string | undefined> {
    // Paths are the other computer's, and the sandbox already keeps commands in the folder: only the command's own risk is checked here.
    const verdict = classifyCommand(command, ["/"], { windows: host.info.os === "windows" });
    if (!verdict.ask) return undefined;
    const yes = await ctx.ask({ tool: "bash", summary: command, reason: `This command ${verdict.reasons.join("; ")}.` });
    return yes ? undefined : "The person declined this command. Ask them how they'd like to proceed, or find another way.";
  }

  const bash: Tool = {
    name: "bash",
    description:
      `Run a ${shell} command in ${where} and return its output and exit code. Use it to run programs, tests, builds, git and package managers. ` +
      "Commands can only reach this folder (everything else on that computer is hidden from them). Commands that delete files or discard work ask the person first. " +
      "Timeout is 2 minutes by default (up to 10). For something long-running (a dev server, a watcher), set background: true and check on it with bash_output.",
    readOnly: false,
    parameters: {
      type: "object",
      properties: {
        command: { type: "string", description: "The command line to run" },
        timeout_ms: { type: "integer", description: "Timeout in milliseconds (max 600000)" },
        background: { type: "boolean", description: "Start it and return at once; read its output later with bash_output" },
      },
      required: ["command"],
    },
    async run(args, ctx) {
      const command = String(args.command ?? "").trim();
      if (!command) return fail("command is empty.");
      const no = await allowed(command, ctx);
      if (no) return fail(no);
      if (args.background) {
        const r = await call<{ job: string; output: string }>(host, "exec_start", { command });
        if (isErr(r)) return fail(r);
        return ok(`Started in the background as ${r.job}. Check it with bash_output (id ${r.job}); stop it with kill_shell.\n${r.output}`);
      }
      const timeout = Math.min(Math.max(1000, Number(args.timeout_ms ?? DEFAULT_TIMEOUT)), MAX_TIMEOUT);
      const r = await call<ExecResult>(host, "exec", { command, timeoutMs: timeout }, timeout + 15_000);
      if (isErr(r)) return fail(r);
      const body = clip(r.output.trimEnd()) || "(no output)";
      if (r.timedOut) return fail(`${body}\n[Timed out after ${timeout / 1000}s and was stopped.]`);
      return r.code === 0 ? ok(body) : fail(`${body}\n[Exit code ${r.code ?? "signal"}]`);
    },
  };

  const bashOutput: Tool = {
    name: "bash_output",
    description: "Read new output from a background command started with bash (background: true), and whether it's still running.",
    readOnly: true,
    parameters: { type: "object", properties: { id: { type: "string", description: "The background command's id" } }, required: ["id"] },
    async run(args) {
      const r = await call<{ output: string; running: boolean; code: number | null }>(host, "exec_output", { job: String(args.id ?? "") });
      if (isErr(r)) return fail(r);
      return ok(`${clip(r.output.trimEnd()) || "(no new output)"}\n[${r.running ? "Still running" : `Finished, exit code ${r.code ?? "signal"}`}]`);
    },
  };

  const kill: Tool = {
    name: "kill_shell",
    description: "Stop a background command started with bash.",
    readOnly: false,
    parameters: { type: "object", properties: { id: { type: "string", description: "The background command's id" } }, required: ["id"] },
    async run(args) {
      const r = await call<{ stopped: boolean }>(host, "exec_kill", { job: String(args.id ?? "") });
      if (isErr(r)) return fail(r);
      return ok(r.stopped ? `Stopped ${String(args.id)}.` : `${String(args.id)} had already finished.`);
    },
  };

  return [...tools, bash, bashOutput, kill];
}
