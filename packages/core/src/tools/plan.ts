// Planning: a visible todo list, and proposing a plan for the person's approval.
//
// For small models, a step that changed code can only be marked done after
// something has run successfully since the last change (tests, the program,
// a build). They reliably believe their own unverified work; this makes
// "done" mean "seen working", structurally rather than by asking nicely.

import { fail, ok, type Tool, type ToolContext } from "./types.ts";

export type StepStatus = "pending" | "in_progress" | "done";

export interface PlanStep {
  text: string;
  status: StepStatus;
  /** Tick of the last file change made while this step was being worked on. */
  changedAt?: number;
  changedFiles?: string[];
}

export interface PlanDecision {
  approved: boolean;
  feedback?: string;
}

/** Documents to read rather than programs to run: changing one needs no run to count as done. */
export const DOCUMENT_FILE = /\.(md|markdown|txt|html?|csv|rst|adoc)$/i;

export class PlanState {
  steps: PlanStep[] = [];
  private tick = 0;
  private lastRun = -1;
  /** Files changed since the last successful run. */
  changedSinceRun: string[] = [];

  constructor(readonly requireProof: boolean) {}

  /** Call after every tool call. */
  record(kind: "change" | "run" | "other", file?: string) {
    this.tick++;
    if (kind === "run") {
      this.lastRun = this.tick;
      this.changedSinceRun = [];
    }
    if (kind === "change" && !(file && DOCUMENT_FILE.test(file))) {
      const name = file || "a file";
      if (!this.changedSinceRun.includes(name)) this.changedSinceRun.push(name);
      const step = this.steps.find((s) => s.status === "in_progress") ?? this.steps.find((s) => s.status === "pending");
      if (step) {
        step.changedAt = this.tick;
        if (file && !(step.changedFiles ??= []).includes(file)) step.changedFiles.push(file);
      }
    }
  }

  /** Whether a step can be marked done; the reason when it can't. */
  blockDone(step: PlanStep): string | undefined {
    if (!this.requireProof || step.changedAt === undefined || this.lastRun > step.changedAt) return undefined;
    const files = step.changedFiles?.length ? ` (${step.changedFiles.join(", ")})` : "";
    return `"${step.text}" changed files${files} and nothing has run successfully since. Run the tests or the program and check the output first, then mark it done.`;
  }

  render(): string {
    if (!this.steps.length) return "No steps.";
    const mark = { pending: "[ ]", in_progress: "[>]", done: "[x]" } as const;
    return this.steps.map((s, i) => `${i + 1}. ${mark[s.status]} ${s.text}`).join("\n");
  }

  unfinished(): PlanStep[] {
    return this.steps.filter((s) => s.status !== "done");
  }
}

function planOf(ctx: ToolContext): PlanState | undefined {
  return ctx.plan;
}

export const todoTool: Tool = {
  name: "todo",
  description:
    "Keep a visible checklist for work with several steps. Send the whole list each time with each step's status: pending, in_progress or done. Keep one step in_progress while you work on it, and mark it done as soon as it is finished.",
  readOnly: true,
  parameters: {
    type: "object",
    properties: {
      steps: {
        type: "array",
        description: 'The full list, e.g. [{"text": "Add priority to store.js", "status": "in_progress"}]',
        items: {
          type: "object",
          properties: { text: { type: "string" }, status: { type: "string", enum: ["pending", "in_progress", "done"] } },
          required: ["text", "status"],
        },
      },
    },
    required: ["steps"],
  },
  async run(args, ctx) {
    const plan = planOf(ctx);
    if (!plan) return fail("There is no plan in this session.");
    const incoming = args.steps;
    if (!Array.isArray(incoming) || !incoming.length) return fail("steps must be a non-empty list of {text, status}.");
    const next: PlanStep[] = [];
    const refused: string[] = [];
    for (const [i, raw] of incoming.entries()) {
      const item = (typeof raw === "string" ? { text: raw, status: "pending" } : raw) as { text?: unknown; status?: unknown };
      const text = String(item.text ?? "").trim();
      const status: StepStatus = ["pending", "in_progress", "done"].includes(String(item.status)) ? (item.status as StepStatus) : "pending";
      if (!text) return fail(`Step ${i + 1} has no text.`);
      const before = plan.steps.find((s) => s.text === text) ?? plan.steps[i];
      const step: PlanStep = { ...(before && before.text === text ? before : {}), text, status };
      if (status === "done" && before?.status !== "done") {
        const block = plan.blockDone(before && before.text === text ? before : step);
        if (block) {
          refused.push(block);
          step.status = "in_progress";
        }
      }
      next.push(step);
    }
    plan.steps = next;
    const list = plan.render();
    return refused.length ? fail(`Not marked done: ${refused.join(" ")}\n\n${list}`) : ok(list);
  },
};

/**
 * A plan a model wrote as a reply instead of calling propose_plan: three or more numbered steps, and not a list of
 * options to choose from. Returns it in propose_plan's shape, or undefined when the reply isn't a plan.
 */
export function planFromText(text: string): { summary: string; steps: string[] } | undefined {
  if (/\b(options?|alternatives?|choose|which (one|would|do)|prefer)\b/i.test(text)) return undefined;
  const clean = (s: string) => s.replace(/\*\*|__|`/g, "").trim();
  const lines = text.split("\n");
  const steps: string[] = [];
  let summary = "";
  for (const line of lines) {
    const step = line.match(/^\s?(\d+)[.)]\s+(.+)$/);
    if (step) {
      steps.push(clean(step[2]!).slice(0, 300));
      continue;
    }
    const named = line.match(/^\s*[*_]*\s*summary\s*[*_]*\s*:\s*[*_]*\s*(.+)$/i);
    if (named && !summary) summary = clean(named[1]!);
  }
  if (steps.length < 3) return undefined;
  summary ||= clean(lines.find((l) => l.trim() && !/^\s*(\d+[.)]|[-*#>|]|---)/.test(l)) ?? "");
  return { summary: (summary || "The plan above").slice(0, 200), steps };
}

export const proposePlanTool: Tool = {
  name: "propose_plan",
  description:
    "Propose a plan for the person to approve before you change anything. Give a one-line summary and the steps in order, each small enough to finish and check on its own. Wait for the answer: if approved, carry out the steps and tick them off with todo; if not, revise using their feedback.",
  readOnly: true,
  parameters: {
    type: "object",
    properties: {
      summary: { type: "string", description: "One line: what the plan achieves" },
      steps: { type: "array", items: { type: "string" }, description: "The steps, in order" },
    },
    required: ["summary", "steps"],
  },
  async run(args, ctx) {
    const plan = planOf(ctx);
    if (!plan) return fail("There is no plan in this session.");
    const steps = Array.isArray(args.steps) ? args.steps.map((s) => String(s).trim()).filter(Boolean) : [];
    if (!steps.length) return fail("Give at least one step.");
    const summary = String(args.summary ?? "").trim();
    const decision: PlanDecision = ctx.approvePlan ? await ctx.approvePlan({ summary, steps }) : { approved: true };
    if (!decision.approved) {
      return fail(`The person did not approve this plan.${decision.feedback ? ` They said: "${decision.feedback}"` : ""} Revise it and propose again, or ask them what they want.`);
    }
    plan.steps = steps.map((text, i) => ({ text, status: i === 0 ? "in_progress" : "pending" }));
    return ok(`Approved.${decision.feedback ? ` The person added: "${decision.feedback}"` : ""} You can now make changes. Work through the steps in order and mark each done with todo when finished.\n\n${plan.render()}`);
  },
};
