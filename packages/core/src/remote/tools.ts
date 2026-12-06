// Athena's file and command tools for a folder on another computer. Same
// names, parameters and rules as the local ones (read before editing, refuse
// edits to a file that changed since it was read, ask before destructive
// commands), so the model sees no difference. The connector resolves every
// path and refuses anything outside the folder; commands run in its sandbox.

import { mayHavePrefix, meantContent, meantEdit, PREFIX_NOTE } from "../tools/prefix.ts";
import { classifyCommand } from "../permissions/commands.ts";
import { closestHint } from "../tools/files.ts";
import { fail, ok, type Tool, type ToolContext } from "../tools/types.ts";
import type { ExecResult, ReadResult, RemoteHost, StatResult } from "./host.ts";
import { portTaken, portTakenNote } from "../tools/background.ts";

/** Background commands started on each connected folder and not yet seen to stop (the connector stops them all when it disconnects). */
const startedOn = new WeakMap<RemoteHost, Map<string, string>>();
function backgroundOf(host: RemoteHost): Map<string, string> {
  let jobs = startedOn.get(host);
  if (!jobs) startedOn.set(host, (jobs = new Map()));
  return jobs;
}
const runningOn = (host: RemoteHost, except?: string) => [...backgroundOf(host)].filter(([id]) => id !== except).map(([id, command]) => `${id} (${command})`);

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

/** Toolchains a connector can install, and the programs that show one is missing. */
export const TOOLCHAINS: Record<string, { name: string; programs: string[] }> = {
  rust: { name: "Rust (rustup, cargo, rustc)", programs: ["cargo", "rustc", "rustup", "rustfmt", "cargo-clippy"] },
  node: { name: "Node.js (node, npm, npx)", programs: ["node", "npm", "npx"] },
  python: { name: "Python (python, pip)", programs: ["python", "python3", "py", "pip", "pip3"] },
  git: { name: "Git", programs: ["git"] },
};

/**
 * A program failed on something Windows doesn't let sandboxed programs do, which `athena-connect setup` fixes:
 * what, in plain words, or undefined. (A warning that a path couldn't be canonicalized, as rustup gives for the
 * folder's drive letter, isn't a failure.)
 */
