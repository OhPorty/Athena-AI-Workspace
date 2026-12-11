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
  /** Why Athena stopped it, when Athena did (not the model, not the command itself). */
  stoppedBecause?: string;
}

/** pkill -f looks at whole command lines: the one it is written in fits its own pattern. */
export const endedItself = (command: string, exit: number | string | null | undefined) =>
  (exit === "SIGTERM" || exit === 143) && /\bpkill\b[^;|&]*\s-\w*f/.test(command) ? " (its own pkill -f also matched the shell this command runs in, and stopped it: nothing after the pkill was run)" : "";

/** Output that says a server couldn't listen because its port is taken (Node, Python, Rust, .NET, Go, Vite, Windows). */
export function portTaken(output: string): boolean {
  return /EADDRINUSE|address already in use|Only one usage of each socket address|port \d+ is (already )?in use|address in use|os error 10048|WSAEADDRINUSE/i.test(output);
}

/**
 * What to say when a port is taken and background commands started earlier are still running: one of them most
 * likely holds it (a server started in an earlier turn is easy to forget).
 */
export function portTakenNote(running: string[]): string | undefined {
  if (!running.length) return undefined;
  return `[The port is taken. Background commands started earlier are still running: ${running.join("; ")}. One of them is most likely holding it: use that server as it is, or stop it with kill_shell and start again.]`;
}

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
    const status = job.exit === undefined ? `still running (${secs}s)` : job.stoppedBecause ? `stopped: ${job.stoppedBecause}` : `finished with exit code ${job.exit}${endedItself(job.command, job.exit)}`;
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

  /** The commands still running, as "id (command)". */
  running(): string[] {
    return [...this.jobs.values()].filter((j) => j.exit === undefined).map((j) => `${j.id} (${j.command})`);
  }

  list(): string {
    if (!this.jobs.size) return "No background commands.";
    return [...this.jobs.values()].map((j) => `${j.id}: ${j.exit === undefined ? "running" : j.stoppedBecause ? `stopped (${j.stoppedBecause})` : `exited ${j.exit}`} · ${j.command}`).join("\n");
  }

  /** Stop every command still running; `because` is what bash_output says of them afterwards. */
  stopAll(because?: string) {
    for (const job of this.jobs.values()) {
      if (job.exit !== undefined) continue;
      if (because) job.stoppedBecause = because;
      this.kill(job.id);
    }
  }

  private idle?: ReturnType<typeof setTimeout>;

  /**
   * Between turns: stop everything still running once the conversation has been idle for `minutes` (a dev server
   * started for one look shouldn't run for days, and no model has to remember to stop it). A new turn calls busy().
   */
  idleAfter(minutes: number) {
    this.busy();
    if (!this.running().length) return;
    this.idle = setTimeout(() => this.stopAll(`the conversation was idle for ${minutes} minutes after a turn ended`), minutes * 60_000);
    this.idle.unref?.();
  }

  busy() {
    if (this.idle) clearTimeout(this.idle);
    this.idle = undefined;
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
    const id = String(args.id);
    const out = ctx.background.read(id);
    if (out === undefined) return fail(`No background command ${id}. ${ctx.background.list()}`);
    const port = portTaken(out) ? portTakenNote(ctx.background.running().filter((r) => !r.startsWith(`${id} `))) : undefined;
    return ok(port ? `${out}\n${port}` : out);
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
