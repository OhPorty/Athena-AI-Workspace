// What a running turn tells its viewers as it goes: how far the engine has read the prompt, how fast it writes, what
// each step's prompt holds, and what the conversation's steps took.
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { THRESHOLDS } from "../src/adapt/profile.ts";
import { Agent, type AgentEvent } from "../src/loop/agent.ts";
import { MemoryStore } from "../src/memory/store.ts";
import { OpenAICompatProvider } from "../src/providers/openai.ts";
import type { Provider, StreamEvent } from "../src/providers/types.ts";

const sse = (...chunks: unknown[]) => new Response(chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n");
afterEach(() => vi.unstubAllGlobals());

async function drain(p: Provider) {
  const out: StreamEvent[] = [];
  for await (const ev of p.chat({ model: "m", messages: [{ role: "user", content: "hi" }] })) out.push(ev);
  return out;
}

describe("the engine's progress", () => {
  it("asks for it, and passes on how far the prompt is read and how much is written, a few times a second at most", async () => {
    const bodies: any[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
      bodies.push(JSON.parse(String(init.body)));
      return sse(
        { choices: [], prompt_progress: { total: 1000, cache: 400, processed: 400, time_ms: 0 } },
        { choices: [], prompt_progress: { total: 1000, cache: 400, processed: 700, time_ms: 100 } },
        { choices: [], prompt_progress: { total: 1000, cache: 400, processed: 1000, time_ms: 200 } },
        { choices: [{ delta: { content: "o" } }], timings: { predicted_n: 1, predicted_ms: 20, prompt_ms: 200, cache_n: 400 } },
        { choices: [{ delta: { content: "k" }, finish_reason: "stop" }], timings: { predicted_n: 2, predicted_ms: 40, prompt_ms: 200, cache_n: 400 } },
      );
    }));
    const events = await drain(new OpenAICompatProvider({ id: "l", baseUrl: "http://x/v1" }));
    expect(bodies[0]).toMatchObject({ return_progress: true, timings_per_token: true });
    const engine = events.filter((e) => e.type === "engine");
    // The first reading goes at once, the middle one is held back (too soon), the finished one always goes.
    expect(engine.map((e) => (e as any).reading?.processed).filter(Boolean)).toEqual([400, 1000]);
    expect(engine.find((e) => (e as any).reading?.processed === 1000)).toMatchObject({ reading: { total: 1000, cached: 400, ms: 200 } });
    expect(engine.filter((e) => (e as any).written)).toEqual([{ type: "engine", written: { tokens: 1, ms: 20 } }]);
    expect(events.at(-1)).toMatchObject({ type: "done", usage: { promptMs: 200, outputMs: 40, cachedTokens: 400 } });
  });

  it("a server that refuses the fields gets the request again without them, and never again", async () => {
    const bodies: any[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
      const b = JSON.parse(String(init.body));
      bodies.push(b);
      if ("return_progress" in b) return new Response(JSON.stringify({ error: { message: "Unrecognized request argument supplied: return_progress" } }), { status: 400 });
      return sse({ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] });
    }));
    const p = new OpenAICompatProvider({ id: "h", baseUrl: "http://x/v1" });
    expect((await drain(p)).filter((e) => e.type === "text")).toHaveLength(1);
    await drain(p);
    expect(bodies.map((b) => "return_progress" in b)).toEqual([true, false, false]);
  });
});

describe("the agent", () => {
  it("says what each step's prompt holds before it goes, and passes the engine's progress on without taking it for the first token", async () => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "athena-live-"));
    const provider: Provider = {
      id: "s",
      async *chat() {
        yield { type: "engine", reading: { processed: 10, total: 10, cached: 0, ms: 5 } };
        await new Promise((r) => setTimeout(r, 30));
        yield { type: "text", text: "Done." };
        yield { type: "done", stopReason: "end" };
      },
      listModels: async () => [],
    };
    const agent = new Agent({ provider, model: "m", tools: [], cwd, systemPrompt: "You are Athena.", ask: async () => true, mode: "full-auto", profile: { tier: "standard", textTools: false, thresholds: THRESHOLDS.standard, why: "" } });
    const events: AgentEvent[] = [];
    for await (const ev of agent.run("go")) events.push(ev);
    const types = events.map((e) => e.type);
    expect(types.indexOf("round_start")).toBeLessThan(types.indexOf("engine"));
    const start = events.find((e) => e.type === "round_start") as Extract<AgentEvent, { type: "round_start" }>;
    expect(start.systemTokens).toBeGreaterThan(0);
    expect(start.tokens).toBeGreaterThan(start.systemTokens);
    expect(events.find((e) => e.type === "engine")).toMatchObject({ reading: { processed: 10, total: 10 } });
  });
});

describe("the conversation's steps", () => {
  it("come back newest last, with totals and speeds over the steps the engine timed", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "athena-live-"));
    const store = new MemoryStore(path.join(dir, "a.db"));
    const s = store.createSession(dir, "l:m");
    const base = { model: "l:m", outcome: "end", toolCalls: 0, toolsOffered: 0, estTokens: 0, estToolTokens: 0 };
    store.addRound(s.id, { ...base, turn: 1, round: 1, usage: { inputTokens: 1000, cachedTokens: 0, outputTokens: 100, promptMs: 500, outputMs: 2000 }, firstMs: 600, totalMs: 2600 });
    store.addRound(s.id, { ...base, turn: 1, round: 2, usage: { inputTokens: 1200, cachedTokens: 1000, outputTokens: 50, promptMs: 100, outputMs: 1000 }, firstMs: 200, totalMs: 1100 });
    store.addRound(s.id, { ...base, turn: 2, round: 1, usage: { inputTokens: 1300, outputTokens: 10 }, totalMs: 900 }); // a hosted engine: no times
    const { recent, totals } = store.roundStats(s.id, 2);
    expect(recent.map((r) => [r.turn, r.round])).toEqual([[1, 2], [2, 1]]);
    expect(recent[1]).not.toHaveProperty("promptMs");
    expect(totals).toMatchObject({ rounds: 3, input: 3500, cached: 1000, output: 160, totalMs: 4600, outputPerSec: 50, readPerSec: 2000, firstMs: 400 });
  });
});
