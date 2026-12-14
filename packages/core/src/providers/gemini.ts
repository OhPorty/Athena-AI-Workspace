// Google Gemini (generativelanguage API), streamed over SSE.

import { getJson, postStream, sseData } from "./http.ts";
import type { ChatRequest, Message, ModelInfo, Provider, StreamEvent } from "./types.ts";
import { newCallId } from "./types.ts";

export interface GeminiOptions {
  apiKey: string;
  baseUrl?: string;
}

interface Part {
  text?: string;
  inlineData?: { mimeType: string; data: string };
  thought?: boolean;
  thoughtSignature?: string;
  functionCall?: { name: string; args?: Record<string, unknown> };
  functionResponse?: { name: string; response: Record<string, unknown> };
}

/** Thinking budgets for levels saved earlier (Gemini reports no levels per model, so none are offered now). */
const GEMINI_BUDGETS: Record<string, number> = { off: 0, low: 1024, medium: 8192, high: 24576 };

export class GeminiProvider implements Provider {
  readonly id = "gemini";
  /** A tool's pictures go with its response, as image parts of the same turn. */
  readonly seesToolImages = true;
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
        ? // parametersJsonSchema takes full JSON Schema ($ref, $defs, anyOf...), as MCP tools send it; parameters only an OpenAPI subset.
          [{ functionDeclarations: req.tools.map((t) => ({ name: t.name, description: t.description, parametersJsonSchema: t.parameters })) }]
        : undefined,
      generationConfig: {
        // (Levels only from a setting saved earlier: Gemini doesn't report levels per model, so none are offered.)
        ...(req.thinking && GEMINI_BUDGETS[req.thinking] !== undefined ? { thinkingConfig: { thinkingBudget: GEMINI_BUDGETS[req.thinking], includeThoughts: req.thinking !== "off" } } : {}),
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
            const call = { id: newCallId(), name: p.functionCall.name, args: p.functionCall.args ?? {} };
            yield { type: "tool_call", call: p.thoughtSignature ? { ...call, signature: p.thoughtSignature } : call };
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
    else if (m.role === "tool") {
      push("user", { functionResponse: { name: m.toolName, response: { content: m.content, isError: !!m.isError } } });
      for (const im of m.images ?? []) if (im.data) push("user", { inlineData: { mimeType: im.mediaType, data: im.data } });
    }
    else {
      if (m.content) push("model", { text: m.content });
      // Gemini 3+ rejects a call sent back without its thought signature. Calls made by another
      // model (the conversation switched to Gemini) have none: Google documents this stand-in for them.
      for (const c of m.toolCalls ?? []) push("model", { functionCall: { name: c.name, args: c.args }, thoughtSignature: c.signature ?? "skip_thought_signature_validator" });
    }
  }
  return out;
}
