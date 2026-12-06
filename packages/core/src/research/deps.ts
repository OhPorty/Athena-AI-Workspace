// What research needs from the outside world: the research model, web search,
// page reading, an embedding model for relevance when one is available (on any
// engine that serves embeddings), and System 1, a small decision model for the
// quick judgments, on any engine (see decide.ts).

import type { AthenaConfig } from "../config.ts";
import { createProvider, resolveModel } from "../providers/index.ts";
import type { Provider } from "../providers/types.ts";
import { fetchPage } from "../tools/web.ts";
import { decideWithChat, type Question } from "./decide.ts";
import type { Decision, ResearchDeps, ResearchRun } from "./pipeline.ts";

export interface ResearchSettings {
  /**
   * Embedding model, named like any model: "ollama:embeddinggemma" (the default when an Ollama is configured),
   * "llamacpp:nomic-embed-text" (an OpenAI-compatible engine serving /v1/embeddings), "gemini:text-embedding-004".
   * Without one, word overlap is used.
   */
  embedModel?: string;
  /**
   * The decision model, named like any model ("Apollo:prism-ml/Ternary-Bonsai-2-4B-gguf:Q2_0", "ollama:tev1:0.8b"),
   * on any engine. Default: Ollama's tev1:0.8b when an Ollama has it. Without one, the research model judges.
   */
  system1Model?: string;
  /** Run research from conversations in the background instead of as part of the reply. Default false. */
  inBackground?: boolean;
}

const PROBE_TTL = 60_000;
const probes = new Map<string, { at: number; ok: boolean }>();

function ollamaBase(config: AthenaConfig): string | undefined {
  const o = Object.values(config.providers ?? {}).find((p) => p.type === "ollama") as { baseUrl?: string } | undefined;
  if (!o) return undefined;
  return (o.baseUrl ?? "http://127.0.0.1:11434").replace(/\/$/, "");
}

async function available(key: string, probe: () => Promise<boolean>): Promise<boolean> {
  const p = probes.get(key);
  if (p && Date.now() - p.at < PROBE_TTL) return p.ok;
  const ok = await probe().catch(() => false);
  probes.set(key, { at: Date.now(), ok });
  return ok;
}

/** The engine and model for embeddings, if that engine can embed. */
async function embeddingEngine(config: AthenaConfig, spec: string): Promise<{ provider: Provider; model: string } | undefined> {
  const { providerName, model } = await resolveModel(spec, config.providers).catch(() => ({ providerName: "", model: "" }));
  const cfg = config.providers[providerName];
  if (!cfg) return undefined;
  try {
    const provider = createProvider(providerName, cfg);
    return provider.embed ? { provider, model } : undefined;
  } catch {
    return undefined; // e.g. a hosted engine without its API key
  }
}

