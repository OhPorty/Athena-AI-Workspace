// What research needs from the outside world: the research model, web search,
// page reading, and (when the local Ollama has them) an embedding model for
// relevance and System 1, a small decision model, for the yes/no checks.

import type { AthenaConfig } from "../config.ts";
import type { Provider } from "../providers/types.ts";
import { fetchPage } from "../tools/web.ts";
import type { Decision, ResearchDeps, ResearchRun } from "./pipeline.ts";

export interface ResearchSettings {
  /** Embedding model on the local Ollama (default embeddinggemma). Without it, word overlap is used. */
  embedModel?: string;
  /** The decision model on the local Ollama (default tev1:0.8b). Without it, the research model judges. */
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
  const embedModel = settings.embedModel ?? "embeddinggemma";
  const system1Model = settings.system1Model ?? "tev1:0.8b";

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

  if (base && (await available(`embed:${base}:${embedModel}`, async () => (await fetch(`${base}/api/embed`, { method: "POST", body: JSON.stringify({ model: embedModel, input: ["probe"] }), signal: AbortSignal.timeout(60_000) })).ok))) {
    deps.embed = async (texts) => {
      if (!texts.length) return [];
      const res = await fetch(`${base}/api/embed`, { method: "POST", body: JSON.stringify({ model: embedModel, input: texts.map((t) => t.slice(0, 6000)) }), signal });
      if (!res.ok) throw new Error(`Embedding failed: ${res.status}`);
      const vectors = ((await res.json()) as { embeddings: number[][] }).embeddings;
      return vectors.map((v) => {
        const len = Math.hypot(...v) || 1;
        return v.map((x) => x / len);
      });
    };
  }
  const decide = async (state: Record<string, string>, questions: Record<string, unknown>) => {
    const res = await fetch(`${base}/v1/systemone`, { method: "POST", body: JSON.stringify({ model: system1Model, state, questions }), signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(120_000)]) : AbortSignal.timeout(120_000) });
    if (!res.ok) throw new Error(`System 1 answered ${res.status}`);
    return ((await res.json()) as { answers: Record<string, Decision> }).answers;
  };
  if (
    base &&
    (await available(`s1:${base}:${system1Model}`, async () => {
      await decide({ a: "x" }, { q: { type: "noul", instructions: "Is `a` the letter x?", criteria: { true: "yes", false: "no" } } });
      return true;
    }))
  ) {
    deps.decide = decide;
  }
  return deps;
}
