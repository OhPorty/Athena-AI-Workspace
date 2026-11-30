import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import { classifyCommand } from "../permissions/commands.ts";
import { writableRoots } from "./access.ts";
import { fail, ok, type Tool } from "./types.ts";

const require = createRequire(import.meta.url);
let modules: string | undefined;
/**
 * Scripts the model writes can require() the libraries Athena ships (docx,
 * exceljs, pptxgenjs, pdfkit) without installing anything. The person's own
 * NODE_PATH is kept, after Athena's.
 */
export function scriptModules(): string {
  if (modules === undefined) {
    // The node_modules folder that holds docx (its package.json isn't exported, so go by its entry file).
    const entry = require.resolve("docx");
    const at = entry.lastIndexOf(`${path.sep}node_modules${path.sep}`);
    const own = at >= 0 ? entry.slice(0, at + "/node_modules".length) : undefined;
    modules = [own, process.env.NODE_PATH].filter(Boolean).join(path.delimiter);
  }
  return modules;
}

const DEFAULT_TIMEOUT = 120_000;
const MAX_TIMEOUT = 600_000;
const MAX_OUTPUT = 30_000;

function clip(text: string): string {
  if (text.length <= MAX_OUTPUT) return text;
  const head = text.slice(0, MAX_OUTPUT / 2);
  const tail = text.slice(-MAX_OUTPUT / 2);
  return `${head}\n[... ${text.length - MAX_OUTPUT} characters cut from the middle ...]\n${tail}`;
}

export const bashTool: Tool = {
  name: "bash",
  description:
    "Run a shell command in the workspace with bash and return its output and exit code. Use it to run programs, tests, builds, git and package managers. Commands that delete files, discard work or change the system ask the person first. Timeout is 2 minutes by default (up to 10). For something long-running (a dev server, a watcher), set background: true and check on it with bash_output.",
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
  alwaysAsks(args, ctx) {
    const verdict = classifyCommand(String(args.command ?? "").trim(), writableRoots(ctx));
    return verdict.ask ? `This command ${verdict.reasons.join("; ")}.` : undefined;
  },
  async run(args, ctx) {
    const command = String(args.command ?? "").trim();
    if (!command) return fail("command is empty.");
    const reason = bashTool.alwaysAsks!(args, ctx);
    if (reason) {
      const allowed = await ctx.ask({ tool: "bash", summary: command, reason });
      if (!allowed) return fail("The person declined this command. Ask them how they'd like to proceed, or find another way.");
    }
    if (args.background) {
      if (!ctx.background) return fail("Background commands aren't available in this session.");
      const job = ctx.background.start(command, ctx.cwd, ctx.wrapShell);
      await new Promise((r) => setTimeout(r, 300)); // catch an immediate failure or first lines
      return ok(`Started in the background as ${job.id}. Check it with bash_output (id ${job.id}); stop it with kill_shell.\n${ctx.background.read(job.id)}`);
    }
    const timeout = Math.min(Math.max(1000, Number(args.timeout_ms ?? DEFAULT_TIMEOUT)), MAX_TIMEOUT);
    return new Promise((resolve) => {
      const argv = ctx.wrapShell ? ctx.wrapShell(["bash", "-c", command]) : ["bash", "-c", command];
      const child = spawn(argv[0]!, argv.slice(1), {
        cwd: ctx.cwd,
        env: { ...process.env, PAGER: "cat", GIT_PAGER: "cat", TERM: "dumb", NODE_PATH: scriptModules() },
        stdio: ["ignore", "pipe", "pipe"],
        detached: true,
      });
      let out = "";
      const add = (d: Buffer) => {
        if (out.length < MAX_OUTPUT * 4) out += d.toString();
      };
      child.stdout.on("data", add);
      child.stderr.on("data", add);
      let timedOut = false;
      const killTree = () => {
        try {
          if (child.pid) process.kill(-child.pid, "SIGKILL");
        } catch {
          /* already gone */
        }
      };
      const timer = setTimeout(() => {
        timedOut = true;
        killTree();
      }, timeout);
      const onAbort = () => killTree();
      ctx.signal?.addEventListener("abort", onAbort, { once: true });
      child.on("close", (code, sig) => {
        clearTimeout(timer);
        ctx.signal?.removeEventListener("abort", onAbort);
        const body = clip(out.trimEnd()) || "(no output)";
        if (timedOut) resolve(fail(`${body}\n[Timed out after ${timeout / 1000}s and was stopped.]`));
        else if (ctx.signal?.aborted) resolve(fail(`${body}\n[Stopped by the person.]`));
        else if (code === 0) resolve(ok(body));
        else resolve(fail(`${body}\n[Exit code ${code ?? sig}]`));
      });
      child.on("error", (err) => {
        clearTimeout(timer);
        resolve(fail(`Could not start bash: ${err.message}`));
      });
    });
  },
};
