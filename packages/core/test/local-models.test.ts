import { promises as fs } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Agent, type AgentEvent } from "../src/loop/agent.ts";
import { ConversationMemory, POLICIES } from "../src/memory/memory.ts";
import { MemoryStore } from "../src/memory/store.ts";
import { OllamaProvider } from "../src/providers/ollama.ts";
import { OpenAICompatProvider } from "../src/providers/openai.ts";
import type { ChatRequest, JSONSchema, Message, Provider, StreamEvent } from "../src/providers/types.ts";
import { resolveSchema } from "../src/tools/schema.ts";
import { coreTools } from "../src/tools/index.ts";
import { validateArgs } from "../src/tools/validate.ts";
import { createAgent } from "../src/session.ts";

afterEach(() => vi.unstubAllGlobals());

const check = (schema: unknown, args: Record<string, unknown>) => validateArgs(resolveSchema(schema as JSONSchema), args);

describe("tool schemas with references", () => {
  // As an MCP server in Rust (schemars) writes them.
  const trim = {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    type: "object",
    additionalProperties: false,
    properties: {
      clip: { $ref: "#/$defs/ClipId", description: "A video clip." },
      edge: { $ref: "#/$defs/Edge" },
      to: { $ref: "#/$defs/TimePoint" },
      at: { type: ["integer", "null"], default: null },
    },
    required: ["clip", "edge", "to"],
    $defs: {
      ClipId: { type: "integer", format: "uint64", description: "Identifies a clip." },
      Edge: { oneOf: [{ type: "string", const: "start", description: "Its head" }, { type: "string", const: "end" }] },
      TimePoint: { oneOf: [{ type: "object", properties: { frame: { type: "integer" } }, required: ["frame"] }, { type: "object", properties: { clip: { $ref: "#/$defs/ClipId" } }, required: ["clip"] }] },
    },
  };

  it("are written out in full, keeping the description next to the reference", () => {
    const s = resolveSchema(trim as unknown as JSONSchema);
    expect(JSON.stringify(s)).not.toMatch(/\$ref|\$defs|\$schema/);
    expect(s.properties!.clip).toEqual({ type: "integer", format: "uint64", description: "A video clip." });
    expect(s.properties!.edge).toMatchObject({ type: "string", enum: ["start", "end"], description: '"start": Its head' });
  });

  it("let arguments be checked and corrected, at any depth", () => {
    expect(check(trim, { clip: "110", edge: "end", to: '{"frame": "24390"}', at: "5" })).toEqual({ args: { clip: 110, edge: "end", to: { frame: 24390 }, at: 5 } });
    expect(check(trim, { clip: 1, edge: "end", to: { clip: "7" } }).args.to).toEqual({ clip: 7 });
    expect(check(trim, { clip: "abc", edge: "end", to: { frame: 1 } }).error).toContain("clip: should be a integer");
    expect(check(trim, { clip: 1, edge: "middle", to: { frame: 1 } }).error).toContain('should be one of "start", "end"');
  });

  it("that contain themselves, or point nowhere, are no problem", () => {
    const tree = resolveSchema({ type: "object", properties: { root: { $ref: "#/$defs/Node" } }, $defs: { Node: { type: "object", properties: { kids: { type: "array", items: { $ref: "#/$defs/Node" } } } } } });
    expect(tree.properties!.root!.properties!.kids!.items).toEqual({ type: "object" });
    expect(resolveSchema({ type: "object", properties: { x: { $ref: "https://elsewhere/x" } } }).properties!.x).toEqual({});
    // Every level refers to the next one ten times: written out in full that's ten billion nodes.
    const $defs: Record<string, JSONSchema> = { L10: { type: "string" } };
    for (let i = 0; i < 10; i++) $defs[`L${i}`] = { type: "object", properties: Object.fromEntries([...Array(10).keys()].map((k) => [`p${k}`, { $ref: `#/$defs/L${i + 1}` }])) };
    expect(JSON.stringify(resolveSchema({ type: "object", properties: { x: { $ref: "#/$defs/L0" } }, $defs })).length).toBeLessThan(300_000);
  });

  it("keeps arguments of tools that take any, and a value that already fits one of several types", () => {
    expect(check({ type: "object" }, { anything: 1 }).args).toEqual({ anything: 1 });
    expect(check({ type: "object", properties: { v: { type: ["string", "integer"] } } }, { v: 5 }).args).toEqual({ v: 5 });
    expect(check({ type: "object", properties: { v: { anyOf: [{ type: "integer" }, { type: "null" }] } } }, { v: "5" }).args).toEqual({ v: 5 });
    expect(check({ type: "object", properties: { a: { type: "string" } } }, { a: "x", extra: 1 }).args).toEqual({ a: "x" });
  });
});

