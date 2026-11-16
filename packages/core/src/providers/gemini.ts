// Google Gemini (generativelanguage API), streamed over SSE.

import { getJson, postStream, sseData } from "./http.ts";
import type { ChatRequest, JSONSchema, Message, ModelInfo, Provider, StreamEvent } from "./types.ts";
import { newCallId } from "./types.ts";

export interface GeminiOptions {
  apiKey: string;
  baseUrl?: string;
}

interface Part {
  text?: string;
  inlineData?: { mimeType: string; data: string };
  thought?: boolean;
  functionCall?: { name: string; args?: Record<string, unknown> };
  functionResponse?: { name: string; response: Record<string, unknown> };
}

export class GeminiProvider implements Provider {
  readonly id = "gemini";
  private baseUrl: string;
  private apiKey: string;

  constructor(opts: GeminiOptions) {
    this.baseUrl = (opts.baseUrl ?? "https://generativelanguage.googleapis.com/v1beta").replace(/\/$/, "");
    this.apiKey = opts.apiKey;
  }

  async *chat(req: ChatRequest): AsyncIterable<StreamEvent> {
    const system = req.messages.filter((m) => m.role === "system").map((m) => m.content).join("\n\n");
    const body = {
      contents: toGeminiContents(req.messages),
      systemInstruction: system ? { parts: [{ text: system }] } : undefined,
      tools: req.tools?.length
        ? [{ functionDeclarations: req.tools.map((t) => ({ name: t.name, description: t.description, parameters: cleanSchema(t.parameters) })) }]
        : undefined,
      generationConfig: {
        ...(req.thinking ? { thinkingConfig: { thinkingBudget: { off: 0, low: 1024, medium: 8192, high: 24576 }[req.thinking], includeThoughts: req.thinking !== "off" } } : {}),
        ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
        ...(req.maxOutputTokens !== undefined ? { maxOutputTokens: req.maxOutputTokens } : {}),
      },
    };
    const url = `${this.baseUrl}/models/${encodeURIComponent(req.model)}:streamGenerateContent?alt=sse`;
    const stream = await postStream(url, body, { "x-goog-api-key": this.apiKey }, req.signal);
    let sawCall = false;
    let finish: string | undefined;
    let usage: { inputTokens?: number; outputTokens?: number } | undefined;
    for await (const data of sseData(stream)) {
      const chunk = JSON.parse(data) as {
        candidates?: { content?: { parts?: Part[] }; finishReason?: string }[];
        usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number };
      };
      if (chunk.usageMetadata) usage = { inputTokens: chunk.usageMetadata.promptTokenCount, outputTokens: chunk.usageMetadata.candidatesTokenCount };
      for (const cand of chunk.candidates ?? []) {
        for (const p of cand.content?.parts ?? []) {
          if (p.functionCall) {
            sawCall = true;
            yield { type: "tool_call", call: { id: newCallId(), name: p.functionCall.name, args: p.functionCall.args ?? {} } };
          } else if (p.text) yield { type: p.thought ? "thinking" : "text", text: p.text };
        }
        if (cand.finishReason) finish = cand.finishReason;
      }
    }
    yield { type: "done", stopReason: sawCall ? "tool_calls" : finish === "MAX_TOKENS" ? "max_tokens" : "end", usage };
  }

  async listModels(): Promise<ModelInfo[]> {
    const res = await getJson<{ models: { name: string; inputTokenLimit?: number; supportedGenerationMethods?: string[] }[] }>(`${this.baseUrl}/models?pageSize=1000`, {
      "x-goog-api-key": this.apiKey,
    });
    // Only models that chat: the list also holds embedding, image and video models.
    return res.models
      .filter((m) => !m.supportedGenerationMethods || m.supportedGenerationMethods.includes("generateContent"))
      .map((m) => ({ id: m.name.replace(/^models\//, ""), contextWindow: m.inputTokenLimit }));
  }

  async embed(model: string, texts: string[], signal?: AbortSignal): Promise<number[][]> {
    if (!texts.length) return [];
    const name = model.startsWith("models/") ? model : `models/${model}`;
    const res = await fetch(`${this.baseUrl}/${name}:batchEmbedContents`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": this.apiKey },
      body: JSON.stringify({ requests: texts.map((text) => ({ model: name, content: { parts: [{ text }] } })) }),
      signal: signal ?? AbortSignal.timeout(120_000),
    });
    if (!res.ok) throw new Error(`gemini: embedding with ${model} failed (${res.status})`);
    return ((await res.json()) as { embeddings: { values: number[] }[] }).embeddings.map((e) => e.values);
  }
}

function toGeminiContents(messages: Message[]): { role: "user" | "model"; parts: Part[] }[] {
  const out: { role: "user" | "model"; parts: Part[] }[] = [];
  const push = (role: "user" | "model", part: Part) => {
    const last = out.at(-1);
    if (last && last.role === role) last.parts.push(part);
    else out.push({ role, parts: [part] });
  };
  for (const m of messages) {
    if (m.role === "system") continue;
    if (m.role === "user") {
      for (const im of m.images ?? []) if (im.data) push("user", { inlineData: { mimeType: im.mediaType, data: im.data } });
      push("user", { text: m.content });
    }
    else if (m.role === "tool") push("user", { functionResponse: { name: m.toolName, response: { content: m.content, isError: !!m.isError } } });
    else {
      if (m.content) push("model", { text: m.content });
      for (const c of m.toolCalls ?? []) push("model", { functionCall: { name: c.name, args: c.args } });
    }
  }
  return out;
}

/** Gemini accepts an OpenAPI subset: drop keys it rejects. */
function cleanSchema(s: JSONSchema): JSONSchema {
  const { additionalProperties: _a, default: _d, ...rest } = s;
  const out: JSONSchema = { ...rest };
  if (Array.isArray(out.type)) out.type = out.type.find((t) => t !== "null") ?? "string";
  if (s.properties) out.properties = Object.fromEntries(Object.entries(s.properties).map(([k, v]) => [k, cleanSchema(v)]));
  if (s.items) out.items = cleanSchema(s.items);
  return out;
}
