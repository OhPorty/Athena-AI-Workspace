// OpenAI-compatible chat completions: llama.cpp (llama-server), Strata, LM
// Studio, vLLM, OpenRouter, and anything else that speaks /v1/chat/completions.

import { getJson, postJson, sseData, postStream } from "./http.ts";
import type { ChatRequest, Message, ModelInfo, Provider, StopReason, StreamEvent, Usage } from "./types.ts";
import { ProviderError, thinkingOff } from "./types.ts";
import { newCallId, oneSystemFirst, parseArgs } from "./types.ts";

export interface OpenAICompatOptions {
  id?: string;
  /** Base URL including the /v1 suffix, e.g. http://localhost:8080/v1 */
  baseUrl: string;
  apiKey?: string;
  headers?: Record<string, string>;
  /**
   * Apollo's address for apps (http://127.0.0.1:11436): where the server takes the window a model loads with (POST
   * /window; llama-server sets a model's window when it loads it), and where it reports each model's thinking levels,
   * read from its chat template when it was pulled (GET /models), so they're known without loading it.
   */
  loadUrl?: string;
}

interface Delta {
  content?: string | null;
  reasoning_content?: string | null;
  reasoning?: string | null;
  tool_calls?: { index: number; id?: string; function?: { name?: string; arguments?: string } }[];
}

interface Chunk {
  choices?: { delta?: Delta; finish_reason?: string | null }[];
  usage?: { prompt_tokens?: number; completion_tokens?: number; prompt_tokens_details?: { cached_tokens?: number } };
  /** llama.cpp and Strata. */
  timings?: { cache_n?: number; prompt_ms?: number; predicted_n?: number; predicted_ms?: number };
  /** llama.cpp, with return_progress: how far it has read the prompt (processed counts its cache in). */
  prompt_progress?: { total?: number; cache?: number; processed?: number; time_ms?: number };
  error?: { message?: string };
}

export class OpenAICompatProvider implements Provider {
  readonly id: string;
  readonly returnsThinking = true;
  /** Tool results are text only here, so their pictures follow them in a message of their own (see withToolImages). */
  readonly seesToolImages = true;
  private baseUrl: string;
  private headers: Record<string, string>;
  private noThinkingFields = new Set<string>();
  /** Models whose server refused top_k, min_p or repeat_penalty: they go without them from then on. */
  private noExtraSampling = new Set<string>();
  /** Models whose server refused return_progress or timings_per_token (see PROGRESS_FIELDS). */
  private noProgress = new Set<string>();
  /**
   * The field each model's thinking arrived in. Thinking from earlier in the turn goes back in the same field,
   * so a server only ever gets a field it uses itself (null: it refused even that).
   */
  private thinkingField = new Map<string, "reasoning_content" | "reasoning" | null>();
  /** Athena sets each model's window here (see OpenAICompatOptions.loadUrl). */
  readonly loadUrl?: string;
  /** The reasoning_effort levels a model's template takes, once the server has said (Qwen4: low, high, xhigh). */
  private effortLevels = new Map<string, string[]>();
  /** The window each model was last set to, so it's asked for only when it changes. */
  private windowSet = new Map<string, number>();
  /** Apollo's report of its models' thinking levels, and when it was read (see reportedLevels). */
  private levelsReport?: { at: number; levels?: Map<string, string[]> };

  constructor(opts: OpenAICompatOptions) {
    this.id = opts.id ?? "openai-compat";
    this.loadUrl = opts.loadUrl?.replace(/\/$/, "");
    this.baseUrl = opts.baseUrl.replace(/\/$/, "");
    this.headers = { ...(opts.apiKey ? { authorization: `Bearer ${opts.apiKey}` } : {}), ...opts.headers };
  }

