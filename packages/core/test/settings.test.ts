import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AnthropicProvider } from "../src/providers/anthropic.ts";
import { GeminiProvider } from "../src/providers/gemini.ts";
import { OllamaProvider } from "../src/providers/ollama.ts";
import { OpenAICompatProvider } from "../src/providers/openai.ts";
import type { ChatRequest, Provider, ThinkingLevel } from "../src/providers/types.ts";
import { createAgent } from "../src/session.ts";

afterEach(() => vi.unstubAllGlobals());

/** Run one chat and return the request bodies sent. */
async function bodies(p: Provider, thinking: ThinkingLevel | undefined, respond: (url: string, body: any, n: number) => Response) {
  const sent: any[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      if (body) sent.push(body);
      return respond(url, body, sent.length);
    }),
  );
  const req: ChatRequest = { model: "m", messages: [{ role: "user", content: "hi" }], thinking };
  for await (const _ of p.chat(req));
  return sent;
}
const ollamaDone = () => new Response(JSON.stringify({ done: true }));
const sse = (o: unknown) => new Response(`data: ${JSON.stringify(o)}\n\n`);

describe("thinking levels per provider", () => {
  it("Ollama: sends the level to thinking models, falls back to on/off, and never to models that don't think", async () => {
    const show = (caps: string[]) => (url: string) => (url.endsWith("/api/show") ? Response.json({ capabilities: caps, model_info: {} }) : ollamaDone());
    expect((await bodies(new OllamaProvider(), "low", show(["thinking"]))).at(-1).think).toBe("low");
    expect((await bodies(new OllamaProvider(), "off", show(["thinking"]))).at(-1).think).toBe(false);
    expect((await bodies(new OllamaProvider(), "high", show(["completion"]))).at(-1).think).toBeUndefined();

    const p = new OllamaProvider();
    const sent = await bodies(p, "medium", (url, body) => {
      if (url.endsWith("/api/show")) return Response.json({ capabilities: ["thinking"], model_info: {} });
      if (typeof body?.think === "string") return new Response('{"error":"invalid think value"}', { status: 400 });
      return ollamaDone();
    });
    expect(sent.filter((b) => b.messages).map((b) => b.think)).toEqual(["medium", true]);
  });

  it("OpenAI-compatible: reasoning_effort + enable_thinking, retried without them if refused", async () => {
    const ok = () => new Response("data: [DONE]\n\n");
    const [b] = await bodies(new OpenAICompatProvider({ baseUrl: "http://x/v1" }), "high", ok);
    expect(b).toMatchObject({ reasoning_effort: "high", chat_template_kwargs: { enable_thinking: true } });
    const sent = await bodies(new OpenAICompatProvider({ baseUrl: "http://x/v1" }), "low", (_u, _b, n) =>
      n === 1 ? new Response("Unrecognized request argument: reasoning_effort", { status: 400 }) : ok(),
    );
    expect(sent[1].reasoning_effort).toBeUndefined();
  });

  it("Anthropic: a thinking budget with room to answer, and no temperature alongside it", async () => {
    const [b] = await bodies(new AnthropicProvider({ apiKey: "k" }), "medium", () => sse({ type: "message_delta", delta: { stop_reason: "end_turn" } }));
    expect(b.thinking).toEqual({ type: "enabled", budget_tokens: 8192 });
    expect(b.max_tokens).toBeGreaterThan(8192);
    const [off] = await bodies(new AnthropicProvider({ apiKey: "k" }), "off", () => sse({ type: "message_delta", delta: {} }));
    expect(off.thinking).toBeUndefined();
  });

  it("Gemini: a thinking budget", async () => {
    const [b] = await bodies(new GeminiProvider({ apiKey: "k" }), "off", () => sse({ candidates: [] }));
    expect(b.generationConfig.thinkingConfig).toEqual({ thinkingBudget: 0, includeThoughts: false });
  });
});

