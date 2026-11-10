// Subagents: the main model hands a self-contained job to a helper agent with
// a fresh context, and gets back only its report. On a small local GPU the
// main model is unloaded while the helper works, and the helper is unloaded
// when it's done, so only one model is ever in memory; the main model loads
// again on its next step.

import { promises as fs } from "node:fs";
import type { Agent, AgentEvent } from "../loop/agent.ts";
import { fail, ok, type Tool, type ToolContext } from "../tools/types.ts";

export type SubagentKind = "explore" | "general";

export interface SubagentRun {
  kind: SubagentKind;
  description: string;
  prompt: string;
}

export interface SubagentHooks {
  /** Build the helper agent for this job. */
  createAgent(kind: SubagentKind, ctx: ToolContext): Promise<Agent>;
  /** Before the helper starts: free memory (e.g. unload the main model). */
  beforeRun?(): Promise<void>;
  /** After it finishes, whatever happened: free memory again (e.g. unload the helper). */
  afterRun?(): Promise<void>;
  /** Progress from inside the helper, for the UI. */
  onEvent?(run: SubagentRun, event: AgentEvent): void;
}

export const SUBAGENT_PROMPT = `You are working as a helper for Athena on one task. Athena gave you the task below and will only see your final message, not your tool calls, so make that message the complete report: what you found or did, with exact file paths, line numbers, commands and results. Say plainly if something failed or you couldn't finish.`;

export function makeTaskTool(hooks: SubagentHooks): Tool {
  return {
    name: "task",
    description:
      'Hand a self-contained job to a helper agent with a fresh context; you get back only its final report. Use it for research that would fill your context (searching a codebase, reading many files) or for a separate piece of work. kind "explore" can only look (read, search, read-only commands); kind "general" can also edit and run commands. Write the prompt so the helper needs nothing else: the goal, what you already know, and what to report back.',
    // The helper's own actions go through permissions one by one, so starting one needs no yes.
    readOnly: true,
    parameters: {
      type: "object",
      properties: {
        kind: { type: "string", enum: ["explore", "general"], description: "explore = read-only research; general = can change things" },
        description: { type: "string", description: "A short label, 3-6 words" },
        prompt: { type: "string", description: "The complete task for the helper" },
      },
      required: ["kind", "description", "prompt"],
    },
    async run(args, ctx) {
      const run: SubagentRun = {
        kind: args.kind === "general" ? "general" : "explore",
        description: String(args.description ?? "").trim() || "task",
        prompt: String(args.prompt ?? "").trim(),
      };
      if (!run.prompt) return fail("prompt is empty. Describe the whole task for the helper.");
      if (run.kind === "general" && ctx.mode === "plan") {
        return fail('Nothing can be changed before the plan is approved, so only kind "explore" helpers can run now.');
      }
      const started = Date.now();
      let calls = 0;
      let report = "";
      let roundText = "";
      let end: Extract<AgentEvent, { type: "turn_end" }> | undefined;
      await hooks.beforeRun?.();
      try {
        const agent = await hooks.createAgent(run.kind, ctx);
        for await (const ev of agent.run(`${SUBAGENT_PROMPT}\n\nTask: ${run.prompt}`, ctx.signal)) {
          hooks.onEvent?.(run, ev);
          if (ev.type === "text") roundText += ev.text;
          else if (ev.type === "round_end") {
            if (roundText.trim()) report = roundText.trim();
            roundText = "";
          } else if (ev.type === "tool_end") calls++;
          else if (ev.type === "turn_end") end = ev;
        }
      } catch (err) {
        return fail(`The helper could not run: ${(err as Error).message}`);
      } finally {
        await hooks.afterRun?.().catch(() => undefined);
      }
      const secs = Math.round((Date.now() - started) / 1000);
      const stats = `[helper "${run.description}" (${run.kind}): ${calls} tool calls, ${secs}s]`;
      if (end?.reason === "aborted") return fail(`${stats}\nStopped before it finished.${report ? `\nLast report:\n${report}` : ""}`);
      if (end?.reason === "error") return fail(`${stats}\nThe helper failed: ${end.error}${report ? `\nLast report:\n${report}` : ""}`);
      return ok(`${stats}\n${report || "(The helper finished without a report.)"}`);
    },
  };
}

/** Keep a subagent's scratch work out of the way of the main session's. */
export async function subScratch(base: string | undefined, label: string): Promise<string | undefined> {
  if (!base) return undefined;
  const dir = `${base}/helper-${label.replace(/[^a-z0-9]+/gi, "-").slice(0, 30)}-${Date.now().toString(36)}`;
  await fs.mkdir(dir, { recursive: true });
  return dir;
}
