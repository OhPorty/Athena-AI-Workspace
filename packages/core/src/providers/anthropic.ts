// Anthropic Messages API, streamed.

import { sseData, postStream, getJson } from "./http.ts";
import type { ChatRequest, Message, ModelInfo, Provider, StopReason, StreamEvent } from "./types.ts";
import { parseArgs } from "./types.ts";

export interface AnthropicOptions {
  apiKey: string;
  baseUrl?: string;
}

type Block = { type: "text"; text: string } | { type: "image"; source: { type: "base64"; media_type: string; data: string } } | { type: "tool_use"; id: string; name: string; input: unknown } | {
  type: "tool_result";
  tool_use_id: string;
  /** Text, or text and pictures (what a page looks like, an image read). */
  content: string | ({ type: "text"; text: string } | { type: "image"; source: { type: "base64"; media_type: string; data: string } })[];
  is_error?: boolean;
};

export class AnthropicProvider implements Provider {
  readonly id = "anthropic";
  /** A tool result holds image blocks as well as text. */
  readonly seesToolImages = true;
  private baseUrl: string;
  private headers: Record<string, string>;

  constructor(opts: AnthropicOptions) {
    this.baseUrl = (opts.baseUrl ?? "https://api.anthropic.com").replace(/\/$/, "");
    this.headers = { "x-api-key": opts.apiKey, "anthropic-version": "2023-06-01" };
  }

  async *chat(req: ChatRequest): AsyncIterable<StreamEvent> {
    const system = req.messages.filter((m) => m.role === "system").map((m) => m.content).join("\n\n");
    // Anthropic thinks within a token budget; the answer must have room beyond it.
    // (Levels only from a setting saved earlier: Anthropic doesn't report levels per model, so none are offered.)
    const budget = req.thinking && req.thinking !== "off" ? (({ low: 2048, medium: 8192, high: 24576 } as Record<string, number>)[req.thinking] ?? 0) : 0;
    const body = {
      model: req.model,
      stream: true,
      max_tokens: Math.max(req.maxOutputTokens ?? 16000, budget + 4096),
      ...(budget ? { thinking: { type: "enabled", budget_tokens: budget } } : {}),
      system: system || undefined,
      messages: toAnthropicMessages(req.messages),
      tools: req.tools?.length ? req.tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.parameters })) : undefined,
      // Temperature can't be set together with thinking.
      ...(req.temperature !== undefined && !budget ? { temperature: req.temperature } : {}),
    };
    const stream = await postStream(`${this.baseUrl}/v1/messages`, body, this.headers, req.signal);

    const blocks = new Map<number, { kind: "tool"; id: string; name: string; json: string } | { kind: "other" }>();
    let stop: string | undefined;
    let inputTokens: number | undefined;
    let outputTokens: number | undefined;

    for await (const data of sseData(stream)) {
      const ev = JSON.parse(data) as Record<string, any>;
      switch (ev.type) {
        case "message_start":
          inputTokens = ev.message?.usage?.input_tokens;
          break;
        case "content_block_start":
          if (ev.content_block?.type === "tool_use") {
            blocks.set(ev.index, { kind: "tool", id: ev.content_block.id, name: ev.content_block.name, json: "" });
          } else blocks.set(ev.index, { kind: "other" });
          break;
        case "content_block_delta": {
          const d = ev.delta;
          if (d?.type === "text_delta") yield { type: "text", text: d.text };
          else if (d?.type === "thinking_delta") yield { type: "thinking", text: d.thinking };
          else if (d?.type === "input_json_delta") {
            const b = blocks.get(ev.index);
            if (b?.kind === "tool") b.json += d.partial_json;
          }
          break;
        }
        case "content_block_stop": {
          const b = blocks.get(ev.index);
          if (b?.kind === "tool") {
            const { args, parseError } = parseArgs(b.json);
            yield { type: "tool_call", call: { id: b.id, name: b.name, args, parseError } };
          }
          break;
        }
        case "message_delta":
          stop = ev.delta?.stop_reason ?? stop;
          outputTokens = ev.usage?.output_tokens ?? outputTokens;
          break;
        case "error":
          throw new Error(`anthropic: ${ev.error?.message ?? "unknown error"}`);
      }
    }
    const map: Record<string, StopReason> = { end_turn: "end", tool_use: "tool_calls", max_tokens: "max_tokens", stop_sequence: "end" };
    yield { type: "done", stopReason: (stop && map[stop]) || "other", usage: { inputTokens, outputTokens } };
  }

  async listModels(): Promise<ModelInfo[]> {
    const res = await getJson<{ data: { id: string; max_input_tokens?: number }[] }>(`${this.baseUrl}/v1/models`, this.headers);
    return res.data.map((m) => ({ id: m.id, contextWindow: m.max_input_tokens, supportsTools: true }));
  }
}

/** Anthropic wants alternating user/assistant turns with tool results inside user turns. */
function toAnthropicMessages(messages: Message[]): { role: "user" | "assistant"; content: Block[] }[] {
  const out: { role: "user" | "assistant"; content: Block[] }[] = [];
  const push = (role: "user" | "assistant", block: Block) => {
    const last = out.at(-1);
    if (last && last.role === role) last.content.push(block);
    else out.push({ role, content: [block] });
  };
  for (const m of messages) {
    if (m.role === "system") continue;
    if (m.role === "user") {
      for (const im of m.images ?? []) if (im.data) push("user", { type: "image", source: { type: "base64", media_type: im.mediaType, data: im.data } });
      push("user", { type: "text", text: m.content });
    }
    else if (m.role === "tool") {
      const images = (m.images ?? []).flatMap((im) => (im.data ? [{ mediaType: im.mediaType, data: im.data }] : []));
      const content: Extract<Block, { type: "tool_result" }>["content"] = images.length
        ? [{ type: "text", text: m.content }, ...images.map((im) => ({ type: "image" as const, source: { type: "base64" as const, media_type: im.mediaType, data: im.data } }))]
        : m.content;
      push("user", { type: "tool_result", tool_use_id: m.toolCallId, content, is_error: m.isError });
    }
    else {
      if (m.content) push("assistant", { type: "text", text: m.content });
      for (const c of m.toolCalls ?? []) push("assistant", { type: "tool_use", id: c.id, name: c.name, input: c.args });
    }
  }
  return out;
}