export function sandboxSetupNeeded(output: string): string | undefined {
  if (/(NUL device|\bnul\b|\/dev\/null|os\.devnull)[^\n]{0,120}(access is denied|permission denied|os error 5)|(access is denied|permission denied)[^\n]{0,40}['"]?(nul|\/dev\/null)\b/i.test(output)) {
    return "open the null device (NUL)";
  }
  if (/(access is denied|os error 5)[^\n]{0,40}while canonicalizing|failed to canonicalize[^\n]{0,200}(access is denied|os error 5)/i.test(output)) {
    return "find a path's drive letter (canonicalize)";
  }
  // Linux: a program the command started can't read its own /proc entries until each command gets its own process list.
  if (/Failed to create CoreCLR, HRESULT: 0x8007000E/i.test(output)) {
    return "read their own process information (/proc), which .NET needs to start";
  }
  return undefined;
}

/**
 * A failed command that tried to reach past the folder: installing or changing programs (winget, choco, rustup
 * toolchains, Visual Studio's installer...) or opening a path outside it. The sandbox refuses both by design, so
 * trying again another way can't work: the model is told that, and that the person is the one to ask.
 */
export function pastTheFolder(command: string, output: string, folder: string): "install" | "outside" | undefined {
  const c = command.toLowerCase();
  if (/\b(winget|choco|scoop)(\.exe)?\b|\brustup(\.exe)?\s+(toolchain|target|component)\s+(install|add)\b|\brustup(\.exe)?\s+(update|default|self)\b|vs_installer|vs_buildtools|\bmsiexec\b|\bnpm(\.cmd)?\s+(install|i)\s+(-g|--global)\b/.test(c)) return "install";
  if (!/access is denied|access to the path .{0,300} is denied|permission denied|unauthorizedaccess/i.test(output)) return undefined;
  const root = folder.replace(/[\\/]+$/, "").toLowerCase();
  // Commands start at a drive letter standing for the folder (Z:\ and the like), so only paths on C: or on the
  // folder's own drive can be told apart as outside it; the session's own temp folder is the sandbox's.
  const drives = new Set(["c", root[0]]);
  // Quoted paths whole (they can have spaces), then the rest.
  const quoted = [...command.matchAll(/["']([A-Za-z]:\\[^"']*)["']/g)].map((m) => m[1]!);
  const bare = command.replace(/["'][^"']*["']/g, " ").match(/[A-Za-z]:\\[^"'\s;|,)]*/g) ?? [];
  const paths = [...quoted, ...bare].map((p) => p.toLowerCase());
  return paths.some((p) => drives.has(p[0]!) && !p.startsWith(root) && !p.includes("\\temp\\athena-connect-")) ? "outside" : undefined;
}

/**
 * Known ways ordinary commands fail in the Windows sandbox, each with what works instead (found by athena-connect's
 * toolchain suite, which runs real work in the sandbox). The model gets the way that works, not a puzzle.
 */
const SANDBOX_TIPS: { when: (command: string, output: string) => boolean; tip: string }[] = [
  {
    // venv runs ensurepip without PYTHONPATH, where the connector's fix for Python's private temp folders lives.
    when: (c, o) => /\bvenv\b/.test(c) && !/--without-pip/.test(c) && /ensurepip[\s\S]{0,200}returned non-zero exit status/.test(o),
    tip: "In this sandbox `python -m venv` can't install pip in the same step (Python's private temp folders; cpython#134587). Make it in two: `python -m venv --without-pip <dir>`, then `<dir>\\Scripts\\python -m ensurepip --upgrade --default-pip`.",
  },
  {
    // MSYS programs (Git for Windows' sh and bash, so shell-script Git hooks) can't start in an AppContainer yet.
    when: (_c, o) => /0xc0000142|-1073741502/i.test(o) && /\b(sh|bash|hook|msys)\b/i.test(o + _c),
    tip: "MSYS programs (Git for Windows' sh and bash, and so Git hooks written as shell scripts) can't start in this sandbox until MSYS2's runtime fix is released. Use PowerShell instead of sh/bash; if a Git hook is what failed, tell the person (they can run that commit themselves).",
  },
];

export function sandboxTip(command: string, output: string): string | undefined {
  return SANDBOX_TIPS.find((t) => t.when(command, output))?.tip;
}

/** Where each toolchain's downloaded dependencies are, inside the sandbox (the connector points the caches there). */
function dependencySources(windows: boolean, cache?: string): string {
  const v = (name: string) => (windows ? `$env:${name}` : `$${name}`);
  const sep = windows ? "\\" : "/";
  const cargo = cache ? `${cache}${sep}cargo` : v("CARGO_HOME");
  const go = cache ? `${cache}${sep}go${sep}pkg${sep}mod` : v("GOMODCACHE");
  return [
    `Rust crates in ${cargo}${sep}registry${sep}src${sep}*${sep}<crate>-<version>`,
    `npm packages in node_modules`,
    `Python packages in the venv's ${windows ? "Lib\\site-packages" : "lib/python*/site-packages"}`,
    `Go modules in ${go}`,
  ].join("; ");
}

/** What the model needs to know about the project's dependency cache to use it, as plain facts. */
function cacheFacts(cache?: string): string {
  if (!cache) return "";
  return ` That's the project's own dependency cache, kept between sessions; CARGO_HOME, GOMODCACHE and npm's and pip's caches are already set to it for every command, so setting one to another folder points the tool somewhere the sandbox can't read.`;
}

/**
 * A Rust build that failed on a dependency's API (a method, field, function or argument count that isn't there):
 * a pointer to that version's source, which the web's docs (the newest version) can't replace.
 */
export function apiMismatchHint(output: string, windows: boolean, cache?: string): string | undefined {
  if (!/error\[E0(599|609|061|107|425|412|432|433|560|277)\]/.test(output)) return undefined;
  if (!/no method named|no field|no function or associated item|no associated function|takes \d+ (generic )?arguments? but|cannot find .{0,80} in (crate|module)|unresolved import/.test(output)) return undefined;
  const sep = windows ? "\\" : "/";
  const cargo = cache ? `${cache}${sep}cargo${sep}registry${sep}src` : windows ? "$env:CARGO_HOME\\registry\\src" : "$CARGO_HOME/registry/src";
  return `Some of these errors are about a dependency's API. The exact version this project uses is downloaded at ${cargo}${sep}*${sep}<crate>-<version> (its version is in Cargo.lock): search its source there for the real names and signatures, rather than web docs, which usually describe the newest version. If it isn't there yet, \`cargo fetch\` downloads the locked versions into it.${cacheFacts(cache)}`;
}

/** Output that says something was refused (an access check, or a program the sandbox kept from starting). */
export function refusedSomething(output: string): boolean {
  return /access is denied|access to the path .{0,300} is denied|permission denied|\bEACCES\b|\bEPERM\b|operation not permitted|unauthorizedaccess|0xc0000022|0xc0000142|-1073741502|requested registry access is not allowed/i.test(output);
}

/** How long an offer to install waits for an answer before it counts as no. */
export const INSTALL_ASK_MS = 2 * 60_000;

/** The program a failed command couldn't find, from PowerShell's, cmd's or a Unix shell's words for it. */
export function missingProgram(output: string): string | undefined {
  const m =
    output.match(/The term '([^']+)' is not recognized as (?:the )?name of a cmdlet/i) ??
    output.match(/'([^']+)' is not recognized as an internal or external command/i) ??
    output.match(/command not found: ([\w.+-]+)/) ??
    output.match(/(?:^|\n)(?:[^\n:]*: )?(?:line \d+: )?([\w.+-]+): (?:command )?not found/);
  return m?.[1]?.toLowerCase().replace(/\.exe$/, "");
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
    const slashes = (s: string) => s.replace(/\\/g, "/").replace(/\/{2,}/g, "/").replace(/\/+$/, "");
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
      let content = String(args.content ?? "");
      let note = "";
      if (st.exists && mayHavePrefix(content)) {
        const now = await call<ReadResult>(host, "read", { path: place(args.path) });
        const meant = isErr(now) ? undefined : meantContent(now.text ?? "", content);
        if (meant?.changed) [content, note] = [meant.content, PREFIX_NOTE];
      }
      const w = await call<{ path: string; mtime: number }>(host, "write", { path: place(args.path), text: content });
      if (isErr(w)) return fail(w);
      ctx.readFiles.set(key(w.path), w.mtime);
      const lines = content === "" ? 0 : content.replace(/\n$/, "").split("\n").length;
      return ok(`${st.exists ? "Wrote" : "Created"} ${w.path} (${lines} line${lines === 1 ? "" : "s"}).${note}`);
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
      if (String(args.old_text ?? "") === "") return fail("old_text is empty. Give the exact text to replace.");
      const r = await call<ReadResult>(host, "read", { path: place(args.path) });
      if (isErr(r)) return fail(/no such|not found|doesn't exist/i.test(r) ? `No file at ${place(args.path)}. Use write to create it.` : r);
      if (r.binary) return fail(`${r.path} is a binary file.`);
      const readAt = ctx.readFiles.get(key(r.path));
      if (readAt === undefined) return fail(`Read ${r.path} first, then edit it.`);
      if (readAt !== r.mtime) return fail(`${r.path} changed since you read it. Read it again first.`);
      const text = r.text ?? "";
      const { oldText, newText, note } = meantEdit(text, String(args.old_text), String(args.new_text ?? ""));
      if (oldText === newText) return fail("old_text and new_text are the same, so nothing would change.");
      const count = text.split(oldText).length - 1;
      if (count === 0) return fail(`old_text was not found in ${r.path}.${closestHint(text, oldText)}`);
      if (count > 1 && !args.replace_all) return fail(`old_text appears ${count} times in ${r.path}. Include more surrounding lines so it matches once, or set replace_all.`);
      const updated = args.replace_all ? text.split(oldText).join(newText) : text.replace(oldText, () => newText);
      const w = await call<{ path: string; mtime: number }>(host, "write", { path: r.path, text: updated, expectMtime: r.mtime });
      if (isErr(w)) return fail(w);
      ctx.readFiles.set(key(w.path), w.mtime);
      return ok(`Edited ${w.path}${count > 1 ? ` (${count} replacements)` : ""}.${note}`);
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

  /**
   * Commands start in the folder already, so a leading `cd` into the folder itself is dropped (on Windows it would
   * fail anyway: PowerShell can't move to the folder by its full path from inside the sandbox).
   */
  const withoutCdIntoFolder = (command: string): string => {
    const m = command.match(/^\s*(?:cd|chdir|pushd|set-location|sl)(?:\s+-(?:literalpath|path))?\s+(?:"([^"]*)"|'([^']*)'|([^\s;&|]+))\s*(&&|;|\n|$)\s*/i);
    if (!m || place(m[1] ?? m[2] ?? m[3]) !== ".") return command;
    return command.slice(m[0].length);
  };

  /** Toolchains the person said no to (or didn't answer about) in this conversation: not offered again. */
  const declined = new Set<string>();

  /**
   * A command failed because a program isn't installed: if the connector can install its toolchain, ask the person
   * (no answer in a couple of minutes is a no). Returns what to tell the model, or undefined when there's no offer.
   */
  async function offerInstall(output: string, ctx: ToolContext): Promise<{ installed: boolean; note: string } | undefined> {
    const program = missingProgram(output);
    if (!program) return undefined;
    const kit = Object.entries(TOOLCHAINS).find(([, t]) => t.programs.includes(program));
    if (!kit) return undefined;
    const [id, { name }] = kit;
    const machine = host.info.machine;
    // Installed there, but the sandbox can't reach it: installing again wouldn't help, so nothing is offered.
    const at = host.info.installed?.[id];
    if (at) return { installed: false, note: `[${name} is installed on ${machine} (in ${at}), but commands here can't reach it, so installing it again wouldn't help. Tell the person; the connector on ${machine} may need updating.]` };
    if (!host.info.installable?.includes(id)) return undefined;
    const no = `[${program} isn't installed on ${machine}, and the person chose not to install ${name} there (or didn't answer). Don't try to install it yourself: carry on without it, and say what you couldn't run or check.]`;
    if (declined.has(id)) return { installed: false, note: no };
    const yes = await ctx.ask({
      tool: "install",
      summary: `Install ${name} on ${machine}?`,
      reason: `A command needs ${program}, which isn't installed there. Installing puts it in your user account on ${machine}, outside the project folder; nothing else changes. No answer in ${INSTALL_ASK_MS / 60_000} minutes counts as no.`,
      expiresInMs: INSTALL_ASK_MS,
    });
    if (!yes) {
      declined.add(id);
      return { installed: false, note: no };
    }
    const r = await call<{ installed: string; output: string }>(host, "install", { toolchain: id }, 30 * 60_000);
    if (isErr(r)) {
      declined.add(id);
      return { installed: false, note: `[The person said yes, but installing ${name} on ${machine} failed: ${r}. Carry on without it, and tell them.]` };
    }
    return { installed: true, note: `[${name} wasn't installed on ${machine}; the person said yes and it's installed now (${r.installed}). The command ran again:]` };
  }

  const tools: Tool[] = [read, write, edit, glob, grep];
  if (!host.info.commands) return tools;

  /** Destructive commands still ask, even though they can't leave the folder. */
  function risk(command: string): string | undefined {
    // Paths are the other computer's, and the sandbox already keeps commands in the folder: only the command's own risk is checked here.
    const verdict = classifyCommand(command, ["/"], { windows: host.info.os === "windows" });
    return verdict.ask ? `This command ${verdict.reasons.join("; ")}.` : undefined;
  }
  async function allowed(command: string, ctx: ToolContext): Promise<string | undefined> {
    const reason = risk(command);
    if (!reason) return undefined;
    const yes = await ctx.ask({ tool: "bash", summary: command, reason });
    return yes ? undefined : "The person declined this command. Ask them how they'd like to proceed, or find another way.";
  }

  const bash: Tool = {
    name: "bash",
    description:
      `Run a ${shell} command in ${where} and return its output and exit code. Use it to run programs, tests, builds, git and package managers. ` +
      "Commands can only reach this folder (everything else on that computer is hidden from them). Commands that delete files or discard work ask the person first. " +
      `The exact version of each dependency the project uses is downloaded where commands can read it, so its real API can be searched there: ${dependencySources(host.info.os === "windows", host.info.cache)} (if one isn't there yet, cargo fetch, npm install or pip install downloads the locked versions; folders outside the project, like the person's own .cargo, can't be read from here).${cacheFacts(host.info.cache)} ` +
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
    alwaysAsks: (args) => risk(withoutCdIntoFolder(String(args.command ?? "").trim())),
    async run(args, ctx) {
      const command = withoutCdIntoFolder(String(args.command ?? "").trim());
      if (!command) return ok("Commands already run in the folder; nothing else to do.");
      const no = await allowed(command, ctx);
      if (no) return fail(no);
      if (args.background) {
        const earlier = runningOn(host);
        const r = await call<{ job: string; output: string }>(host, "exec_start", { command });
        if (isErr(r)) return fail(r);
        backgroundOf(host).set(r.job, command);
        const port = portTaken(r.output) ? portTakenNote(earlier) : undefined;
        return ok(`Started in the background as ${r.job}. Check it with bash_output (id ${r.job}); stop it with kill_shell.\n${r.output}${port ? `\n${port}` : ""}`);
      }
      const timeout = Math.min(Math.max(1000, Number(args.timeout_ms ?? DEFAULT_TIMEOUT)), MAX_TIMEOUT);
      const run = () => call<ExecResult>(host, "exec", { command, timeoutMs: timeout }, timeout + 15_000);
      const shown = (r: ExecResult) => {
        const body = clip(r.output.trimEnd()) || "(no output)";
        if (r.timedOut) return fail(`${body}\n[Timed out after ${timeout / 1000}s and was stopped.]`);
        return r.code === 0 ? ok(body) : fail(`${body}\n[Exit code ${r.code ?? "signal"}]`);
      };
      const r = await run();
      if (isErr(r)) return fail(r);
      const limit = r.code !== 0 && !r.timedOut ? sandboxSetupNeeded(r.output) : undefined;
      if (limit) {
        const machine = host.info.machine;
        return fail(`${clip(r.output.trimEnd())}\n[Exit code ${r.code ?? "signal"}]\n[This failed in the sandbox on ${machine}, not in the project: programs there can't ${limit}, which the sandbox doesn't allow until it's set up. The person fixes it once by running "athena-connect setup" on ${machine}, which asks them for administrator approval (sudo on Linux). Tell them that, and carry on with what doesn't need it.]`);
      }
      const tip = r.code !== 0 && !r.timedOut ? sandboxTip(command, r.output) : undefined;
      if (tip) return fail(`${clip(r.output.trimEnd())}\n[Exit code ${r.code ?? "signal"}]\n[${tip}]`);
      if (r.code !== 0 && !r.timedOut) {
        const offer = await offerInstall(r.output, ctx);
        if (offer && !offer.installed) return fail(`${clip(r.output.trimEnd())}\n${offer.note}`);
        if (offer?.installed) {
          const again = await run();
          if (isErr(again)) return fail(`${offer.note}\n${again}`);
          const result = shown(again);
          return { ...result, content: `${offer.note}\n${result.content}` };
        }
        // Installed there, but out of the sandbox's reach (the connector's self-check): not missing.
        const missing = missingProgram(r.output);
        const at = missing && host.info.unreachable?.[missing.toLowerCase().replace(/\.(exe|cmd|bat)$/, "")];
        if (missing && at) {
          return fail(`${clip(r.output.trimEnd())}\n[Exit code ${r.code ?? "signal"}]\n[${missing} is installed on ${host.info.machine} (in ${at}), but commands here can't reach it: that's the sandbox, not the project. The person fixes it by running "athena-connect setup" there, which opens toolchain folders to it. Tell them, and carry on with what doesn't need it.]`);
        }
        const past = pastTheFolder(command, r.output, host.info.folder);
        if (past) {
          const { machine, folder } = host.info;
          const what = past === "install" ? "Installing or changing programs" : "Looking at or changing anything outside the folder";
          return fail(`${clip(r.output.trimEnd()) || "(no output)"}\n[Exit code ${r.code ?? "signal"}]\n[${what} isn't possible from here: commands on ${machine} can only change the project folder (${folder}) and read the toolchains on its PATH, and the sandbox refuses everything else, whichever way it's tried. If something needs installing, tell the person what and how${host.info.canAllow ? "; if a program needs to read something outside the folder, request_access asks the person for it" : ""}. Carry on with what you can do.]`);
        }
        // Refused, and none of the above knows why: it may be the sandbox, not the project.
        if (refusedSomething(r.output)) {
          return fail(`${clip(r.output.trimEnd())}\n[Exit code ${r.code ?? "signal"}]\n[Something was refused here. Commands on ${host.info.machine} run in a sandbox that lets them change only the project folder (${host.info.folder}) and read the toolchains on its PATH, so a refusal can be the sandbox holding back something the program needs, not a fault in the project. If what was refused is in the project folder, look into it there; if it's outside it or it isn't clear, tell the person what failed and what was refused${host.info.canAllow ? " (or, if a program needs to read a folder outside, ask for it with request_access)" : ""}, rather than work around it.]`);
        }
      }
      const shownResult = shown(r);
      const port = r.code !== 0 && portTaken(r.output) ? portTakenNote(runningOn(host)) : undefined;
      if (port) return { ...shownResult, content: `${shownResult.content}\n${port}` };
      const hint = r.code !== 0 && !r.timedOut ? apiMismatchHint(r.output, host.info.os === "windows", host.info.cache) : undefined;
      return hint ? { ...shownResult, content: `${shownResult.content}\n[${hint}]` } : shownResult;
    },
  };

  const bashOutput: Tool = {
    name: "bash_output",
    description: "Read new output from a background command started with bash (background: true), and whether it's still running. Without an id, lists the background commands still running.",
    readOnly: true,
    parameters: { type: "object", properties: { id: { type: "string", description: "The background command's id" } } },
    async run(args) {
      const id = String(args.id ?? "").trim();
      if (!id) return ok(runningOn(host).join("\n") || "No background commands are running.");
      const r = await call<{ output: string; running: boolean; code: number | null }>(host, "exec_output", { job: id });
      if (isErr(r)) {
        backgroundOf(host).delete(id);
        return fail(r);
      }
      if (!r.running) backgroundOf(host).delete(id);
      const port = portTaken(r.output) ? portTakenNote(runningOn(host, id)) : undefined;
      return ok(`${clip(r.output.trimEnd()) || "(no new output)"}\n[${r.running ? "Still running" : `Finished, exit code ${r.code ?? "signal"}`}]${port ? `\n${port}` : ""}`);
    },
  };

  const kill: Tool = {
    name: "kill_shell",
    description: "Stop a background command started with bash.",
    readOnly: false,
    parameters: { type: "object", properties: { id: { type: "string", description: "The background command's id" } }, required: ["id"] },
    async run(args) {
      const r = await call<{ stopped: boolean }>(host, "exec_kill", { job: String(args.id ?? "") });
      backgroundOf(host).delete(String(args.id ?? ""));
      if (isErr(r)) return fail(r);
      return ok(r.stopped ? `Stopped ${String(args.id)}.` : `${String(args.id)} had already finished.`);
    },
  };

  // Reading a path outside the folder, when a program needs it: the person decides, the connector checks and opens it.
  const requestAccess: Tool = {
    name: "request_access",
    // It changes nothing in the folder, and asks the person itself (a generic permission prompt would ask twice).
    readOnly: true,
    description: `Ask the person to let commands in ${where} also read a path outside it (read only, for this folder only, remembered), when a program needs something there: a tool's data or settings folder that commands were refused, say. The person decides. Whatever they approve, the connector never opens a whole drive, their user folder, anything containing the project, or where credentials are kept. Say why it's needed.`,
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "The full path on that computer, as narrow as will do (the folder the program reads, not its parent)" },
        reason: { type: "string", description: "What needs it and why, for the person" },
      },
      required: ["path", "reason"],
    },
    async run(args, ctx) {
      const path = String(args.path ?? "").trim();
      if (!path) return fail("Name the path to ask for.");
      const machine = host.info.machine;
      const yes = await ctx.ask({
        tool: "access",
        summary: `Let commands in this folder on ${machine} read ${path}?`,
        reason: `${String(args.reason ?? "").trim()} Read only, for this folder only. It's remembered, and shown each time athena-connect starts there; "athena-connect disallow" there takes it back.`,
      });
      if (!yes) return fail(`[The person said no to reading ${path}. Carry on without it, and say what that leaves undone.]`);
      const r = await call<{ allowed: string }>(host, "allow", { path });
      if (isErr(r)) return fail(`[The person said yes, but ${path} couldn't be opened: ${r}. Tell them.]`);
      return ok(`Commands in this folder on ${machine} may now read ${r.allowed} (read only). Run what needed it again.`);
    },
  };

  return [...tools, bash, bashOutput, kill, ...(host.info.canAllow ? [requestAccess] : [])];
}