const turnWithThinking: Message[] = [
  { role: "user", content: "go" },
  { role: "assistant", content: "", thinking: "I should read it.", toolCalls: [{ id: "t", name: "read", args: { path: "a" } }] },
  { role: "tool", toolCallId: "t", toolName: "read", content: "data" },
];
async function drain(p: Provider, extra: Partial<ChatRequest> = {}) {
  const out: StreamEvent[] = [];
  for await (const ev of p.chat({ model: "m", messages: turnWithThinking, ...extra })) out.push(ev);
  return out;
}
const sse = (...chunks: unknown[]) => new Response(chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n");

describe("thinking goes back to the model during its turn", () => {
  it("Ollama: in the thinking field, and not when thinking is off", async () => {
    const bodies: any[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
      if (url.endsWith("/api/show")) return Response.json({ capabilities: ["thinking"], model_info: {} });
      bodies.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify({ message: { content: "ok" }, done: true, prompt_eval_count: 9, eval_count: 2, load_duration: 5e6, prompt_eval_duration: 7e6, eval_duration: 8e6 }) + "\n");
    }));
    const p = new OllamaProvider();
    expect((await drain(p)).at(-1)).toMatchObject({ usage: { inputTokens: 9, outputTokens: 2, loadMs: 5, promptMs: 7, outputMs: 8 } });
    expect(bodies[0].messages[1].thinking).toBe("I should read it.");
    await drain(p, { thinking: "off" });
    expect(bodies[1].messages[1]).not.toHaveProperty("thinking");
  });

  it("OpenAI-compatible: as reasoning_content from the start, then in the field the server uses, and never again once refused", async () => {
    const bodies: any[] = [];
    let refuse = false;
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
      const b = JSON.parse(String(init.body));
      bodies.push(b);
      if (refuse && b.messages.some((m: any) => m.reasoning_content)) return new Response("unknown field reasoning_content", { status: 400 });
      return sse({ choices: [{ delta: { reasoning_content: "hm" } }] }, { choices: [{ delta: { content: "ok" }, finish_reason: "stop" }], timings: { cache_n: 40, prompt_ms: 3, predicted_ms: 4 } }, { choices: [], usage: { prompt_tokens: 50, completion_tokens: 6 } });
    }));
    const p = new OpenAICompatProvider({ baseUrl: "http://x/v1" });
    expect((await drain(p)).at(-1)).toMatchObject({ usage: { inputTokens: 50, outputTokens: 6, cachedTokens: 40, promptMs: 3, outputMs: 4 } });
    expect(bodies[0].messages[1].reasoning_content).toBe("I should read it."); // before the server has shown its field
    await drain(p);
    expect(bodies[1].messages[1].reasoning_content).toBe("I should read it.");
    refuse = true;
    expect((await drain(p)).some((e) => e.type === "text")).toBe(true);
    await drain(p);
    expect(bodies).toHaveLength(5); // refused + retried, then straight without
    expect(bodies[4].messages[1]).not.toHaveProperty("reasoning_content");
  });

  it("for the current turn and the answer of the last finished one, and not for calls whose results were cleared", () => {
    const mem = new ConversationMemory({ systemPrompt: "s", policy: POLICIES.small, contextWindow: 8192 });
    const round = (i: number, size = 10) => {
      mem.add({ role: "assistant", content: "", thinking: `thought ${i}`, toolCalls: [{ id: `c${i}`, name: "read", args: {} }] });
      mem.add({ role: "tool", toolCallId: `c${i}`, toolName: "read", content: "x".repeat(size) });
    };
    const thoughts = () => mem.context().flatMap((m) => (m.role === "assistant" && m.thinking ? [m.thinking] : []));
    mem.beginTurn("one");
    round(1);
    round(2);
    expect(thoughts()).toEqual(["thought 1", "thought 2"]);
    for (let i = 3; i <= 8; i++) round(i, 3400);
    expect(thoughts()).toContain("thought 8");
    expect(thoughts()).not.toContain("thought 3"); // its result was cleared
    mem.add({ role: "assistant", content: "done", thinking: "bye" });
    mem.beginTurn("two");
    expect(thoughts()).toEqual(["bye"]); // the thinking behind the last answer
    mem.add({ role: "assistant", content: "two done", thinking: "second" });
    mem.beginTurn("three");
    expect(thoughts()).toEqual(["second"]); // only the last finished turn's
    const tight = new ConversationMemory({ systemPrompt: "s", policy: POLICIES.small, contextWindow: 8192 });
    tight.beginTurn("one");
    tight.add({ role: "assistant", content: "done", thinking: "t".repeat(40_000) });
    tight.beginTurn("two");
    expect(tight.context().some((m) => m.role === "assistant" && m.thinking)).toBe(false); // too big for the window: it goes first
  });
});

