// Ollama's native API (/api/chat), not its OpenAI shim: only the native API
// lets us set the context window (num_ctx), which otherwise defaults to a few
// thousand tokens and silently truncates the prompt.

import { getJson, lines, postJson, postStream } from "./http.ts";
import type { ChatRequest, ImagePart, Message, ModelInfo, Provider, StreamEvent, ToolCall } from "./types.ts";
import { ProviderError } from "./types.ts";
import { newCallId, oneSystemFirst } from "./types.ts";

export interface OllamaOptions {
  baseUrl?: string;
  /** Used when a request does not give its own context window. */
  defaultContextWindow?: number;
}

interface OllamaChunk {
  message?: {
    content?: string;
    thinking?: string;
    tool_calls?: { function: { name: string; arguments: Record<string, unknown> | string } }[];
  };
  done?: boolean;
  done_reason?: string;
  prompt_eval_count?: number;
  eval_count?: number;
  load_duration?: number;
  prompt_eval_duration?: number;
  eval_duration?: number;
  error?: string;
}

export class OllamaProvider implements Provider {
  readonly id = "ollama";
  readonly returnsThinking = true;
  readonly seesToolImages = true;
  private baseUrl: string;
  private defaultContextWindow: number;
  private infoCache = new Map<string, Promise<ModelInfo>>();
  /** Models that only take think: true/false, not named levels. */
  private booleanThink = new Set<string>();

  constructor(opts: OllamaOptions = {}) {
    this.baseUrl = (opts.baseUrl ?? "http://localhost:11434").replace(/\/$/, "");
    this.defaultContextWindow = opts.defaultContextWindow ?? 32768;
  }

  async *chat(req: ChatRequest): AsyncIterable<StreamEvent> {
    // Ollama rejects a think setting for models that can't think, so only send one when the model can.
    let think: boolean | string | undefined;
    if (req.thinking) {
      const info = await this.cachedInfo(req.model);
      if (info.supportsThinking) think = req.thinking === "off" ? false : this.booleanThink.has(req.model) ? true : req.thinking;
    }
    const body = {
      model: req.model,
      stream: true,
      messages: oneSystemFirst(req.messages).map((m) => toOllamaMessage(m, req.thinking !== "off")),
      tools: req.tools?.length
        ? req.tools.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.parameters } }))
        : undefined,
      options: {
        num_ctx: req.contextWindow ?? this.defaultContextWindow,
        ...samplingOptions(req),
        ...(req.maxOutputTokens !== undefined ? { num_predict: req.maxOutputTokens } : {}),
      },
      ...(think !== undefined ? { think } : {}),
    };
    let stream: ReadableStream<Uint8Array>;
    try {
      stream = await postStream(`${this.baseUrl}/api/chat`, body, {}, req.signal);
    } catch (err) {
      // Most thinking models take only on/off; remember that and send "on" instead of a level.
      if (typeof think === "string" && /think/i.test((err as Error).message)) {
        this.booleanThink.add(req.model);
        stream = await postStream(`${this.baseUrl}/api/chat`, { ...body, think: true }, {}, req.signal);
      } else throw err;
    }
    let sawToolCall = false;
    for await (const line of lines(stream)) {
      if (!line.trim()) continue;
      const chunk = JSON.parse(line) as OllamaChunk;
      if (chunk.error) {
        // Ollama parses tool calls itself and reports a malformed one as a stream error.
        // That's the model's mistake to correct, not a reason to end the turn.
        const bad = chunk.error.match(/invalid tool call arguments for "([^"]+)": (.*)/);
        if (bad) {
          yield { type: "tool_call", call: { id: newCallId(), name: bad[1]!, args: {}, parseError: `arguments were not valid JSON (${bad[2]}). If the content is long, write the file in smaller pieces` } };
          yield { type: "done", stopReason: "tool_calls" };
          return;
        }
        throw new Error(`ollama: ${chunk.error}`);
      }
      const m = chunk.message;
      if (m?.thinking) yield { type: "thinking", text: m.thinking };
      if (m?.content) yield { type: "text", text: m.content };
      for (const tc of m?.tool_calls ?? []) {
        sawToolCall = true;
        yield { type: "tool_call", call: fromOllamaCall(tc.function) };
      }
      if (chunk.done) {
        yield {
          type: "done",
          stopReason: sawToolCall ? "tool_calls" : chunk.done_reason === "length" ? "max_tokens" : "end",
          usage: {
            inputTokens: chunk.prompt_eval_count,
            outputTokens: chunk.eval_count,
            loadMs: ms(chunk.load_duration),
            promptMs: ms(chunk.prompt_eval_duration),
            outputMs: ms(chunk.eval_duration),
          },
        };
      }
    }
  }

  async listModels(): Promise<ModelInfo[]> {
    const tags = await getJson<{ models: { name: string }[] }>(`${this.baseUrl}/api/tags`);
    return Promise.all(tags.models.map((m) => this.describe(m.name)));
  }

  /** Models currently loaded in memory. */
  async loaded(): Promise<string[]> {
    const ps = await getJson<{ models: { name: string }[] }>(`${this.baseUrl}/api/ps`);
    return ps.models.map((m) => m.name);
  }

  /**
   * Unload every loaded model except `keep`. On small GPUs a model left resident
   * from earlier steals VRAM from the next one and slows it down.
   */
  async unloadOthers(keep?: string): Promise<string[]> {
    const unloaded: string[] = [];
    for (const name of await this.loaded()) {
      if (name === keep) continue;
      await postJson(`${this.baseUrl}/api/generate`, { model: name, keep_alive: 0 }, {}, 30_000);
      unloaded.push(name);
    }
    return unloaded;
  }

  private cachedInfo(model: string): Promise<ModelInfo> {
    let p = this.infoCache.get(model);
    if (!p) {
      p = this.describe(model);
      this.infoCache.set(model, p);
    }
    return p;
  }

  async describe(model: string): Promise<ModelInfo> {
    try {
      const show = await postJson<{
        capabilities?: string[];
        model_info?: Record<string, unknown>;
      }>(`${this.baseUrl}/api/show`, { model });
      const info = show.model_info ?? {};
      const arch = info["general.architecture"] as string | undefined;
      return {
        id: model,
        contextWindow: arch ? (info[`${arch}.context_length`] as number | undefined) : undefined,
        parameterCount: info["general.parameter_count"] as number | undefined,
        supportsTools: show.capabilities?.includes("tools"),
        supportsVision: show.capabilities?.includes("vision"),
        supportsThinking: show.capabilities?.includes("thinking"),
      };
    } catch {
      return { id: model };
    }
  }

  async embed(model: string, texts: string[], signal?: AbortSignal): Promise<number[][]> {
    if (!texts.length) return [];
    const res = await fetch(`${this.baseUrl}/api/embed`, { method: "POST", body: JSON.stringify({ model, input: texts }), signal: signal ?? AbortSignal.timeout(120_000) });
    if (!res.ok) throw new ProviderError(`ollama: embedding with ${model} failed (${res.status})`, res.status);
    return ((await res.json()) as { embeddings: number[][] }).embeddings;
  }
}

