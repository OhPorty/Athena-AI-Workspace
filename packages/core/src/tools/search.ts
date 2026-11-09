// File search by name (glob) and by content (grep), both through ripgrep so
// .gitignore'd and hidden build folders stay out of the way.

import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import { allowRead } from "./access.ts";
import { displayPath, resolvePath } from "./paths.ts";
import { fail, ok, type Tool, type ToolContext } from "./types.ts";

const MAX_RESULTS = 200;

function rg(args: string[], cwd: string, signal?: AbortSignal): Promise<{ code: number | null; out: string; err: string }> {
  return new Promise((resolve) => {
    const child = spawn("rg", args, { cwd, signal });
    let out = "";
    let err = "";
    child.stdout.on("data", (d: Buffer) => {
      if (out.length < 2_000_000) out += d.toString();
    });
    child.stderr.on("data", (d: Buffer) => (err += d.toString()));
    child.on("close", (code) => resolve({ code, out, err }));
    child.on("error", (e) => resolve({ code: -1, out: "", err: e.message }));
  });
}

async function searchRoot(args: Record<string, unknown>, ctx: ToolContext, tool: string): Promise<{ root?: string; error?: string }> {
  const root = resolvePath(ctx.cwd, String(args.path ?? "."));
  if (!(await fs.stat(root).catch(() => undefined))) return { error: `Nothing at ${String(args.path)}.` };
  if (!(await allowRead(ctx, tool, root))) return { error: `The person declined access to ${root}, which is outside the workspace. Search inside the workspace, or ask them.` };
  return { root };
}

export const globTool: Tool = {
  name: "glob",
  description:
    'Find files by name pattern, e.g. "**/*.ts" or "src/**/test_*.py". Returns paths, most recently changed first. Skips files ignored by .gitignore.',
  readOnly: true,
  parameters: {
    type: "object",
    properties: {
      pattern: { type: "string", description: "Glob pattern" },
      path: { type: "string", description: "Folder to search in (default: the workspace)" },
    },
    required: ["pattern"],
  },
  async run(args, ctx) {
    const { root, error } = await searchRoot(args, ctx, "glob");
    if (!root) return fail(error!);
    const pattern = String(args.pattern ?? "");
    const res = await rg(["--files", "--hidden", "-g", "!.git", "-g", pattern], root, ctx.signal);
    if (res.code === -1) return fail(`ripgrep (rg) is not available: ${res.err}`);
    if (res.code === 2 && res.err) return fail(res.err.trim());
    const files = res.out.split("\n").filter(Boolean);
    if (!files.length) return ok("No files matched.");
    const withTimes = await Promise.all(
      files.map(async (f) => {
        const abs = path.join(root, f);
        const st = await fs.stat(abs).catch(() => undefined);
        return { abs, t: st?.mtimeMs ?? 0 };
      }),
    );
    withTimes.sort((a, b) => b.t - a.t);
    const shown = withTimes.slice(0, MAX_RESULTS).map((f) => displayPath(ctx.cwd, f.abs));
    const more = files.length > MAX_RESULTS ? `\n[${files.length - MAX_RESULTS} more not shown. Narrow the pattern.]` : "";
    return ok(shown.join("\n") + more);
  },
};

export const grepTool: Tool = {
  name: "grep",
  description:
    "Search file contents with a regular expression (ripgrep syntax). By default lists the files that match; set output to \"content\" for matching lines with line numbers, or \"count\" for counts per file.",
  readOnly: true,
  parameters: {
    type: "object",
    properties: {
      pattern: { type: "string", description: "Regular expression to search for" },
      path: { type: "string", description: "File or folder to search (default: the workspace)" },
      glob: { type: "string", description: 'Only search files matching this glob, e.g. "*.py"' },
      output: { type: "string", enum: ["files", "content", "count"], description: "What to return (default files)" },
      ignore_case: { type: "boolean", description: "Case-insensitive search" },
      context: { type: "integer", description: "Lines of context around each match (content output only)" },
    },
    required: ["pattern"],
  },
  async run(args, ctx) {
    const { root, error } = await searchRoot(args, ctx, "grep");
    if (!root) return fail(error!);
    const mode = String(args.output ?? "files");
    const rgArgs = ["--hidden", "-g", "!.git", "--no-heading", "--color", "never"];
    if (args.ignore_case) rgArgs.push("-i");
    if (args.glob) rgArgs.push("-g", String(args.glob));
    if (mode === "files") rgArgs.push("-l");
    else if (mode === "count") rgArgs.push("-c");
    else {
      rgArgs.push("-n");
      if (args.context) rgArgs.push("-C", String(Number(args.context)));
    }
    // A workspace-relative search path makes ripgrep print workspace-relative results.
    rgArgs.push("-e", String(args.pattern ?? ""), "--", displayPath(ctx.cwd, root));
    const res = await rg(rgArgs, ctx.cwd, ctx.signal);
    if (res.code === -1) return fail(`ripgrep (rg) is not available: ${res.err}`);
    if (res.code === 1) return ok("No matches.");
    if (res.code !== 0) return fail(res.err.trim() || "Search failed.");
    const linesOut = res.out.split("\n").filter(Boolean).map((l) => l.replace(/^\.\//, ""));
    const limit = mode === "content" ? 400 : MAX_RESULTS;
    const more = linesOut.length > limit ? `\n[${linesOut.length - limit} more lines not shown. Narrow the search.]` : "";
    return ok(linesOut.slice(0, limit).join("\n") + more);
  },
};
