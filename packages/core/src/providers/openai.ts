// OpenAI-compatible chat completions: llama.cpp (llama-server), Strata, LM
// Studio, vLLM, OpenRouter, and anything else that speaks /v1/chat/completions.

import { getJson, sseData, postStream } from "./http.ts";
import type { ChatRequest, Message, ModelInfo, Provider, StopReason, StreamEvent } from "./types.ts";
import { ProviderError } from "./types.ts";
import { newCallId, parseArgs } from "./types.ts";

export interface OpenAICompatOptions {
  id?: string;
  /** Base URL including the /v1 suffix, e.g. http://localhost:8080/v1 */
  baseUrl: string;
  apiKey?: string;
  headers?: Record<string, string>;
}

interface Delta {
  content?: string | null;
  reasoning_content?: string | null;
  reasoning?: string | null;
  tool_calls?: { index: number; id?: string; function?: { name?: string; arguments?: string } }[];
}

interface Chunk {
  choices?: { delta?: Delta; finish_reason?: string | null }[];
  usage?: { prompt_tokens?: number; completion_tokens?: number };
  error?: { message?: string };
}

export class OpenAICompatProvider implements Provider {
  readonly id: string;
  private baseUrl: string;
  private headers: Record<string, string>;
  private noThinkingFields = new Set<string>();

  constructor(opts: OpenAICompatOptions) {
    this.id = opts.id ?? "openai-compat";
    this.baseUrl = opts.baseUrl.replace(/\/$/, "");
    this.headers = { ...(opts.apiKey ? { authorization: `Bearer ${opts.apiKey}` } : {}), ...opts.headers };
  }

  async *chat(req: ChatRequest): AsyncIterable<StreamEvent> {
    const body = {
      model: req.model,
      stream: true,
      stream_options: { include_usage: true },
      messages: req.messages.map(toOpenAIMessage),
      tools: req.tools?.length
        ? req.tools.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.parameters } }))
        : undefined,
      ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
      ...(req.maxOutputTokens !== undefined ? { max_tokens: req.maxOutputTokens } : {}),
      ...(this.noThinkingFields.has(req.model) ? {} : thinkingFields(req.thinking)),
    };
    let stream: ReadableStream<Uint8Array>;
    try {
      stream = await postStream(`${this.baseUrl}/chat/completions`, body, this.headers, req.signal);
    } catch (err) {
      // A server that refuses the thinking fields gets the request again without them (and never again).
      if (req.thinking && !this.noThinkingFields.has(req.model) && /reasoning|chat_template|unrecognized|unsupported|extra/i.test((err as Error).message)) {
        this.noThinkingFields.add(req.model);
        const { reasoning_effort: _r, chat_template_kwargs: _c, ...plain } = body as Record<string, unknown>;
        stream = await postStream(`${this.baseUrl}/chat/completions`, plain, this.headers, req.signal);
      } else throw err;
    }

    const pending = new Map<number, { id?: string; name: string; args: string }>();
    let finish: string | null | undefined;
    let usage: { inputTokens?: number; outputTokens?: number } | undefined;

    for await (const data of sseData(stream)) {
      if (data === "[DONE]") break;
      const chunk = JSON.parse(data) as Chunk;
      if (chunk.error) throw new Error(`provider: ${chunk.error.message ?? "unknown error"}`);
      if (chunk.usage) usage = { inputTokens: chunk.usage.prompt_tokens, outputTokens: chunk.usage.completion_tokens };
      for (const choice of chunk.choices ?? []) {
        const d = choice.delta;
        const thinking = d?.reasoning_content ?? d?.reasoning;
        if (thinking) yield { type: "thinking", text: thinking };
        if (d?.content) yield { type: "text", text: d.content };
        for (const tc of d?.tool_calls ?? []) {
          const entry = pending.get(tc.index) ?? { name: "", args: "" };
          if (tc.id) entry.id = tc.id;
          if (tc.function?.name) entry.name += tc.function.name;
          if (tc.function?.arguments) entry.args += tc.function.arguments;
          pending.set(tc.index, entry);
        }
        if (choice.finish_reason) finish = choice.finish_reason;
      }
    }

    for (const [, entry] of [...pending.entries()].sort((a, b) => a[0] - b[0])) {
      const { args, parseError } = parseArgs(entry.args);
      yield { type: "tool_call", call: { id: entry.id ?? newCallId(), name: entry.name, args, parseError } };
    }
    yield { type: "done", stopReason: mapFinish(finish, pending.size > 0), usage };
  }

  async listModels(): Promise<ModelInfo[]> {
    const res = await getJson<{ data: { id: string; context_length?: number; meta?: { n_ctx?: number; n_ctx_train?: number; n_params?: number } }[] }>(
      `${this.baseUrl}/models`,
      this.headers,
    );
    return res.data.map((m) => ({
      id: m.id,
      contextWindow: m.meta?.n_ctx ?? m.context_length ?? m.meta?.n_ctx_train,
      parameterCount: m.meta?.n_params,
    }));
  }

  /** /v1/embeddings: llama.cpp (--embedding), LM Studio, vLLM, OpenAI and others serve it. */
  async embed(model: string, texts: string[], signal?: AbortSignal): Promise<number[][]> {
    if (!texts.length) return [];
    const res = await fetch(`${this.baseUrl}/embeddings`, {
      method: "POST",
      headers: { "content-type": "application/json", ...this.headers },
      body: JSON.stringify({ model, input: texts }),
      signal: signal ?? AbortSignal.timeout(120_000),
    });
    if (!res.ok) throw new ProviderError(`${this.id}: embedding with ${model} failed (${res.status})`, res.status);
    const data = ((await res.json()) as { data: { index?: number; embedding: number[] }[] }).data;
    return [...data].sort((a, b) => (a.index ?? 0) - (b.index ?? 0)).map((d) => d.embedding);
  }
}

/**
 * OpenAI-style servers spell this differently: reasoning_effort (OpenAI, vLLM,
 * OpenRouter) and, for llama.cpp/Strata chat templates, enable_thinking.
 * Servers ignore the fields they don't know.
 */
function thinkingFields(level: ChatRequest["thinking"]): Record<string, unknown> {
  if (!level) return {};
  if (level === "off") return { chat_template_kwargs: { enable_thinking: false }, reasoning_effort: "minimal" };
  return { chat_template_kwargs: { enable_thinking: true }, reasoning_effort: level };
}

function mapFinish(finish: string | null | undefined, hadCalls: boolean): StopReason {
  if (hadCalls || finish === "tool_calls") return "tool_calls";
  if (finish === "length") return "max_tokens";
  if (finish === "stop" || finish == null) return "end";
  return "other";
}

function toOpenAIMessage(m: Message): Record<string, unknown> {
  switch (m.role) {
    case "assistant":
      return {
        role: "assistant",
        content: m.content || (m.toolCalls?.length ? null : ""),
        tool_calls: m.toolCalls?.length
          ? m.toolCalls.map((c) => ({ id: c.id, type: "function", function: { name: c.name, arguments: JSON.stringify(c.args) } }))
          : undefined,
      };
    case "tool":
      return { role: "tool", tool_call_id: m.toolCallId, content: m.content };
    case "user": {
      const images = m.images?.filter((im) => im.data) ?? [];
      if (!images.length) return { role: "user", content: m.content };
      return {
        role: "user",
        content: [
          { type: "text", text: m.content },
          ...images.map((im) => ({ type: "image_url", image_url: { url: `data:${im.mediaType};base64,${im.data}` } })),
        ],
      };
    }
    default:
      return { role: m.role, content: m.content };
  }
}
