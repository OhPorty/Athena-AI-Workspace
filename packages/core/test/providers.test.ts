import { afterEach, describe, expect, it, vi } from "vitest";
import { AnthropicProvider } from "../src/providers/anthropic.ts";
import { GeminiProvider } from "../src/providers/gemini.ts";
import { OllamaProvider } from "../src/providers/ollama.ts";
import { OpenAICompatProvider } from "../src/providers/openai.ts";
import type { Message, Provider, StreamEvent } from "../src/providers/types.ts";

const bodies: unknown[] = [];

function mockFetch(text: string) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init: RequestInit) => {
      bodies.push(JSON.parse(String(init.body)));
      return new Response(text, { status: 200 });
    }),
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
  bodies.length = 0;
});

async function run(p: Provider, messages: Message[] = [{ role: "user", content: "hi" }]) {
  const out: StreamEvent[] = [];
  for await (const ev of p.chat({ model: "m", messages, tools: [{ name: "read", description: "d", parameters: { type: "object" } }] })) out.push(ev);
  return out;
}

const history: Message[] = [
  { role: "system", content: "sys" },
  { role: "user", content: "hi" },
  { role: "assistant", content: "", toolCalls: [{ id: "t1", name: "read", args: { path: "a" } }] },
  { role: "tool", toolCallId: "t1", toolName: "read", content: "data" },
];

