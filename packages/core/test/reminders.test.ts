import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { samplingFor } from "../src/adapt/sampling.ts";
import { THRESHOLDS } from "../src/adapt/profile.ts";
import { Agent, type AgentEvent } from "../src/loop/agent.ts";
import { ConversationMemory, POLICIES } from "../src/memory/memory.ts";
import { MemoryStore } from "../src/memory/store.ts";
import { AnthropicProvider } from "../src/providers/anthropic.ts";
import { GeminiProvider } from "../src/providers/gemini.ts";
import { OllamaProvider } from "../src/providers/ollama.ts";
import { OpenAICompatProvider } from "../src/providers/openai.ts";
import type { ChatRequest, Message, Provider, StreamEvent } from "../src/providers/types.ts";
import { coreTools } from "../src/tools/index.ts";

afterEach(() => vi.unstubAllGlobals());

const think = (text: string): StreamEvent => ({ type: "thinking", text });
const done: StreamEvent = { type: "done", stopReason: "end" };
const write: StreamEvent[] = [{ type: "tool_call", call: { id: "w", name: "write", args: { path: "a.py", content: "x = 1\n" } } }, { type: "done", stopReason: "tool_calls" }];
const say = (text: string): StreamEvent[] => [{ type: "text", text }, done];

function scripted(rounds: StreamEvent[][], returnsThinking?: boolean): Provider & { requests: ChatRequest[] } {
  const requests: ChatRequest[] = [];
  return {
    id: "scripted",
    requests,
    ...(returnsThinking ? { returnsThinking } : {}),
    async *chat(req) {
      requests.push(structuredClone({ ...req, signal: undefined }));
      yield* rounds.shift() ?? say("ok");
    },
    listModels: async () => [],
  };
}

async function run(provider: Provider, opts: { textTools?: boolean; memory?: ConversationMemory; model?: string; thinking?: ChatRequest["thinking"] } = {}) {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "athena-remind-"));
  const agent = new Agent({
    provider, model: opts.model ?? "m", tools: coreTools, cwd, systemPrompt: "s", ask: async () => true, mode: "full-auto", memory: opts.memory, thinking: opts.thinking,
    profile: { tier: "standard", textTools: !!opts.textTools, thresholds: THRESHOLDS.standard, why: "" },
  });
  const events: AgentEvent[] = [];
  for await (const ev of agent.run("go")) events.push(ev);
  return { agent, events };
}
const users = (msgs: Message[]) => msgs.filter((m) => m.role === "user").map((m) => m.content);