function samplingOptions(req: ChatRequest): Record<string, number> {
  const s = req.sampling ?? {};
  const all = {
    temperature: req.temperature ?? s.temperature, top_p: s.topP, top_k: s.topK, min_p: s.minP, presence_penalty: s.presencePenalty, repeat_penalty: s.repeatPenalty,
  };
  return Object.fromEntries(Object.entries(all).filter((e): e is [string, number] => e[1] !== undefined));
}

/** Ollama counts in nanoseconds. */
const ms = (ns: number | undefined) => (ns === undefined ? undefined : ns / 1e6);

function toOllamaMessage(m: Message, withThinking: boolean): Record<string, unknown> {
  switch (m.role) {
    case "assistant":
      return {
        role: "assistant",
        content: m.content,
        // Its own thinking from earlier in this turn (memory keeps only that); the model's template decides what to show.
        ...(withThinking && m.thinking ? { thinking: m.thinking } : {}),
        tool_calls: m.toolCalls?.map((c) => ({ function: { name: c.name, arguments: c.args } })),
      };
    case "tool":
      return { role: "tool", content: m.content, tool_name: m.toolName, ...imagesOf(m.images) };
    case "user": {
      return { role: "user", content: m.content, ...imagesOf(m.images) };
    }
    default:
      return { role: m.role, content: m.content };
  }
}

const imagesOf = (parts?: ImagePart[]) => {
  const images = parts?.filter((i) => i.data).map((i) => i.data);
  return images?.length ? { images } : {};
};

function fromOllamaCall(fn: { name: string; arguments: Record<string, unknown> | string }): ToolCall {
  if (typeof fn.arguments === "string") {
    try {
      return { id: newCallId(), name: fn.name, args: JSON.parse(fn.arguments) as Record<string, unknown> };
    } catch (err) {
      return { id: newCallId(), name: fn.name, args: {}, parseError: `arguments were not valid JSON: ${(err as Error).message}` };
    }
  }
  return { id: newCallId(), name: fn.name, args: fn.arguments ?? {} };
}