describe("OpenAI-compatible", () => {
  it("assembles streamed tool-call fragments", async () => {
    const sse = [
      { choices: [{ delta: { content: "Hel" } }] },
      { choices: [{ delta: { content: "lo" } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, id: "x", function: { name: "read", arguments: '{"pa' } }] } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'th":"a"}' } }] }, finish_reason: "tool_calls" }] },
      { choices: [], usage: { prompt_tokens: 10, completion_tokens: 5 } },
    ]
      .map((d) => `data: ${JSON.stringify(d)}\n\n`)
      .join("") + "data: [DONE]\n\n";
    mockFetch(sse);
    const ev = await run(new OpenAICompatProvider({ baseUrl: "http://x/v1" }), history);
    expect(ev).toEqual([
      { type: "text", text: "Hel" },
      { type: "text", text: "lo" },
      { type: "tool_call", call: { id: "x", name: "read", args: { path: "a" }, parseError: undefined } },
      { type: "done", stopReason: "tool_calls", usage: { inputTokens: 10, outputTokens: 5 } },
    ]);
    const sent = bodies[0] as { messages: Record<string, unknown>[] };
    expect(sent.messages[2]).toMatchObject({ role: "assistant", tool_calls: [{ id: "t1", function: { arguments: '{"path":"a"}' } }] });
    expect(sent.messages[3]).toEqual({ role: "tool", tool_call_id: "t1", content: "data" });
  });

  it("keeps bad JSON arguments as a parse error", async () => {
    mockFetch(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, function: { name: "read", arguments: "{oops" } }] } }] })}\n\ndata: [DONE]\n\n`);
    const ev = await run(new OpenAICompatProvider({ baseUrl: "http://x/v1" }));
    expect(ev[0]).toMatchObject({ type: "tool_call", call: { name: "read", args: {}, parseError: expect.stringContaining("not valid JSON") } });
  });
});

describe("a server that takes the window at load (Apollo)", () => {
  it("is asked for the session's window before the model is used, again only when it changes", async () => {
    const calls: { url: string; body: unknown }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init: RequestInit) => {
        calls.push({ url, body: JSON.parse(String(init.body)) });
        if (url.endsWith("/window")) return new Response(JSON.stringify({ changed: true }), { status: 200 });
        return new Response(`data: ${JSON.stringify({ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`, { status: 200 });
      }),
    );
    const p = new OpenAICompatProvider({ baseUrl: "http://box:11435/v1", loadUrl: "http://box:11436/" });
    const say = async (contextWindow: number) => {
      for await (const _ of p.chat({ model: "q4", messages: [{ role: "user", content: "hi" }], contextWindow }));
    };
    await say(65536);
    await say(65536);
    await say(32768);
    expect(calls.map((c) => c.url)).toEqual([
      "http://box:11436/window",
      "http://box:11435/v1/chat/completions",
      "http://box:11435/v1/chat/completions",
      "http://box:11436/window",
      "http://box:11435/v1/chat/completions",
    ]);
    expect(calls[0]!.body).toEqual({ model: "q4", ctx: 65536 });
    expect(calls[3]!.body).toEqual({ model: "q4", ctx: 32768 });
  });

  it("sends the API key to the window port too", async () => {
    const auth: (string | null)[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init: RequestInit) => {
        auth.push(new Headers(init.headers).get("authorization"));
        if (url.endsWith("/window")) return new Response(JSON.stringify({ changed: true }), { status: 200 });
        return new Response(`data: ${JSON.stringify({ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`, { status: 200 });
      }),
    );
    const p = new OpenAICompatProvider({ baseUrl: "http://box:11435/v1", loadUrl: "http://box:11436", apiKey: "k1" });
    for await (const _ of p.chat({ model: "q4", messages: [{ role: "user", content: "hi" }], contextWindow: 65536 }));
    expect(auth).toEqual(["Bearer k1", "Bearer k1"]);
  });

  it("says why when the window can't be set", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: { message: "there's no model q4" } }), { status: 400 })));
    const p = new OpenAICompatProvider({ baseUrl: "http://box:11435/v1", loadUrl: "http://box:11436" });
    await expect((async () => {
      for await (const _ of p.chat({ model: "q4", messages: [{ role: "user", content: "hi" }], contextWindow: 65536 }));
    })()).rejects.toThrow("there's no model q4");
  });
});

describe("the thinking levels a model takes", () => {
  it("are the ones Apollo reports from each model's chat template, loaded or not, in the model list too", async () => {
    const urls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      urls.push(url);
      if (url === "http://box:11436/models")
        return new Response(JSON.stringify({ models: [{ id: "qwen4", thinking: { values: ["xhigh", "high", "low", "off"], default: "high" } }, { id: "spark", thinking: { values: ["high", "low"], default: "high" } }, { id: "plain" }] }));
      if (url.endsWith("/v1/models")) return new Response(JSON.stringify({ data: ["qwen4", "spark", "plain"].map((id) => ({ id, owned_by: "llamacpp", status: { value: "unloaded" } })) }));
      return new Response(JSON.stringify({ error: { message: "model is not loaded" } }), { status: 400 });
    }));
    const p = new OpenAICompatProvider({ baseUrl: "http://box:11435/v1", loadUrl: "http://box:11436" });
    // The template's own way to turn thinking off ("off"); llama.cpp's "none" only where it has none.
    expect((await p.describe("qwen4")).thinkingLevels).toEqual(["xhigh", "high", "low", "off"]);
    expect((await p.describe("spark")).thinkingLevels).toEqual(["none", "high", "low"]);
    expect(await p.describe("plain")).toMatchObject({ thinkingLevels: ["none"], thinkingLevelsPartial: true });
    expect((await p.listModels()).map((m) => [m.id, m.thinkingLevels])).toEqual([["qwen4", ["xhigh", "high", "low", "off"]], ["spark", ["none", "high", "low"]], ["plain", ["none"]]]);
    // Read once a minute, not on every question; never by loading a model.
    expect(urls.filter((u) => u === "http://box:11436/models")).toHaveLength(1);
    expect(urls.some((u) => u.includes("autoload=true"))).toBe(false);
  });

  it("with llama.cpp include \"none\", sent so that thinking is off", async () => {
    const bodies: any[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/v1/models")) return new Response(JSON.stringify({ data: [{ id: "spark", status: { value: "loaded" } }] }));
      if (url.includes("/props?model=")) return new Response(JSON.stringify({ chat_template_caps: { reasoning_effort_levels: [] } }));
      if (url.endsWith("/chat/completions")) {
        bodies.push(JSON.parse(String(init!.body)));
        return new Response("data: [DONE]\n\n");
      }
      return new Response("{}", { status: 404 });
    }));
    const p = new OpenAICompatProvider({ baseUrl: "http://box:11435/v1" });
    expect((await p.describe("spark")).thinkingLevels).toEqual(["none"]); // a template with no levels of its own
    for await (const _ of p.chat({ model: "spark", messages: [{ role: "user", content: "x" }], thinking: "none" }));
    expect(bodies[0]).toMatchObject({ reasoning_effort: "none", chat_template_kwargs: { enable_thinking: false } });
  });

  it("are read from llama-server for a model it has loaded, asked so that one isn't loaded just to say", async () => {
    const urls: string[] = [];
    const listed = { data: [{ id: "q4", owned_by: "llamacpp", status: { value: "loaded" } }, { id: "idle", owned_by: "llamacpp", status: { value: "unloaded" } }] };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        urls.push(url);
        if (url.endsWith("/v1/models")) return new Response(JSON.stringify(listed));
        if (url.includes("/props?model=q4")) return new Response(JSON.stringify({ chat_template_caps: { reasoning_effort_levels: ["low", "high", "xhigh"] } }));
        if (url.includes("/props?model=")) return new Response(JSON.stringify({ error: { message: "model is not loaded" } }), { status: 400 });
        return new Response(JSON.stringify({ role: "router", default_generation_settings: { n_ctx: 0 } }));
      }),
    );
    const p = new OpenAICompatProvider({ baseUrl: "http://box:11435/v1" });
    // "none" first: llama.cpp turns thinking off for it with every template.
    expect((await p.describe("q4")).thinkingLevels).toEqual(["none", "low", "high", "xhigh"]);
    // Not loaded: its template's levels aren't known yet, but "none" (thinking off) already is.
    expect(await p.describe("idle")).toMatchObject({ thinkingLevels: ["none"], thinkingLevelsPartial: true });
    expect(urls.filter((u) => u.includes("/props?model="))).toEqual(["http://box:11435/props?model=q4&autoload=false", "http://box:11435/props?model=idle&autoload=false"]);
  });
});

describe("thinking levels a model's template doesn't take", () => {
  it("learns the levels from the refusal and asks again with the closest, keeping thinking control", async () => {
    const sent: Record<string, unknown>[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: RequestInit) => {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        sent.push(body);
        const effort = body.reasoning_effort as string | undefined;
        if (effort && !["none", "low", "high", "xhigh"].includes(effort)) {
          return new Response(JSON.stringify({ error: { code: 400, message: `reasoning_effort "${effort}" is not supported by the chat template, supported levels: low, high, xhigh` } }), { status: 400 });
        }
        return new Response(`data: ${JSON.stringify({ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`, { status: 200 });
      }),
    );
    const p = new OpenAICompatProvider({ baseUrl: "http://x/v1" });
    // Thinking from earlier in the turn goes back with the request: the refusal mustn't be taken for a refusal of that.
    const turn: Message[] = [
      { role: "user", content: "hi" },
      { role: "assistant", content: "", thinking: "plan", toolCalls: [{ id: "t1", name: "read", args: { path: "a" } }] },
      { role: "tool", toolCallId: "t1", toolName: "read", content: "data" },
    ];
    const say = async (thinking: "off" | "low" | "medium" | "high") => {
      for await (const _ of p.chat({ model: "q4", messages: turn, thinking }));
      return sent[sent.length - 1]!;
    };
    const medium = await say("medium");
    expect(sent).toHaveLength(2);
    expect(medium).toMatchObject({ reasoning_effort: "high", chat_template_kwargs: { enable_thinking: true } });
    expect((medium.messages as Record<string, unknown>[])[1]).toHaveProperty("reasoning_content", "plan");
    // Known to be llama.cpp now: "none", which its server takes with every template to turn thinking off.
    const off = await say("off");
    expect(off.chat_template_kwargs).toEqual({ enable_thinking: false });
    expect(off).toHaveProperty("reasoning_effort", "none");
    expect(await say("low")).toMatchObject({ reasoning_effort: "low" });
    expect(sent).toHaveLength(4); // refused once, learned for good
  });

  it("picks the closest level", async () => {
    const { thinkingFields, supportedEffortLevels } = await import("../src/providers/openai.ts");
    expect(supportedEffortLevels('reasoning_effort "medium" is not supported by the chat template, supported levels: low, high, xhigh')).toEqual(["low", "high", "xhigh"]);
    expect(supportedEffortLevels("unknown field: foo")).toBeUndefined();
    expect(thinkingFields("medium", ["low", "high", "xhigh"]).reasoning_effort).toBe("high");
    expect(thinkingFields("high", ["minimal", "low", "medium"]).reasoning_effort).toBe("medium");
    expect(thinkingFields("off", ["none", "low", "high"]).reasoning_effort).toBe("none");
    expect(thinkingFields("medium").reasoning_effort).toBe("medium");
  });
});

describe("pictures in tool results reach the model on every provider", () => {
  const pic = { mediaType: "image/jpeg", data: "QUJD", name: "what the page looks like" };
  const turn: Message[] = [
    { role: "user", content: "fix the page" },
    { role: "assistant", content: "", toolCalls: [{ id: "a", name: "run_page", args: {} }, { id: "b", name: "read", args: { path: "x" } }] },
    { role: "tool", toolCallId: "a", toolName: "run_page", content: "it runs", images: [pic] },
    { role: "tool", toolCallId: "b", toolName: "read", content: "file" },
    { role: "assistant", content: "done" },
  ];
  const sentBody = async (p: Provider, sse: string) => {
    mockFetch(sse);
    for await (const _ of p.chat({ model: "m", messages: turn }));
    return bodies[0] as Record<string, unknown>;
  };

  it("OpenAI-compatible: in a user message after the group's last result, never between results", async () => {
    const p = new OpenAICompatProvider({ baseUrl: "http://x/v1" });
    expect(p.seesToolImages).toBe(true);
    const body = await sentBody(p, "data: [DONE]\n\n");
    const roles = (body.messages as { role: string }[]).map((m) => m.role);
    expect(roles).toEqual(["user", "assistant", "tool", "tool", "user", "assistant"]);
    const after = (body.messages as { content: { type: string; text?: string; image_url?: { url: string } }[] }[])[4]!.content;
    expect(after[0]!.text).toContain("run_page");
    expect(after[1]!.image_url!.url).toBe("data:image/jpeg;base64,QUJD");
  });

  it("Anthropic: image blocks inside the tool result", async () => {
    const p = new AnthropicProvider({ apiKey: "k" });
    expect(p.seesToolImages).toBe(true);
    const body = await sentBody(p, "");
    const results = (body.messages as { role: string; content: { type: string; content?: unknown }[] }[]).flatMap((m) => m.content).filter((b) => b.type === "tool_result");
    expect(results[0]!.content).toEqual([{ type: "text", text: "it runs" }, { type: "image", source: { type: "base64", media_type: "image/jpeg", data: "QUJD" } }]);
    expect(results[1]!.content).toBe("file");
  });

  it("Gemini: an image part with the function response", async () => {
    const p = new GeminiProvider({ apiKey: "k" });
    expect(p.seesToolImages).toBe(true);
    const body = await sentBody(p, "");
    const parts = (body.contents as { role: string; parts: Record<string, unknown>[] }[]).find((c) => c.parts.some((x) => "functionResponse" in x))!.parts;
    expect(parts.map((x) => Object.keys(x)[0])).toEqual(["functionResponse", "inlineData", "functionResponse"]);
  });
});

describe("one system message, first (chat templates refuse one anywhere else)", () => {
  it("joins the opening ones and says a later one as a user message", async () => {
    const { oneSystemFirst } = await import("../src/providers/types.ts");
    const out = oneSystemFirst([
      { role: "system", content: "prompt" },
      { role: "system", content: "[Summary s1]" },
      { role: "user", content: "hi" },
      { role: "assistant", content: "yo" },
      { role: "system", content: "plan note" },
    ]);
    expect(out).toEqual([
      { role: "system", content: "prompt\n\n[Summary s1]" },
      { role: "user", content: "hi" },
      { role: "assistant", content: "yo" },
      { role: "user", content: "plan note" },
    ]);
  });

  it("is what an OpenAI-compatible server is sent", async () => {
    mockFetch("data: [DONE]\n\n");
    for await (const _ of new OpenAICompatProvider({ baseUrl: "http://x/v1" }).chat({ model: "m", messages: [{ role: "system", content: "a" }, { role: "system", content: "b" }, { role: "user", content: "hi" }, { role: "system", content: "note" }] }));
    expect((bodies[0] as { messages: { role: string }[] }).messages.map((m) => m.role)).toEqual(["system", "user", "user"]);
  });
});

describe("Ollama", () => {
  it("parses NDJSON with thinking and tool calls, and sets num_ctx", async () => {
    const nd = [
      { message: { thinking: "hmm" } },
      { message: { content: "ok", tool_calls: [{ function: { name: "read", arguments: { path: "a" } } }] } },
      { done: true, done_reason: "stop", prompt_eval_count: 7, eval_count: 3 },
    ]
      .map((d) => JSON.stringify(d))
      .join("\n");
    mockFetch(nd);
    const ev = await run(new OllamaProvider({ defaultContextWindow: 32768 }), history);
    expect(ev.map((e) => e.type)).toEqual(["thinking", "text", "tool_call", "done"]);
    expect(ev[3]).toMatchObject({ stopReason: "tool_calls", usage: { inputTokens: 7, outputTokens: 3 } });
    const sent = bodies[0] as { options: { num_ctx: number }; messages: Record<string, unknown>[] };
    expect(sent.options.num_ctx).toBe(32768);
    expect(sent.messages[3]).toEqual({ role: "tool", content: "data", tool_name: "read" });
  });

  it("turns Ollama's invalid-tool-call error into a call the model can correct", async () => {
    mockFetch(JSON.stringify({ error: 'llama-server returned invalid tool call arguments for "write": unexpected end of JSON input' }));
    const ev = await run(new OllamaProvider());
    expect(ev[0]).toMatchObject({ type: "tool_call", call: { name: "write", parseError: expect.stringContaining("unexpected end of JSON input") } });
    expect(ev[1]).toEqual({ type: "done", stopReason: "tool_calls" });
  });
});

describe("Anthropic", () => {
  it("parses tool_use blocks and groups tool results into user turns", async () => {
    const events = [
      { type: "message_start", message: { usage: { input_tokens: 12 } } },
      { type: "content_block_start", index: 0, content_block: { type: "text" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hi" } },
      { type: "content_block_stop", index: 0 },
      { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "tu", name: "read" } },
      { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"path":' } },
      { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '"a"}' } },
      { type: "content_block_stop", index: 1 },
      { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 4 } },
    ];
    mockFetch(events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""));
    const ev = await run(new AnthropicProvider({ apiKey: "k" }), history);
    expect(ev).toEqual([
      { type: "text", text: "Hi" },
      { type: "tool_call", call: { id: "tu", name: "read", args: { path: "a" }, parseError: undefined } },
      { type: "done", stopReason: "tool_calls", usage: { inputTokens: 12, outputTokens: 4 } },
    ]);
    const sent = bodies[0] as { system: string; messages: { role: string; content: { type: string }[] }[] };
    expect(sent.system).toBe("sys");
    expect(sent.messages.map((m) => m.role)).toEqual(["user", "assistant", "user"]);
    expect(sent.messages[2]!.content[0]).toMatchObject({ type: "tool_result", tool_use_id: "t1" });
  });
});

describe("Gemini", () => {
  it("parses function calls and thought parts", async () => {
    const chunks = [
      { candidates: [{ content: { parts: [{ text: "think", thought: true }, { text: "Hi" }] } }] },
      { candidates: [{ content: { parts: [{ functionCall: { name: "read", args: { path: "a" } } }] }, finishReason: "STOP" }] },
    ];
    mockFetch(chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join(""));
    const ev = await run(new GeminiProvider({ apiKey: "k" }), history);
    expect(ev.map((e) => e.type)).toEqual(["thinking", "text", "tool_call", "done"]);
    const sent = bodies[0] as { contents: { role: string }[]; systemInstruction: unknown };
    expect(sent.contents.map((c) => c.role)).toEqual(["user", "model", "user"]);
    expect(sent.systemInstruction).toEqual({ parts: [{ text: "sys" }] });
  });
});

describe("Gemini tools", () => {
  it("sends full JSON Schema and hands back each call's thought signature", async () => {
    const schema = { $schema: "http://json-schema.org/draft-07/schema#", type: "object", $defs: { I: { type: "string" } }, properties: { xs: { type: "array", items: { $ref: "#/$defs/I" } } } };
    mockFetch(`data: ${JSON.stringify({ candidates: [{ content: { parts: [{ functionCall: { name: "read", args: {} }, thoughtSignature: "sig-1" }] } }] })}\n\n`);
    const ev: StreamEvent[] = [];
    const signed: Message[] = [...history.slice(0, 2), { role: "assistant", content: "", toolCalls: [{ id: "t1", name: "read", args: { path: "a" }, signature: "sig-0" }] }, history[3]!, { role: "assistant", content: "", toolCalls: [{ id: "t2", name: "read", args: {} }] }];
    for await (const e of new GeminiProvider({ apiKey: "k" }).chat({ model: "m", messages: signed, tools: [{ name: "read", description: "d", parameters: schema as never }] })) ev.push(e);
    expect(ev[0]).toMatchObject({ type: "tool_call", call: { name: "read", signature: "sig-1" } });
    const sent = bodies[0] as { tools: { functionDeclarations: Record<string, unknown>[] }[]; contents: { parts: Record<string, unknown>[] }[] };
    expect(sent.tools[0]!.functionDeclarations[0]).toEqual({ name: "read", description: "d", parametersJsonSchema: schema });
    expect(sent.contents[1]!.parts[0]).toMatchObject({ thoughtSignature: "sig-0" });
    expect(sent.contents.at(-1)!.parts[0]).toMatchObject({ thoughtSignature: "skip_thought_signature_validator" }); // made by another model
  });
});

describe("Gemini model list", () => {
  it("lists only models that chat, from one full page", async () => {
    const urls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        urls.push(url);
        return Response.json({
          models: [
            { name: "models/gemini-3-pro", inputTokenLimit: 1048576, supportedGenerationMethods: ["generateContent", "countTokens"] },
            { name: "models/text-embedding-004", supportedGenerationMethods: ["embedContent"] },
            { name: "models/imagen-4", supportedGenerationMethods: ["predict"] },
          ],
        });
      }),
    );
    expect(await new GeminiProvider({ apiKey: "k" }).listModels()).toEqual([{ id: "gemini-3-pro", contextWindow: 1048576 }]);
    expect(urls[0]).toContain("pageSize=1000");
  });
});

describe("embeddings on every engine that serves them", () => {
  it("Ollama, OpenAI-compatible (llama.cpp, LM Studio, vLLM) and Gemini", async () => {
    const { OllamaProvider, OpenAICompatProvider, GeminiProvider } = await import("../src/providers/index.ts");
    const { vi } = await import("vitest");
    const calls: { url: string; body: any }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init: RequestInit) => {
        const body = JSON.parse(String(init.body));
        calls.push({ url, body });
        if (url.endsWith("/api/embed")) return Response.json({ embeddings: [[1, 0], [0, 1]] });
        if (url.endsWith("/embeddings")) return Response.json({ data: [{ index: 1, embedding: [0, 1] }, { index: 0, embedding: [1, 0] }] });
        if (url.includes(":batchEmbedContents")) return Response.json({ embeddings: [{ values: [1, 0] }, { values: [0, 1] }] });
        return new Response("", { status: 404 });
      }),
    );
    expect(await new OllamaProvider().embed("embeddinggemma", ["a", "b"])).toEqual([[1, 0], [0, 1]]);
    expect(await new OpenAICompatProvider({ baseUrl: "http://box:8080/v1" }).embed("nomic", ["a", "b"])).toEqual([[1, 0], [0, 1]]); // back in input order
    expect(await new GeminiProvider({ apiKey: "k" }).embed("text-embedding-004", ["a", "b"])).toEqual([[1, 0], [0, 1]]);
    expect(calls.map((c) => c.url)).toEqual(["http://localhost:11434/api/embed", "http://box:8080/v1/embeddings", "https://generativelanguage.googleapis.com/v1beta/models/text-embedding-004:batchEmbedContents"]);
    expect(calls[1]!.body).toEqual({ model: "nomic", input: ["a", "b"] });
    vi.unstubAllGlobals();
  });
});