describe("conversation settings", () => {
  const fake = (seen: ChatRequest[]): Provider => ({
    id: "fake",
    async *chat(req) {
      seen.push(req);
      yield { type: "text", text: "ok" };
      yield { type: "done", stopReason: "end" };
    },
    async listModels() {
      return [];
    },
    async describe(model) {
      return { id: model, contextWindow: 131072, supportsThinking: true, thinkingLevels: ["low", "high"] };
    },
  });

  it("change thinking and context on the fly, are sent with the next turn, and survive reopening", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "athena-settings-"));
    const seen: ChatRequest[] = [];
    const base = { cwd: dir, ask: async () => true, snapshots: false, dbPath: path.join(dir, "a.db"), config: { providers: { ollama: { type: "ollama" as const } } } };
    const s = await createAgent({ ...base, model: "ollama:mid-12b", provider: fake(seen) });
    expect(s.settings()).toMatchObject({ model: "ollama:mid-12b", contextWindow: 32768, maxContextWindow: 131072, supportsThinking: true, thinkingLevels: ["low", "high"], tier: "standard" });

    expect(await s.configure({ thinking: "low", contextWindow: 65536 })).toMatchObject({ thinking: "low", contextWindow: 65536 });
    for await (const _ of s.agent.run("hi"));
    expect(seen.at(-1)).toMatchObject({ thinking: "low", contextWindow: 65536 });

    await expect(s.configure({ contextWindow: 100 })).rejects.toThrow("at least 2048");

    const again = await createAgent({ ...base, model: "ollama:mid-12b", provider: fake(seen), resume: s.session.id });
    expect(again.settings()).toMatchObject({ thinking: "low", contextWindow: 65536 });
    await again.configure({ thinking: null });
    const third = await createAgent({ ...base, model: "ollama:mid-12b", provider: fake(seen), resume: s.session.id });
    expect(third.settings().thinking).toBeUndefined();
  });

  it("offer only the thinking levels the model's engine reported, remember them per model, and learn them once it runs", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "athena-levels-"));
    let reported: string[] | undefined;
    const engine = (): Provider => ({
      id: "engine",
      async *chat() {
        yield { type: "text", text: "ok" };
        yield { type: "done", stopReason: "end" };
      },
      async listModels() {
        return [];
      },
      async describe(model) {
        return { id: model, supportsThinking: true, ...(reported ? { thinkingLevels: reported } : { thinkingLevels: ["none"], thinkingLevelsPartial: true }) };
      },
    });
    const base = { cwd: dir, ask: async () => true, snapshots: false, dbPath: path.join(dir, "a.db"), config: { providers: { ollama: { type: "ollama" as const } } } };
    // Not loaded yet: only what the engine takes for every model is known ("none", thinking off).
    const s = await createAgent({ ...base, model: "ollama:q4", provider: engine() });
    expect(s.settings().thinkingLevels).toEqual(["none"]);
    expect(await s.configure({ thinking: "none" })).toMatchObject({ thinking: "none" });
    await expect(s.configure({ thinking: "high" })).rejects.toThrow("takes these thinking levels: none");
    await s.configure({ thinking: null });
    // Loaded by a turn: now it says, and the levels are offered (and kept for when it isn't loaded). Asked once.
    reported = ["low", "high", "xhigh"];
    expect(await s.refreshModel()).toBe(true);
    expect(await s.refreshModel()).toBe(false);
    expect(s.settings().thinkingLevels).toEqual(["low", "high", "xhigh"]);
    expect(await s.configure({ thinking: "xhigh" })).toMatchObject({ thinking: "xhigh" });
    await expect(s.configure({ thinking: "medium" })).rejects.toThrow("takes these thinking levels: low, high, xhigh, or its own default");
    expect(s.settings().thinking).toBe("xhigh"); // a refused change changes nothing
    // Unloaded again: the full list it reported is kept, not replaced by the partial one.
    reported = undefined;
    const later = await createAgent({ ...base, model: "ollama:q4", provider: engine() });
    expect(later.settings().thinkingLevels).toEqual(["low", "high", "xhigh"]);
    // Another model that takes no such level: the level goes back to that model's own default.
    const other = await later.configure({ model: "ollama:other" });
    expect(other.thinking).toBeUndefined();
  });

  it("switching model changes the help level and keeps the conversation", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "athena-switch-"));
    vi.stubGlobal("fetch", vi.fn(async () => new Response("offline", { status: 503 })));
    const s = await createAgent({
      model: "ollama:big-70b", provider: fake([]), cwd: dir, ask: async () => true, snapshots: false, dbPath: path.join(dir, "a.db"),
      config: { providers: { ollama: { type: "ollama" } } },
    });
    expect(s.profile.tier).toBe("large");
    for await (const _ of s.agent.run("remember the word teal"));
    const after = await s.configure({ model: "ollama:tiny-2b" });
    expect(after).toMatchObject({ model: "ollama:tiny-2b", tier: "small" });
    expect(s.agent.profile.tier).toBe("small");
    expect(s.agent.messages.some((m) => m.content === "remember the word teal")).toBe(true);
    expect(s.session.model).toBe("ollama:tiny-2b");
  });
});
