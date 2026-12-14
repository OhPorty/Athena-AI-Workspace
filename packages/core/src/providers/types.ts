// The one interface every model engine is turned into. The agent loop only
// ever sees these types, never a provider's own wire format.

export type JSONSchema = {
  type?: string | string[];
  description?: string;
  properties?: Record<string, JSONSchema>;
  required?: string[];
  items?: JSONSchema;
  enum?: unknown[];
  default?: unknown;
  minimum?: number;
  maximum?: number;
  additionalProperties?: boolean | JSONSchema;
  const?: unknown;
  anyOf?: JSONSchema[];
  oneOf?: JSONSchema[];
  allOf?: JSONSchema[];
  $ref?: string;
  $defs?: Record<string, JSONSchema>;
  definitions?: Record<string, JSONSchema>;
  $schema?: string;
};

/**
 * An image in a message. Stored conversations keep only `ref` (a content hash
 * in the blob store); `data` (base64) is filled in when a request is built.
 */
export interface ImagePart {
  mediaType: string;
  data?: string;
  ref?: string;
  name?: string;
}

export interface ToolSchema {
  name: string;
  description: string;
  parameters: JSONSchema;
}

export interface ToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
  /** Set when the model sent arguments that were not valid JSON. */
  parseError?: string;
  /** Opaque data the provider wants back with this call on the next turn (Gemini's thought signature). */
  signature?: string;
}

export type Message =
  | { role: "system"; content: string }
  | { role: "user"; content: string; images?: ImagePart[] }
  | { role: "assistant"; content: string; toolCalls?: ToolCall[]; thinking?: string }
  | { role: "tool"; toolCallId: string; toolName: string; content: string; isError?: boolean; images?: ImagePart[] };

/**
 * How much a model thinks before answering, by the name its engine uses for the level (llama.cpp: "low", "high",
 * "xhigh"...; see ModelInfo.thinkingLevels). "off" turns thinking off. Undefined leaves it to the model.
 */
export type ThinkingLevel = string;

/** A level that turns thinking off: "off", or "none" (a level llama.cpp reports for templates that take it). */
export const thinkingOff = (level: ThinkingLevel | undefined): boolean => level === "off" || level === "none";

/** How the next word is picked. What isn't set is left to the engine. */
export interface Sampling {
  temperature?: number;
  topP?: number;
  topK?: number;
  minP?: number;
  presencePenalty?: number;
  repeatPenalty?: number;
}

export interface ChatRequest {
  model: string;
  messages: Message[];
  tools?: ToolSchema[];
  /** Context window to run the model with (engines like Ollama default to a tiny one). */
  contextWindow?: number;
  maxOutputTokens?: number;
  temperature?: number;
  /** Sampling settings (a temperature above wins over the one here). */
  sampling?: Sampling;
  /** Thinking level, for models that think. Undefined leaves it to the model. */
  thinking?: ThinkingLevel;
  signal?: AbortSignal;
}

export interface Usage {
  inputTokens?: number;
  outputTokens?: number;
  /** Prompt tokens the engine reused from its cache instead of reading again, when it says. */
  cachedTokens?: number;
  /** Time the engine spent loading the model, reading the prompt and writing the reply (ms), when it says. */
  loadMs?: number;
  promptMs?: number;
  outputMs?: number;
}

export type StopReason = "end" | "tool_calls" | "max_tokens" | "aborted" | "other";

export type StreamEvent =
  | { type: "text"; text: string }
  | { type: "thinking"; text: string }
  | { type: "tool_call"; call: ToolCall }
  /**
   * What the engine says while it works, when it says (llama.cpp): how far it has read the prompt (`reading`: tokens
   * read so far, its cache included, of `total`) and how much it has written (`written` tokens in `writeMs`).
   */
  | { type: "engine"; reading?: { processed: number; total: number; cached: number; ms: number }; written?: { tokens: number; ms: number } }
  | { type: "done"; stopReason: StopReason; usage?: Usage };

export interface ModelInfo {
  id: string;
  contextWindow?: number;
  parameterCount?: number;
  supportsTools?: boolean;
  supportsVision?: boolean;
  /** The model can think before answering (so a thinking level means something). */
  supportsThinking?: boolean;
  /** The thinking levels its engine reports the model takes, lowest first. Undefined when the engine hasn't said. */
  thinkingLevels?: string[];
  /**
   * True when thinkingLevels are only those the engine takes for every model (llama.cpp's "none"), the model's own
   * not known yet (llama.cpp works them out from its template when it loads it).
   */
  thinkingLevelsPartial?: boolean;
}

export interface Provider {
  readonly id: string;
  /** Sends a model its own thinking from earlier in the turn (which a new user message would make its template drop). */
  readonly returnsThinking?: boolean;
  /** Images in tool results reach the model. */
  readonly seesToolImages?: boolean;
  chat(req: ChatRequest): AsyncIterable<StreamEvent>;
  /**
   * How likely the model is to answer with each of `labels` (single letters) first, from the likelihoods the engine
   * reports; undefined when it reports none. For quick judgments (research's System 1, see research/decide.ts).
   */
  choose?(req: { model: string; messages: Message[]; labels: string[]; signal?: AbortSignal }): Promise<Record<string, number> | undefined>;
  listModels(): Promise<ModelInfo[]>;
  /** Facts about one model, when the engine can report them. */
  describe?(model: string): Promise<ModelInfo>;
  /** Embedding vectors for texts, when the engine serves embedding models. */
  embed?(model: string, texts: string[], signal?: AbortSignal): Promise<number[][]>;
  /**
   * Unload every model the engine holds in memory except `keep` (all of them without it); returns their names.
   * For engines on the user's own computer that report what is loaded (Ollama, llama-server's router, so Apollo).
   */
  unloadOthers?(keep?: string): Promise<string[]>;
}

export class ProviderError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "ProviderError";
  }
}

let callCounter = 0;
export function newCallId(): string {
  callCounter += 1;
  return `call_${Date.now().toString(36)}_${callCounter}`;
}

/** Parse tool-call arguments, keeping the error instead of throwing so the model can be told. */
export function parseArgs(raw: string | undefined): { args: Record<string, unknown>; parseError?: string } {
  if (raw === undefined || raw.trim() === "") return { args: {} };
  try {
    const value: unknown = JSON.parse(raw);
    if (value && typeof value === "object" && !Array.isArray(value)) {
      return { args: value as Record<string, unknown> };
    }
    return { args: {}, parseError: "arguments must be a JSON object" };
  } catch (err) {
    return { args: {}, parseError: `arguments were not valid JSON: ${(err as Error).message}` };
  }
}

/**
 * Messages with one system message, first: what chat templates take (Qwen's, among others, refuse a system message
 * anywhere else). The system messages at the start (the prompt, summaries of earlier conversation) become one, in
 * order; one later on (a note for this point of the conversation) is said there as a user message.
 */
export function oneSystemFirst(messages: Message[]): Message[] {
  const lead: string[] = [];
  let i = 0;
  for (; i < messages.length && messages[i]!.role === "system"; i++) lead.push(messages[i]!.content);
  const rest = messages.slice(i).map((m): Message => (m.role === "system" ? { role: "user", content: m.content } : m));
  return lead.length ? [{ role: "system", content: lead.join("\n\n") }, ...rest] : rest;
}

