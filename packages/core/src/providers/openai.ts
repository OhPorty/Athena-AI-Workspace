// OpenAI-compatible chat completions: llama.cpp (llama-server), Strata, LM
// Studio, vLLM, OpenRouter, and anything else that speaks /v1/chat/completions.

import { getJson, sseData, postStream } from "./http.ts";
import type { ChatRequest, Message, ModelInfo, Provider, StopReason, StreamEvent } from "./types.ts";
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
    };
    const stream = await postStream(`${this.baseUrl}/chat/completions`, body, this.headers, req.signal);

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
    default:
      return { role: m.role, content: m.content };
  }
}