describe("the context budget", () => {
  const fill = (mem: ConversationMemory, n: number) => {
    mem.beginTurn("go");
    for (let i = 0; i < n; i++) {
      mem.add({ role: "assistant", content: "", thinking: "t".repeat(2000), toolCalls: [{ id: `c${i}`, name: "read", args: {} }] });
      mem.add({ role: "tool", toolCallId: `c${i}`, toolName: "read", content: "r".repeat(4000) });
    }
  };
  it("counts the tools' descriptions and the thinking, and makes everything fit", () => {
    const make = () => new ConversationMemory({ systemPrompt: "s", policy: POLICIES.standard, contextWindow: 16384 });
    const roomy = make();
    fill(roomy, 5);
    roomy.context(0);
    expect(roomy.lastSize.fits).toBe(true);
    const tight = make();
    fill(tight, 5);
    const out = tight.context(11_000);
    expect(tight.lastSize.tokens + 11_000).toBeLessThanOrEqual(16384 - 2048);
    expect(out.filter((m) => m.role === "tool")).toHaveLength(5); // every call still has its result
  });

  it("leaves a prompt that fits exactly as it is", () => {
    const mem = new ConversationMemory({ systemPrompt: "s", policy: POLICIES.standard, contextWindow: 65536 });
    fill(mem, 4);
    expect(mem.context(6000)).toEqual(mem.context(0));
    expect(mem.context(0).filter((m) => m.role === "tool").every((m) => m.content.length === 4000)).toBe(true);
  });

  it("says so when it can't all fit", async () => {
    const big = { ...coreTools[0]!, name: "big", description: "d".repeat(40_000) };
    const provider = scripted([[{ type: "text", text: "ok" }, { type: "done", stopReason: "end" }]]);
    const agent = new Agent({ provider, model: "m", tools: [big], cwd: os.tmpdir(), systemPrompt: "s", contextWindow: 4096, ask: async () => true });
    const ev = await collect(agent.run("hi"));
    expect(ev.filter((e) => e.type === "notice").map((e) => (e as { text: string }).text)).toEqual([expect.stringContaining("may not fit")]);
    expect(ev.at(-1)).toMatchObject({ type: "turn_end", reason: "done" });
  });
});

describe("facts about models on OpenAI-compatible servers", () => {
  const serve = (routes: Record<string, unknown>) => {
    const asked: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      asked.push(url);
      return url in routes ? Response.json(routes[url]) : new Response("no", { status: 404 });
    }));
    return asked;
  };

  it("llama.cpp and Strata: the window they run with, size, vision and tools", async () => {
    serve({
      "http://x:1/v1/models": { data: [{ id: "/models/a.gguf", meta: { n_ctx_train: 1_000_000, n_params: 12e9 } }] },
      "http://x:1/props": { default_generation_settings: { n_ctx: 40960 }, modalities: { vision: true }, chat_template_caps: { supports_tool_calls: true } },
    });
    expect(await new OpenAICompatProvider({ baseUrl: "http://x:1/v1" }).describe("/models/a.gguf")).toEqual({ id: "/models/a.gguf", contextWindow: 40960, parameterCount: 12e9, supportsVision: true, supportsTools: true });
    // The address without /v1 works too; a window the model was trained for isn't the one it runs with.
    serve({ "http://x:1/models": { data: [{ id: "a", meta: { n_ctx_train: 1_000_000 } }] } });
    expect((await new OpenAICompatProvider({ baseUrl: "http://x:1" }).describe("a")).contextWindow).toBeUndefined();
  });

  it("hosted lists and vLLM are asked once; a silent server is just unknown", async () => {
    const asked = serve({ "http://x/v1/models": { data: [{ id: "a", max_model_len: 8192 }, { id: "b", context_length: 99, supported_parameters: ["tools"] }] } });
    const p = new OpenAICompatProvider({ baseUrl: "http://x/v1" });
    expect((await p.describe("a")).contextWindow).toBe(8192);
    expect(await p.describe("b")).toMatchObject({ contextWindow: 99, supportsTools: true });
    expect(asked).toEqual(["http://x/v1/models", "http://x/v1/models"]);
    serve({});
    expect(await p.describe("a")).toEqual({ id: "a" });
  });

  it("a conversation's window never goes past what the server runs with", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "athena-window-"));
    const provider: Provider = { ...scripted([]), describe: async (id) => ({ id, contextWindow: 16384 }) };
    const s = await createAgent({
      cwd: dir, ask: async () => true, snapshots: false, dbPath: path.join(dir, "a.db"), model: "L:m", provider,
      config: { providers: { L: { type: "openai-compat", baseUrl: "http://x" } } },
    });
    expect(s.contextWindow).toBe(16384);
    expect((await s.configure({ contextWindow: 65536 })).contextWindow).toBe(16384);
  });
});

