// Hooks: the person's own scripts, run at fixed points of a turn. Each gets a
// JSON description of the event on stdin. Exit code 2 means "act on this":
//   before_tool  block the call; stderr goes to the model as the reason
//   after_tool   stderr is added to the result the model sees
//   prompt       block the message (stderr shown to the person); otherwise stdout is added as context
//   turn_end     the model continues with stderr as its next instruction ("continued" tells the
//                hook when it already did this once, so it can avoid looping)
// Other exit codes and timeouts are reported but never stop the work.
// Hooks come only from the person's own config, never from a project folder
// (opening a downloaded repo must not run its scripts).

import { spawn } from "node:child_process";

export type HookEvent = "before_tool" | "after_tool" | "prompt" | "turn_end";

export interface HookSpec {
  /** Regular expression on the tool name (tool events only). Default: every tool. */
  match?: string;
  /** Shell command to run. */
  command: string;
  /** Seconds before the hook is stopped. Default 60. */
  timeout?: number;
}

export type HooksConfig = Partial<Record<HookEvent, HookSpec[]>>;

export interface HookOutcome {
  /** Exit code 2 from at least one hook. */
  act: boolean;
  /** stderr of the hooks that exited 2. */
  message: string;
  /** stdout of hooks that exited 0 (prompt context). */
  output: string;
  /** Problems running hooks, for the person to see. */
  problems: string[];
}

function runOne(spec: HookSpec, input: unknown, cwd: string): Promise<{ code: number | null; stdout: string; stderr: string; timedOut: boolean }> {
  return new Promise((resolve) => {
    const child = spawn("bash", ["-c", spec.command], { cwd, stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, ATHENA_HOOK: "1" } });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, (spec.timeout ?? 60) * 1000);
    child.stdout.on("data", (d: Buffer) => (stdout += d.toString()));
    child.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout: stdout.trim(), stderr: stderr.trim(), timedOut });
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ code: -1, stdout: "", stderr: err.message, timedOut: false });
    });
    child.stdin.on("error", () => undefined);
    child.stdin.end(JSON.stringify(input));
  });
}

export class Hooks {
  constructor(
    private config: HooksConfig,
    private cwd: string,
  ) {}

  has(event: HookEvent): boolean {
    return !!this.config[event]?.length;
  }

  async run(event: HookEvent, input: Record<string, unknown>, tool?: string): Promise<HookOutcome> {
    const out: HookOutcome = { act: false, message: "", output: "", problems: [] };
    for (const spec of this.config[event] ?? []) {
      if (tool && spec.match) {
        let re: RegExp;
        try {
          re = new RegExp(`^(?:${spec.match})$`);
        } catch {
          out.problems.push(`Hook match "${spec.match}" is not a valid pattern.`);
          continue;
        }
        if (!re.test(tool)) continue;
      }
      const r = await runOne(spec, { event, cwd: this.cwd, ...input }, this.cwd);
      if (r.timedOut) out.problems.push(`Hook "${spec.command}" took too long and was stopped.`);
      else if (r.code === 2) {
        out.act = true;
        out.message = [out.message, r.stderr || "(the hook gave no reason)"].filter(Boolean).join("\n");
      } else if (r.code === 0) {
        if (r.stdout) out.output = [out.output, r.stdout].filter(Boolean).join("\n");
      } else out.problems.push(`Hook "${spec.command}" failed (exit ${r.code}): ${r.stderr.slice(0, 300)}`);
    }
    return out;
  }
}