export async function researchDeps(opts: {
  config: AthenaConfig;
  provider: Provider;
  model: string;
  contextWindow?: number;
  progress: (run: ResearchRun) => void;
  signal?: AbortSignal;
}): Promise<ResearchDeps> {
  const { config, provider, model, signal } = opts;
  const settings: ResearchSettings = (config as AthenaConfig & { research?: ResearchSettings }).research ?? {};
  const searchUrl = config.search?.url?.replace(/\/$/, "");
  const base = ollamaBase(config);
  const embedSpec = settings.embedModel ?? (base ? "ollama:embeddinggemma" : undefined);
  const system1Spec = settings.system1Model ?? (base ? "ollama:tev1:0.8b" : undefined);

  const deps: ResearchDeps = {
    signal,
    progress: opts.progress,
    async complete(prompt, o = {}) {
      let text = "";
      const messages = [...(o.system ? [{ role: "system" as const, content: o.system }] : []), { role: "user" as const, content: prompt }];
      for await (const ev of provider.chat({ model, messages, contextWindow: opts.contextWindow, maxOutputTokens: o.maxTokens ?? 800, temperature: 0.2, thinking: "off", signal })) {
        if (ev.type === "text") text += ev.text;
      }
      return text.trim();
    },
    async search(query, limit) {
      if (!searchUrl) throw new Error('No search engine is set up ("search": { "url": … } in ~/.athena/config.json), so there is nowhere to research from.');
      const res = await fetch(`${searchUrl}/search?${new URLSearchParams({ q: query, format: "json" })}`, { signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(20_000)]) : AbortSignal.timeout(20_000) });
      if (!res.ok) throw new Error(`The search engine answered ${res.status}.`);
      const results = ((await res.json()) as { results?: { url?: string; title?: string }[] }).results ?? [];
      return results
        .filter((r) => /^https?:\/\//i.test(String(r.url ?? "")))
        .slice(0, limit)
        .map((r) => ({ url: r.url!, title: r.title ?? "" }));
    },
    async fetchText(url) {
      try {
        // Research never reads addresses on this computer or the local network.
        const page = await fetchPage(url, { ask: async () => false, signal }, new Set(), false);
        return { text: page.text, partly: page.text.length >= 60_000 };
      } catch (e) {
        return { text: "", partly: false, error: (e as Error).message };
      }
    },
  };

  const embedder = embedSpec ? await embeddingEngine(config, embedSpec) : undefined;
  if (embedder && (await available(`embed:${embedSpec}`, async () => (await embedder.provider.embed!(embedder.model, ["probe"], AbortSignal.timeout(60_000))).length === 1))) {
    deps.embed = async (texts) => {
      if (!texts.length) return [];
      const vectors = await embedder.provider.embed!(embedder.model, texts.map((t) => t.slice(0, 6000)), signal);
      return vectors.map((v) => {
        const len = Math.hypot(...v) || 1;
        return v.map((x) => x / len);
      });
    };
  }
  const decide = system1Spec ? await system1(config, system1Spec, signal) : undefined;
  if (
    decide &&
    (await available(`s1:${system1Spec}`, async () => {
      const r = await decide({ a: "x" }, { q: { type: "noul", instructions: "Is `a` the letter x?", criteria: { true: "yes", false: "no" } } });
      return typeof r.q?.noul === "number";
    }))
  ) {
    deps.decide = decide;
  }
  return deps;
}

/**
 * System 1 for a model on any engine: a decision model on Ollama answers through Ollama's own decision endpoint
 * (/v1/systemone, what models like tev1 are made for), with lettered options asked of the model otherwise.
 */
async function system1(config: AthenaConfig, spec: string, signal?: AbortSignal): Promise<ResearchDeps["decide"]> {
  const { providerName, model } = await resolveModel(spec, config.providers).catch(() => ({ providerName: "", model: "" }));
  const cfg = config.providers[providerName];
  if (!cfg) return undefined;
  let provider: Provider;
  try {
    provider = createProvider(providerName, cfg);
  } catch {
    return undefined; // e.g. a hosted engine without its API key
  }
  const within = () => (signal ? AbortSignal.any([signal, AbortSignal.timeout(120_000)]) : AbortSignal.timeout(120_000));
  const viaChat = (state: Record<string, string>, questions: Record<string, unknown>) => decideWithChat(provider, model, state, questions as Record<string, Question>, within());
  if (cfg.type !== "ollama") return viaChat;
  const base = (cfg.baseUrl ?? "http://127.0.0.1:11434").replace(/\/$/, "");
  let native: boolean | undefined;
  return async (state, questions) => {
    if (native !== false) {
      const res = await fetch(`${base}/v1/systemone`, { method: "POST", body: JSON.stringify({ model, state, questions }), signal: within() }).catch(() => undefined);
      if (res?.ok) {
        native = true;
        return ((await res.json()) as { answers: Record<string, Decision> }).answers;
      }
      // Not a decision model (or an Ollama without the endpoint): ask it as a chat model from now on.
      if (native === undefined) native = false;
      else throw new Error(`System 1 answered ${res?.status ?? "nothing"}`);
    }
    return viaChat(state, questions);
  };
}
