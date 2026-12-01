// Background commands: start a long job (a dev server, a long test run), keep
// working, and check on it later. Output is kept per job; each read returns
// only what's new since the last read.

import { scriptModules } from "./shell.ts";
import { spawn, type ChildProcess } from "node:child_process";
import { fail, ok, type Tool } from "./types.ts";

const MAX_KEPT = 200_000;

interface Job {
  id: string;
  command: string;
  child: ChildProcess;
  output: string;
  readUpTo: number;
  dropped: number;
  exit?: number | string;
  started: number;
}

/** pkill -f looks at whole command lines: the one it is written in fits its own pattern. */
export const endedItself = (command: string, exit: number | string | null | undefined) =>
  (exit === "SIGTERM" || exit === 143) && /\bpkill\b[^;|&]*\s-\w*f/.test(command) ? " (its own pkill -f also matched the shell this command runs in, and stopped it: nothing after the pkill was run)" : "";

export class BackgroundJobs {
  private jobs = new Map<string, Job>();
  private next = 1;

  start(command: string, cwd: string, wrap?: (argv: string[]) => string[]): Job {
    const argv = wrap ? wrap(["bash", "-c", command]) : ["bash", "-c", command];
    const child = spawn(argv[0]!, argv.slice(1), {
      cwd,
      env: { ...process.env, PAGER: "cat", GIT_PAGER: "cat", TERM: "dumb", NODE_PATH: scriptModules() },
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    });
    const job: Job = { id: `bg${this.next++}`, command, child, output: "", readUpTo: 0, dropped: 0, started: Date.now() };
    const add = (d: Buffer) => {
      job.output += d.toString();
      if (job.output.length > MAX_KEPT) {
        const cut = job.output.length - MAX_KEPT;
        job.output = job.output.slice(cut);
        job.dropped += cut;
        job.readUpTo = Math.max(0, job.readUpTo - cut);
      }
    };
    child.stdout?.on("data", add);
    child.stderr?.on("data", add);
    child.on("close", (code, sig) => (job.exit = code ?? sig ?? "unknown"));
    child.on("error", (err) => {
      job.output += `\n[could not start: ${err.message}]`;
      job.exit = "error";
    });
    this.jobs.set(job.id, job);
    return job;
  }

  /** Take over a command that is still running (its output so far, and from here on). */
  adopt(command: string, child: ChildProcess, output: string): Job {
    const job: Job = { id: `bg${this.next++}`, command, child, output, readUpTo: output.length, dropped: 0, started: Date.now() };
    const add = (d: Buffer) => {
      if (job.output.length < MAX_KEPT) job.output += d.toString();
    };
    child.stdout?.on("data", add);
    child.stderr?.on("data", add);
    child.on("close", (code, sig) => (job.exit = code ?? sig ?? "unknown"));
    this.jobs.set(job.id, job);
    return job;
  }

  read(id: string): string | undefined {
    const job = this.jobs.get(id);
    if (!job) return undefined;
    const fresh = job.output.slice(job.readUpTo);
    job.readUpTo = job.output.length;
    const secs = Math.round((Date.now() - job.started) / 1000);
    const status = job.exit === undefined ? `still running (${secs}s)` : `finished with exit code ${job.exit}${endedItself(job.command, job.exit)}`;
    const clip = fresh.length > 30_000 ? `[... ${fresh.length - 30_000} characters skipped ...]\n${fresh.slice(-30_000)}` : fresh;
    return `[${id}: ${status}]\n${clip.trimEnd() || "(no new output)"}`;
  }

  kill(id: string): boolean {
    const job = this.jobs.get(id);
    if (!job) return false;
    try {
      if (job.child.pid) process.kill(-job.child.pid, "SIGTERM");
    } catch {
      /* already gone */
    }
    return true;
  }

  list(): string {
    if (!this.jobs.size) return "No background commands.";
    return [...this.jobs.values()].map((j) => `${j.id}: ${j.exit === undefined ? "running" : `exited ${j.exit}`} · ${j.command}`).join("\n");
  }

  stopAll() {
    for (const id of this.jobs.keys()) this.kill(id);
  }
}

export const bashOutputTool: Tool = {
  name: "bash_output",
  description: "Read new output from a background command started with bash (background: true), and whether it is still running. Without an id, lists the background commands.",
  readOnly: true,
  parameters: { type: "object", properties: { id: { type: "string", description: "The id bash returned, e.g. bg1" } } },
  async run(args, ctx) {
    if (!ctx.background) return fail("Background commands aren't available in this session.");
    if (!args.id) return ok(ctx.background.list());
    return ((out) => (out === undefined ? fail(`No background command ${String(args.id)}. ${ctx.background!.list()}`) : ok(out)))(ctx.background.read(String(args.id)));
  },
};

export const killShellTool: Tool = {
  name: "kill_shell",
  description: "Stop a background command started with bash (background: true).",
  readOnly: false,
  parameters: { type: "object", properties: { id: { type: "string", description: "The id bash returned, e.g. bg1" } }, required: ["id"] },
  async run(args, ctx) {
    if (!ctx.background) return fail("Background commands aren't available in this session.");
    return ctx.background.kill(String(args.id)) ? ok(`Stopped ${String(args.id)}.`) : fail(`No background command ${String(args.id)}.`);
  },
};
