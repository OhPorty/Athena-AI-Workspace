// What a conversation's turn is doing right now, followed from its events: which step, whether the engine is reading
// the prompt or writing, which tool runs, and how fast. For the live view in the details panel.

import type { AgentEvent } from "@athena/core";

export type Phase = "idle" | "between" | "waiting" | "reading" | "thinking" | "writing" | "tool";

export interface Run {
  phase: Phase;
  /** When the phase began (ms). */
  at: number;
  tool?: string;
  /** When the turn began. */
  turnAt?: number;
  /** Model steps this turn. */
  steps: number;
  /** When the current step was sent. */
  stepAt?: number;
  /** Athena's estimate of the step's prompt. */
  prompt?: { tokens: number; systemTokens: number; toolTokens: number };
  /** The engine's own word on reading the prompt and writing (llama.cpp). */
  reading?: { processed: number; total: number; cached: number; ms: number };
  written?: { tokens: number; ms: number };
  /** Characters streamed this step (for an estimate where the engine says nothing), and when the first came. */
  chars: number;
  firstAt?: number;
  /** The last finished step, as its engine reported it. */
  last?: { input?: number; cached?: number; output?: number; promptMs?: number; outputMs?: number; firstMs?: number };
}

export const idleRun = (): Run => ({ phase: "idle", at: Date.now(), steps: 0, chars: 0 });

export function startTurn(r: Run, now = Date.now()): Run {
  return { ...r, phase: "between", at: now, turnAt: now, steps: 0, tool: undefined };
}

export function track(r: Run, ev: AgentEvent, now = Date.now()): Run {
  const to = (phase: Phase, more: Partial<Run> = {}): Run => ({ ...r, ...more, phase, at: r.phase === phase ? r.at : now });
  switch (ev.type) {
    case "round_start":
      return {
        ...r, phase: "waiting", at: now, stepAt: now, steps: r.steps + 1, tool: undefined, reading: undefined, written: undefined, chars: 0, firstAt: undefined,
        prompt: { tokens: ev.tokens, systemTokens: ev.systemTokens, toolTokens: ev.toolTokens }, turnAt: r.turnAt ?? now,
      };
    case "engine":
      if (ev.reading) return r.firstAt ? { ...r, reading: ev.reading } : to("reading", { reading: ev.reading });
      return ev.written ? { ...r, written: ev.written } : r;
    case "thinking":
    case "text":
      return to(ev.type === "thinking" ? "thinking" : "writing", { chars: r.chars + ev.text.length, firstAt: r.firstAt ?? now });
    case "tool_start":
      return to("tool", { tool: ev.call.name, at: now });
    case "tool_end":
      return to("between");
    case "round_end": {
      const u = ev.usage;
      const firstMs = r.firstAt && r.stepAt ? r.firstAt - r.stepAt : undefined;
      return to("between", { last: { input: u?.inputTokens, cached: u?.cachedTokens, output: u?.outputTokens, promptMs: u?.promptMs, outputMs: u?.outputMs, firstMs } });
    }
    case "turn_end":
      return to("idle", { tool: undefined, reading: undefined });
    default:
      return r;
  }
}

/** Tokens a second written so far this step: the engine's count, else an estimate from the text (about 4 characters a token). */
export function writeRate(r: Run, now = Date.now()): { perSec: number; estimated: boolean } | undefined {
  if (r.written && r.written.ms > 500) return { perSec: (r.written.tokens / r.written.ms) * 1000, estimated: false };
  if (r.firstAt && now - r.firstAt > 1500 && r.chars > 0) return { perSec: r.chars / 4 / ((now - r.firstAt) / 1000), estimated: true };
  return undefined;
}

/** Uncached prompt tokens read a second so far this step. */
export function readRate(r: Run): number | undefined {
  const p = r.reading;
  if (!p || p.ms < 300 || p.processed <= p.cached) return undefined;
  return ((p.processed - p.cached) / p.ms) * 1000;
}