  /** Have the server run `model` with a window of `tokens` from its next load (it reloads the model if needed). */
  async setWindow(model: string, tokens: number, signal?: AbortSignal): Promise<void> {
    if (!this.loadUrl || this.windowSet.get(model) === tokens) return;
    const res = await fetch(`${this.loadUrl}/window`, {
      method: "POST",
      // The same key as the model server's: Apollo checks it here too once other computers can reach it.
      headers: { "content-type": "application/json", ...this.headers },
      body: JSON.stringify({ model, ctx: tokens }),
      signal: signal ?? AbortSignal.timeout(120_000),
    }).catch((e: Error) => {
      throw new ProviderError(`${this.id}: couldn't set ${model}'s window at ${this.loadUrl} (${e.message})`);
    });
    if (!res.ok) {
      const msg = ((await res.json().catch(() => undefined)) as { error?: { message?: string } } | undefined)?.error?.message ?? res.statusText;
      throw new ProviderError(`${this.id}: couldn't set ${model}'s window to ${tokens} tokens: ${msg}`, res.status);
    }
    this.windowSet.set(model, tokens);
  }

  async choose(req: { model: string; messages: Message[]; labels: string[]; signal?: AbortSignal }): Promise<Record<string, number> | undefined> {
    const body = {
      model: req.model,
      messages: withToolImages(oneSystemFirst(req.messages), (m) => toOpenAIMessage(m, null)),
      max_tokens: 1,
      temperature: 0,
      logprobs: true,
      top_logprobs: 20,
      ...(this.noThinkingFields.has(req.model) ? {} : { chat_template_kwargs: { enable_thinking: false } }),
    };
    const res = await fetch(`${this.baseUrl}/chat/completions`, { method: "POST", headers: { "content-type": "application/json", ...this.headers }, body: JSON.stringify(body), signal: req.signal ?? AbortSignal.timeout(120_000) });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      // A server that refuses the template switch gets the question again without it (and never again).
      if (!this.noThinkingFields.has(req.model) && /chat_template|unrecognized|extra|unsupported/i.test(text)) {
        this.noThinkingFields.add(req.model);
        return this.choose(req);
      }
      return undefined;
    }
    type Top = { token: string; logprob: number };
    const data = (await res.json().catch(() => undefined)) as { choices?: { logprobs?: { content?: (Top & { top_logprobs?: Top[] })[] } }[] } | undefined;
    const first = data?.choices?.[0]?.logprobs?.content?.[0];
    if (!first) return undefined;
    const out: Record<string, number> = {};
    for (const c of first.top_logprobs?.length ? first.top_logprobs : [first]) {
      const t = c.token.trim().replace(/[.):]$/, "").toUpperCase();
      if (req.labels.includes(t)) out[t] = (out[t] ?? 0) + Math.exp(c.logprob);
    }
    return out;
  }

  async *chat(req: ChatRequest): AsyncIterable<StreamEvent> {
    if (this.loadUrl && req.contextWindow) await this.setWindow(req.model, req.contextWindow, req.signal);
    const body = {
      model: req.model,
      stream: true,
      stream_options: { include_usage: true },
      // Until the server shows its own field, thinking goes back as reasoning_content (llama.cpp, vLLM); a server that
      // refuses it gets the request again without, below.
      messages: withToolImages(oneSystemFirst(req.messages), (m) => toOpenAIMessage(m, thinkingOff(req.thinking) ? null : this.thinkingField.has(req.model) ? this.thinkingField.get(req.model) : "reasoning_content")),
      tools: req.tools?.length
        ? req.tools.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.parameters } }))
        : undefined,
      ...samplingFields(req, !this.noExtraSampling.has(req.model)),
      ...(req.maxOutputTokens !== undefined ? { max_tokens: req.maxOutputTokens } : {}),
      ...(this.noProgress.has(req.model) ? {} : PROGRESS_FIELDS),
      ...(this.noThinkingFields.has(req.model) ? {} : thinkingFields(req.thinking, this.effortLevels.get(req.model))),
    };
    let stream: ReadableStream<Uint8Array>;
    const sentThinking = body.messages.some((m) => "reasoning_content" in m || "reasoning" in m);
    try {
      stream = await postStream(`${this.baseUrl}/chat/completions`, body, this.headers, req.signal);
    } catch (err) {
      // A server that doesn't take top_k, min_p or repeat_penalty (hosted ones refuse them by name) gets the request
      // again without them, and never again; local engines (llama.cpp, vLLM) take them.
      if (!this.noExtraSampling.has(req.model) && EXTRA_SAMPLING.some((f) => f in body) && err instanceof ProviderError && (err.status === 400 || err.status === 422) && /top_k|min_p|repeat_penalty/i.test(err.message)) {
        this.noExtraSampling.add(req.model);
        yield* this.chat(req);
        return;
      }
      if (!this.noProgress.has(req.model) && err instanceof ProviderError && (err.status === 400 || err.status === 422) && /return_progress|timings_per_token/i.test(err.message)) {
        this.noProgress.add(req.model);
        yield* this.chat(req);
        return;
      }
      // A template that takes other thinking levels than asked says which: the request goes again with the closest
      // one (before the checks below, which would take this for a refusal of thinking itself).
      const levels = err instanceof ProviderError && (err.status === 400 || err.status === 422) ? supportedEffortLevels(err.message) : undefined;
      if (levels && !this.effortLevels.has(req.model)) {
        this.effortLevels.set(req.model, withNone(levels));
        yield* this.chat(req);
        return;
      }
      // A server that won't take its model's thinking back gets the request again without it (and never again).
      if (sentThinking && err instanceof ProviderError && (err.status === 400 || err.status === 422) && /reasoning|unrecognized|unknown|additional propert|not permitted|extra/i.test(err.message)) {
        this.thinkingField.set(req.model, null);
        yield* this.chat(req);
        return;
      }
      // A server that refuses the thinking fields gets the request again without them (and never again).
      if (req.thinking && !this.noThinkingFields.has(req.model) && /reasoning|chat_template|unrecognized|unsupported|extra/i.test((err as Error).message)) {
        this.noThinkingFields.add(req.model);
        const { reasoning_effort: _r, chat_template_kwargs: _c, ...plain } = body as Record<string, unknown>;
        stream = await postStream(`${this.baseUrl}/chat/completions`, plain, this.headers, req.signal);
      } else throw err;
    }

    const pending = new Map<number, { id?: string; name: string; args: string }>();
    let finish: string | null | undefined;
    let usage: Usage | undefined;
    let lastReading = 0;
    let lastWritten = 0;

    for await (const data of sseData(stream)) {
      if (data === "[DONE]") break;
      const chunk = JSON.parse(data) as Chunk;
      if (chunk.error) throw new Error(`provider: ${chunk.error.message ?? "unknown error"}`);
      if (chunk.usage) {
        usage = { ...usage, inputTokens: chunk.usage.prompt_tokens, outputTokens: chunk.usage.completion_tokens };
        const cached = chunk.usage.prompt_tokens_details?.cached_tokens;
        if (cached !== undefined) usage.cachedTokens = cached;
      }
      if (chunk.timings) {
        const t = chunk.timings;
        usage = { ...usage, promptMs: t.prompt_ms, outputMs: t.predicted_ms, ...(t.cache_n !== undefined ? { cachedTokens: t.cache_n } : {}) };
        // Sent with every token (timings_per_token): passed on a few times a second, which is all a person can read.
        const now = Date.now();
        if (t.predicted_n !== undefined && t.predicted_ms !== undefined && now - lastWritten >= ENGINE_EVERY_MS) {
          lastWritten = now;
          yield { type: "engine", written: { tokens: t.predicted_n, ms: t.predicted_ms } };
        }
      }
      const p = chunk.prompt_progress;
      if (p?.total && p.processed !== undefined) {
        const now = Date.now();
        if (now - lastReading >= ENGINE_EVERY_MS || p.processed >= p.total) {
          lastReading = now;
          yield { type: "engine", reading: { processed: p.processed, total: p.total, cached: p.cache ?? 0, ms: p.time_ms ?? 0 } };
        }
      }
      for (const choice of chunk.choices ?? []) {
        const d = choice.delta;
        const thinking = d?.reasoning_content ?? d?.reasoning;
        if (thinking) {
          if (!this.thinkingField.has(req.model)) this.thinkingField.set(req.model, d?.reasoning_content ? "reasoning_content" : "reasoning");
          yield { type: "thinking", text: thinking };
        }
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
    const res = await getJson<{ data: { id: string; owned_by?: string; context_length?: number; meta?: { n_ctx?: number; n_ctx_train?: number; n_params?: number } }[] }>(
      `${this.baseUrl}/models`,
      this.headers,
    );
    const reported = await this.reportedLevels();
    return res.data.map((m) => ({
      id: m.id,
      contextWindow: m.meta?.n_ctx ?? m.context_length ?? m.meta?.n_ctx_train,
      parameterCount: m.meta?.n_params,
      // As describe() has them: the template's levels where Apollo reports them, else llama.cpp's "none" alone.
      ...(reported?.has(m.id) ? { thinkingLevels: withNone(reported.get(m.id)!) } : m.owned_by === "llamacpp" ? { thinkingLevels: ["none"], thinkingLevelsPartial: true } : {}),
    }));
  }

  /**
   * The thinking levels Apollo reports for its models, as their chat templates name them (GET /models on its address
   * for apps); undefined without one, or when it doesn't answer. Asked again after a minute (a model pulled meanwhile).
   */
  private async reportedLevels(): Promise<Map<string, string[]> | undefined> {
    if (!this.loadUrl) return undefined;
    if (this.levelsReport && Date.now() - this.levelsReport.at < 60_000) return this.levelsReport.levels;
    const res = await getJson<{ models?: { id: string; thinking?: { values?: string[] } }[] }>(`${this.loadUrl}/models`, this.headers, 3000).catch(() => undefined);
    const levels = res?.models ? new Map(res.models.filter((m) => m.thinking?.values?.length).map((m) => [m.id, m.thinking!.values!])) : undefined;
    this.levelsReport = { at: Date.now(), levels };
    return levels;
  }

  /**
   * llama-server in router mode (Apollo's server) lists each model with its status and unloads one on
   * POST /models/unload. Other servers report no status, so nothing is unloaded there.
   */
  async unloadOthers(keep?: string): Promise<string[]> {
    const root = this.baseUrl.replace(/\/v1$/, "");
    const res = await getJson<{ data?: { id: string; status?: { value?: string } }[] }>(`${root}/models`, this.headers, 5000);
    const loaded = (Array.isArray(res.data) ? res.data : []).filter((m) => m.id !== keep && (m.status?.value === "loaded" || m.status?.value === "loading"));
    for (const m of loaded) await postJson(`${root}/models/unload`, { model: m.id }, this.headers, 30_000);
    return loaded.map((m) => m.id);
  }

  /**
   * Facts about one model, from whatever the server offers: /v1/models (llama.cpp, Strata, vLLM, OpenRouter), and
   * on llama.cpp and Strata /props, or on LM Studio /api/v0/models, for the window it actually runs with.
   * Everything is optional; a server that answers none of it is just a model of unknown size.
   */
  async describe(model: string): Promise<ModelInfo> {
    interface Listed {
      id: string;
      context_length?: number;
      max_model_len?: number;
      supported_parameters?: string[];
      architecture?: { input_modalities?: string[] };
      meta?: { n_ctx?: number; n_ctx_train?: number; n_params?: number };
      /** llama-server's router: whether the model is loaded. */
      status?: { value?: string };
      /** "llamacpp" for a model llama-server serves. */
      owned_by?: string;
    }
    interface Props {
      default_generation_settings?: { n_ctx?: number };
      modalities?: { vision?: boolean };
      chat_template_caps?: { supports_tools?: boolean; supports_tool_calls?: boolean; reasoning_effort_levels?: string[] };
    }
    const info: ModelInfo = { id: model, ...(this.effortLevels.has(model) ? { thinkingLevels: this.effortLevels.get(model) } : {}) };
    const get = <T>(url: string) => getJson<T>(url, this.headers, 2000).catch(() => undefined);
    const data = (await get<{ data?: Listed[] }>(`${this.baseUrl}/models`))?.data;
    const list = Array.isArray(data) ? data : [];
    // A server with one model answers to any name.
    const m = list.find((x) => x.id === model) ?? (list.length === 1 ? list[0] : undefined);
    info.parameterCount = m?.meta?.n_params;
    info.contextWindow = m?.meta?.n_ctx ?? m?.max_model_len ?? m?.context_length;
    // Where Athena sets the window, the model's own maximum is what counts, not what it happens to be loaded with.
    if (this.loadUrl) info.contextWindow = m?.context_length ?? m?.meta?.n_ctx_train ?? info.contextWindow;
    const modalities = m?.architecture?.input_modalities;
    if (modalities) info.supportsVision = modalities.includes("image");
    if (m?.supported_parameters?.includes("tools")) info.supportsTools = true;
    if (m?.supported_parameters?.includes("reasoning")) info.supportsThinking = true;
    // Hosted lists and vLLM have said it all; the rest is for servers running on someone's own computer.
    if (m?.max_model_len || m?.supported_parameters) return info;
    const root = this.baseUrl.replace(/\/v1$/, "");
    // The levels the model's chat template names, as Apollo read them when it was pulled: known loaded or not.
    const declared = (await this.reportedLevels())?.get(model);
    if (declared) info.thinkingLevels = withNone(declared);
    // The levels a llama.cpp model's template takes, which the server works out when it loads it: a router answers
    // for a model it has loaded (autoload=false: never loaded just to ask), a server with one model for that one.
    const levelsOf = (p: Props | undefined) => {
      const l = p?.chat_template_caps?.reasoning_effort_levels;
      return Array.isArray(l) ? withNone(l) : undefined;
    };
    if (!declared && (list.length > 1 || m?.status)) {
      const own = await get<Props>(`${root}/props?model=${encodeURIComponent(model)}&autoload=false`);
      info.thinkingLevels = levelsOf(own) ?? info.thinkingLevels;
    }
    const props = await get<Props>(`${root}/props`);
    if (!declared) info.thinkingLevels ??= levelsOf(props);
    // A model llama-server serves but hasn't loaded: its template's levels aren't known yet, "none" already is.
    if (!info.thinkingLevels && m?.owned_by === "llamacpp") {
      info.thinkingLevels = ["none"];
      info.thinkingLevelsPartial = true;
    }
    if (props?.default_generation_settings || props?.chat_template_caps) {
      if (!this.loadUrl) info.contextWindow = props.default_generation_settings?.n_ctx || info.contextWindow;
      if (props.modalities?.vision !== undefined) info.supportsVision = props.modalities.vision;
      // Only a yes counts: these servers also handle tools for templates that don't mention them.
      if (props.chat_template_caps?.supports_tool_calls || props.chat_template_caps?.supports_tools) info.supportsTools = true;
      return info;
    }
    const lm = (await get<{ data?: { id: string; type?: string; loaded_context_length?: number; capabilities?: string[] }[] }>(`${root}/api/v0/models`))?.data;
    const l = Array.isArray(lm) ? lm.find((x) => x.id === model) : undefined;
    if (l) {
      info.contextWindow = l.loaded_context_length ?? info.contextWindow;
      if (l.type) info.supportsVision = l.type === "vlm";
      if (l.capabilities?.includes("tool_use")) info.supportsTools = true;
    }
    return info;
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
/** reasoning_effort levels from least thinking to most, as servers and templates name them. */
const EFFORT_ORDER = ["none", "off", "minimal", "low", "medium", "high", "xhigh", "max"];

/**
 * The thinking fields for a level. With the levels the model's template takes known (`levels`), the closest it takes:
 * the next one up (a level asks for at least that much thinking), else the highest below; thinking off is
 * enable_thinking alone when the template has no level for it.
 */
export function thinkingFields(level: ChatRequest["thinking"], levels?: string[]): Record<string, unknown> {
  if (!level) return {};
  if (thinkingOff(level)) {
    const effort = level === "none" ? "none" : !levels ? "minimal" : ["minimal", "none", "off"].find((l) => levels.includes(l));
    return { chat_template_kwargs: { enable_thinking: false }, ...(effort ? { reasoning_effort: effort } : {}) };
  }
  let effort: string | undefined = level;
  if (levels && !levels.includes(level)) {
    const rank = (l: string) => EFFORT_ORDER.indexOf(l);
    const known = levels.filter((l) => rank(l) >= 0).sort((a, b) => rank(a) - rank(b));
    effort = known.find((l) => rank(l) >= rank(level)) ?? known[known.length - 1];
  }
  return { chat_template_kwargs: { enable_thinking: true }, ...(effort ? { reasoning_effort: effort } : {}) };
}

/**
 * llama.cpp's levels with "none" first where the template has no level of its own that turns thinking off: its server
 * turns thinking off for "none" with every template, so for any model it serves that is the way to turn it off.
 */
function withNone(levels: string[]): string[] {
  return levels.some((l) => thinkingOff(l)) ? levels : ["none", ...levels];
}

/** The levels a server says a model's template takes, from its refusal of another (llama.cpp: "supported levels: low, high, xhigh"). */
export function supportedEffortLevels(message: string): string[] | undefined {
  const m = /reasoning_effort[\s\S]{0,200}?supported levels?:\s*([a-z_]+(?:\s*,\s*[a-z_]+)*)/i.exec(message);
  return m ? m[1]!.split(",").map((l) => l.trim().toLowerCase()).filter(Boolean) : undefined;
}

/**
 * Asked of every server: llama.cpp then says how far it has read the prompt and how fast it writes, as it goes. Others
 * leave them be (vLLM, Ollama) or refuse them by name (then they're left out from then on).
 */
const PROGRESS_FIELDS = { return_progress: true, timings_per_token: true };
/** How often what the engine says is passed on. */
const ENGINE_EVERY_MS = 250;

/** Fields not every server of this kind knows: local engines take them, hosted ones may refuse them. */
const EXTRA_SAMPLING = ["top_k", "min_p", "repeat_penalty"];

/**
 * The sampling settings asked for. top_k, min_p and repeat_penalty go too unless the server refused them (`extra`):
 * left out, a local engine uses its own defaults (llama.cpp: min_p 0.05), not what the model's makers published.
 */
function samplingFields(req: ChatRequest, extra: boolean): Record<string, number> {
  const s = req.sampling ?? {};
  const all = {
    temperature: req.temperature ?? s.temperature,
    top_p: s.topP,
    presence_penalty: s.presencePenalty,
    ...(extra ? { top_k: s.topK, min_p: s.minP, repeat_penalty: s.repeatPenalty } : {}),
  };
  return Object.fromEntries(Object.entries(all).filter((e): e is [string, number] => e[1] !== undefined));
}

function mapFinish(finish: string | null | undefined, hadCalls: boolean): StopReason {
  if (hadCalls || finish === "tool_calls") return "tool_calls";
  if (finish === "length") return "max_tokens";
  if (finish === "stop" || finish == null) return "end";
  return "other";
}

/**
 * Messages in the OpenAI form, with the pictures tool results carry (what a page looks like, an image read) after them:
 * a tool message holds text only, and nothing may come between an assistant's calls and their results, so they go in
 * one user message after the last result of the group, saying which tool each came from.
 */
export function withToolImages(messages: Message[], convert: (m: Message) => Record<string, unknown>): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  let pending: { type: string; text?: string; image_url?: { url: string } }[] = [];
  const flush = () => {
    if (pending.length) out.push({ role: "user", content: pending });
    pending = [];
  };
  for (const m of messages) {
    if (m.role !== "tool") flush();
    out.push(convert(m));
    if (m.role !== "tool") continue;
    const images = m.images?.filter((im) => im.data) ?? [];
    if (images.length) {
      pending.push({ type: "text", text: `[The picture${images.length > 1 ? "s" : ""} from ${m.toolName}${images[0]?.name ? `: ${images.map((im) => im.name).filter(Boolean).join(", ")}` : ""}]` });
      for (const im of images) pending.push({ type: "image_url", image_url: { url: `data:${im.mediaType};base64,${im.data}` } });
    }
  }
  flush();
  return out;
}

function toOpenAIMessage(m: Message, thinkingField?: "reasoning_content" | "reasoning" | null): Record<string, unknown> {
  switch (m.role) {
    case "assistant":
      return {
        role: "assistant",
        content: m.content || (m.toolCalls?.length ? null : ""),
        ...(thinkingField && m.thinking ? { [thinkingField]: m.thinking } : {}),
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
