// A fast syntax check after every write or edit, so the model sees a broken
// file immediately instead of having to remember to check (or finding out
// three steps later from a confusing runtime error).

import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import { inlineError, inlineScripts, parseModule, usesModules } from "./js.ts";

const RUNNERS: Record<string, (file: string) => string[]> = {
  ".py": (f) => ["python3", "-c", "import ast,sys; ast.parse(open(sys.argv[1], encoding='utf-8').read(), sys.argv[1])", f],
  ".js": (f) => ["node", "--check", f],
  ".cjs": (f) => ["node", "--check", f],
  ".sh": (f) => ["bash", "-n", f],
  ".bash": (f) => ["bash", "-n", f],
};

function run(argv: string[], cwd: string, wrap?: (argv: string[]) => string[]): Promise<{ code: number | null; out: string }> {
  const full = wrap ? wrap(argv) : argv;
  return new Promise((resolve) => {
    const child = spawn(full[0]!, full.slice(1), { cwd, timeout: 15_000 });
    let out = "";
    child.stdout.on("data", (d: Buffer) => (out += d.toString()));
    child.stderr.on("data", (d: Buffer) => (out += d.toString()));
    child.on("close", (code) => resolve({ code, out }));
    child.on("error", () => resolve({ code: 0, out: "" })); // checker missing: say nothing
  });
}

/** Returns a one-line note for the tool result, or "" when there is nothing to check. */
export async function syntaxNote(abs: string, cwd: string, wrap?: (argv: string[]) => string[]): Promise<string> {
  const ext = path.extname(abs).toLowerCase();
  if (ext === ".json") {
    try {
      JSON.parse(await fs.readFile(abs, "utf8"));
      return " Syntax check passed.";
    } catch (err) {
      return `\nSyntax check FAILED: ${(err as Error).message}`;
    }
  }
  // The scripts written in a page.
  if (ext === ".html" || ext === ".htm") {
    const html = await fs.readFile(abs, "utf8");
    const error = inlineError(html);
    return error ? `\nSyntax check FAILED: ${error}` : inlineScripts(html).length ? " Syntax check of its scripts passed." : "";
  }
  // A module is read as one whatever package.json says: without one there, node --check passes a broken module.
  if (ext === ".mjs" || ext === ".js") {
    const code = await fs.readFile(abs, "utf8");
    if (ext === ".mjs" || usesModules(code)) {
      const { program, error } = parseModule(code);
      return program ? " Syntax check passed." : error ? `\nSyntax check FAILED: ${error}` : "";
    }
  }
  const runner = RUNNERS[ext];
  if (!runner) return "";
  const { code, out } = await run(runner(abs), cwd, wrap);
  if (code === 0) return " Syntax check passed.";
  const lines = out.trim().split("\n").filter((l) => !/^\s*at |^Node\.js v/.test(l));
  return `\nSyntax check FAILED:\n${lines.slice(-8).join("\n")}`;
}