describe("reminders in the middle of a turn", () => {
  it("come as the result of a call for a model that gets its thinking back, so its last request stays the person's", async () => {
    const p = scripted([[think("plan"), ...write], [think("finished"), ...say("Done.")]], true);
    const { agent, events } = await run(p);
    const sent = p.requests[2]!.messages;
    expect(users(sent)).toEqual(["go"]);
    expect(sent.slice(-2)).toMatchObject([
      { role: "assistant", content: "Done.", thinking: "finished", toolCalls: [{ name: "reminder" }] },
      { role: "tool", toolName: "reminder", content: expect.stringContaining("nothing has run successfully since") },
    ]);
    expect((sent.at(-1) as { toolCallId: string }).toolCallId).toBe((sent.at(-2) as { toolCalls: { id: string }[] }).toolCalls[0]!.id);
    // All thinking of the turn is still there, and everything sent before is sent again unchanged but for that call.
    expect(sent.filter((m) => m.role === "assistant" && m.thinking)).toHaveLength(2);
    expect(sent.slice(0, -2)).toEqual(p.requests[1]!.messages);
    expect(events.some((e) => e.type === "tool_start" && e.call.name === "reminder")).toBe(false); // nothing ran
    expect(agent.memory.recall({ query: "reminder" })).toContain("m"); // recorded like the rest
  });

  it("stay messages for everyone else: no thinking, text tool calls, and providers that don't send thinking back", async () => {
    for (const [provider, textTools] of [
      [scripted([write, say("Done.")], true), false], // didn't think
      [scripted([[think("p"), ...write], say("Done.")], false), false],
      [scripted([[think("p"), { type: "text", text: '<tool_call>\n{"name":"write","arguments":{"path":"a.py","content":"x = 1"}}\n</tool_call>' }, done], say("Done.")], true), true],
    ] as const) {
      const { agent } = await run(provider, { textTools });
      const last = users(agent.messages).at(-1)!;
      expect(last).toContain("nothing has run successfully since");
      expect(JSON.stringify(agent.messages)).not.toContain('"reminder"');
    }
    expect([new OllamaProvider().returnsThinking, new OpenAICompatProvider({ baseUrl: "http://x" }).returnsThinking]).toEqual([true, true]);
    for (const p of [new AnthropicProvider({ apiKey: "k" }), new GeminiProvider({ apiKey: "k" })] as Provider[]) expect(p.returnsThinking).toBeUndefined();
  });

  it("can be called by a model that has seen one, harmlessly", async () => {
    const p = scripted([[think("p"), { type: "tool_call", call: { id: "x", name: "reminder", args: {} } }, { type: "done", stopReason: "tool_calls" }], say("Done.")], true);
    const { events } = await run(p);
    const end = events.find((e) => e.type === "tool_end") as Extract<AgentEvent, { type: "tool_end" }>;
    expect(end.result).toEqual({ content: "There are no reminders. Go on with the task, or give your final answer." });
    expect(events.at(-1)).toMatchObject({ type: "turn_end", reason: "done" });
  });

  it("work after an empty reply, are saved, never cleared, and don't count as a tool that was used", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "athena-remind-db-"));
    const store = new MemoryStore(path.join(dir, "a.db"));
    const session = store.createSession(dir, "m");
    const memory = new ConversationMemory({ systemPrompt: "s", policy: POLICIES.standard, contextWindow: 32768, store, sessionId: session.id });
    const p = scripted([[think("hm"), done], [think("then"), { type: "tool_call", call: { id: "g", name: "glob", args: { pattern: "*" } } }, { type: "done", stopReason: "tool_calls" }], say("Answer.")], true);
    await run(p, { memory });
    const sent = p.requests[2]!.messages;
    expect(sent.find((m) => m.role === "tool" && m.toolName === "reminder")!.content).toContain("Your last reply was empty");
    for (let i = 0; i < 6; i++) {
      memory.add({ role: "assistant", content: "", toolCalls: [{ id: `r${i}`, name: "read", args: { path: "f" } }] });
      memory.add({ role: "tool", toolCallId: `r${i}`, toolName: "read", content: `${i}:${"x".repeat(3000 - String(i).length - 1)}` });
    }
    memory.setLimits(POLICIES.small, 4096);
    const tight = memory.context();
    expect(tight.find((m) => m.role === "tool" && m.toolName === "read")!.content).toContain("cleared");
    expect(tight.find((m) => m.role === "tool" && m.toolName === "reminder")!.content).toContain("Your last reply was empty");
    const loaded = store.load(session.id).messages.map((e) => e.message);
    expect(loaded.filter((m) => m.role === "assistant")[0]).toMatchObject({ toolCalls: [{ name: "reminder" }] });
    memory.beginTurn("next");
    const earlier = memory.context().filter((m) => m.role === "user").at(-2)!.content;
    expect(earlier).toContain("you used glob");
    expect(earlier).not.toContain("reminder");
  });
});