function scripted(rounds: (StreamEvent[] | Error)[]): Provider {
  return {
    id: "scripted",
    async *chat() {
      const r = rounds.shift();
      if (!r || r instanceof Error) throw r ?? new Error("script ran out");
      yield* r;
    },
    listModels: async () => [],
  };
}
async function collect(gen: AsyncIterable<AgentEvent>) {
  const out: AgentEvent[] = [];
  for await (const ev of gen) out.push(ev);
  return out;
}

describe("turn records", () => {
  async function setup(provider: Provider) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "athena-turns-"));
    const file = path.join(dir, "a.db");
    const store = new MemoryStore(file);
    const session = store.createSession(dir, "x");
    const memory = new ConversationMemory({ systemPrompt: "s", policy: POLICIES.standard, contextWindow: 32768, store, sessionId: session.id });
    const agent = new Agent({ provider, model: "m", tools: coreTools, cwd: dir, systemPrompt: "s", ask: async () => true, memory });
    const rows = (sql: string) => new DatabaseSync(file, { readOnly: true }).prepare(sql).all() as Record<string, any>[];
    return { agent, store, session, rows };
  }

  it("keep the model, what each call cost, and why the turn ended", async () => {
    const { agent, rows, store, session } = await setup(scripted([
      [{ type: "tool_call", call: { id: "1", name: "glob", args: { pattern: "*" } } }, { type: "done", stopReason: "tool_calls", usage: { inputTokens: 100, outputTokens: 7, promptMs: 12.6 } }],
      [{ type: "text", text: "hi" }, { type: "done", stopReason: "end" }],
      new Error("compute error"),
    ]));
    await collect(agent.run("one"));
    await collect(agent.run("two"));
    expect(rows("SELECT turn, model, tier, reason, error FROM turns ORDER BY turn").map((r) => ({ ...r }))).toEqual([
      { turn: 1, model: "scripted:m", tier: "standard", reason: "done", error: null },
      { turn: 2, model: "scripted:m", tier: "standard", reason: "error", error: "compute error" },
    ]);
    const rounds = rows("SELECT * FROM rounds ORDER BY turn, round");
    expect(rounds.map((r) => [r.turn, r.round, r.outcome, r.tool_calls])).toEqual([[1, 1, "tool_calls", 1], [1, 2, "end", 0], [2, 1, "error", 0]]);
    expect(rounds[0]).toMatchObject({ input_tokens: 100, output_tokens: 7, prompt_ms: 13, tools_offered: coreTools.length });
    expect(rounds[0]!.est_tool_tokens).toBeGreaterThan(500);
    store.deleteSession(session.id);
    expect(rows("SELECT 1 FROM turns UNION ALL SELECT 1 FROM rounds")).toEqual([]);
  });

  it("tell a stop by the person, and a listener that went away, from an error", async () => {
    const stop = new AbortController();
    const hang: Provider = {
      ...scripted([]),
      async *chat(req) {
        yield { type: "text", text: "…" };
        await new Promise((_, rej) => {
          if (req.signal!.aborted) rej(new Error("gone"));
          req.signal!.addEventListener("abort", () => rej(new Error("gone")));
        });
      },
    };
    const a = await setup(hang);
    for await (const ev of a.agent.run("x", stop.signal)) if (ev.type === "text") stop.abort();
    expect(a.rows("SELECT reason FROM turns")[0]!.reason).toBe("aborted");
    expect(a.rows("SELECT outcome FROM rounds")[0]!.outcome).toBe("aborted");
    const b = await setup(scripted([[{ type: "text", text: "a" }, { type: "done", stopReason: "end" }]]));
    for await (const _ of b.agent.run("x")) break;
    expect(b.rows("SELECT reason FROM turns")[0]!.reason).toBe("interrupted");
  });
});