describe("sampling", () => {
  const qwen = { temperature: 0.6, topP: 0.95, topK: 20, minP: 0, presencePenalty: 0, repeatPenalty: 1 };

  it("uses what a model's makers publish, for that model only, with the person's own settings on top", () => {
    for (const m of ["qwen3.6:35b-a3b", "unsloth/Qwen3.6-35B-A3B-GGUF:Q4_K_M", "/models/Qwen3.6-35B-A3B-UD-Q4.gguf"]) expect(samplingFor(m, undefined), m).toEqual(qwen);
    for (const m of ["qwen3.5:4b", "qwen3.6:27b", "qwen3.5:35b-a3b", "inkling-2-mini", "gemini-4", "llama3.3:70b"]) expect(samplingFor(m, undefined), m).toBeUndefined();
    expect(samplingFor("qwen3.6:35b-a3b", "off")).toBeUndefined(); // published for thinking
    expect(samplingFor("qwen3.6:35b-a3b", "high", { temperature: 0.3 })).toEqual({ ...qwen, temperature: 0.3 });
    expect(samplingFor("other", undefined, { topK: 40 })).toEqual({ topK: 40 });
    const qwen4 = { temperature: 1.0, topP: 0.95, topK: 20, minP: 0, presencePenalty: 0, repeatPenalty: 1 };
    for (const m of ["unsloth/Qwen4-35B-A3B-GGUF:Q4_K_M", "ukisai/Swift-Qwen4-35B-A3B-GSQ-RCO-GGUF:IQ3_XXS", "qwen4:35b-a3b"]) expect(samplingFor(m, undefined), m).toEqual(qwen4);
  });

  it("goes with the agent's requests, and a switched model gets its own", async () => {
    const p = scripted([say("a"), say("b")]);
    const { agent } = await run(p, { model: "qwen3.6:35b-a3b" });
    expect(p.requests[0]!.sampling).toEqual(qwen);
    agent.configure({ model: "llama", sampling: { topP: 0.5 } });
    for await (const _ of agent.run("again"));
    expect(p.requests[1]!.sampling).toEqual({ topP: 0.5 });
  });

  const bodyOf = async (p: Provider, extra: Partial<ChatRequest>) => {
    let body: any;
    vi.stubGlobal("fetch", vi.fn(async (_u: string, init: RequestInit) => {
      body = JSON.parse(String(init.body));
      return new Response(p instanceof OllamaProvider ? '{"done":true}\n' : "data: [DONE]\n\n");
    }));
    for await (const _ of p.chat({ model: "m", messages: [{ role: "user", content: "x" }], ...extra }));
    return body;
  };

  it("is sent in each engine's own words, only where they know them, and not at all when there's none", async () => {
    expect((await bodyOf(new OllamaProvider(), { sampling: qwen })).options).toEqual({ num_ctx: 32768, temperature: 0.6, top_p: 0.95, top_k: 20, min_p: 0, presence_penalty: 0, repeat_penalty: 1 });
    expect((await bodyOf(new OllamaProvider(), { sampling: qwen, temperature: 0.1 })).options.temperature).toBe(0.1);
    expect((await bodyOf(new OllamaProvider(), {})).options).toEqual({ num_ctx: 32768 });
    // Local engines take top_k, min_p and repeat_penalty; left out, llama.cpp would use its own min_p of 0.05.
    const b = await bodyOf(new OpenAICompatProvider({ baseUrl: "http://x/v1" }), { sampling: qwen });
    expect(b).toMatchObject({ temperature: 0.6, top_p: 0.95, presence_penalty: 0, top_k: 20, min_p: 0, repeat_penalty: 1 });
    expect(await bodyOf(new OpenAICompatProvider({ baseUrl: "http://x/v1" }), {})).not.toHaveProperty("top_p");
  });

  it("goes again without top_k, min_p and repeat_penalty when a server refuses them, and without them from then on", async () => {
    const bodies: any[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_u: string, init: RequestInit) => {
      bodies.push(JSON.parse(String(init.body)));
      if (bodies.length === 1) return new Response(JSON.stringify({ error: { message: "Unrecognized request argument supplied: top_k" } }), { status: 400 });
      return new Response("data: [DONE]\n\n");
    }));
    const p = new OpenAICompatProvider({ baseUrl: "http://x/v1" });
    for (let i = 0; i < 2; i++) for await (const _ of p.chat({ model: "m", messages: [{ role: "user", content: "x" }], sampling: qwen }));
    expect(bodies).toHaveLength(3);
    expect(bodies[0]).toHaveProperty("top_k", 20);
    for (const b of bodies.slice(1)) {
      expect(b).toMatchObject({ temperature: 0.6, top_p: 0.95 });
      for (const k of ["top_k", "min_p", "repeat_penalty"]) expect(b).not.toHaveProperty(k);
    }
  });
});
