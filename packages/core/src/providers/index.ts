import { AnthropicProvider } from "./anthropic.ts";
import { GeminiProvider } from "./gemini.ts";
import { OllamaProvider } from "./ollama.ts";
import { OpenAICompatProvider } from "./openai.ts";
import type { Provider } from "./types.ts";

export * from "./types.ts";
export { AnthropicProvider, GeminiProvider, OllamaProvider, OpenAICompatProvider };

export type ProviderConfig =
  | { type: "ollama"; baseUrl?: string }
  | {
      type: "openai-compat";
      baseUrl: string;
      apiKey?: string;
      apiKeyEnv?: string;
      /** Where the server takes the window a model loads with (Apollo: http://127.0.0.1:11436); Athena then sets it. */
      loadUrl?: string;
    }
  | { type: "anthropic"; apiKey?: string; apiKeyEnv?: string; baseUrl?: string }
  | { type: "gemini"; apiKey?: string; apiKeyEnv?: string; baseUrl?: string };

function key(cfg: { apiKey?: string; apiKeyEnv?: string }, name: string): string {
  const k = cfg.apiKey ?? (cfg.apiKeyEnv ? process.env[cfg.apiKeyEnv] : undefined);
  if (!k) throw new Error(`provider "${name}" needs an API key${cfg.apiKeyEnv ? ` (set ${cfg.apiKeyEnv})` : ""}`);
  return k;
}

/**
 * An engine running on the person's own computers: Ollama, or an OpenAI-compatible server on this computer or the
 * local network (llama.cpp, Apollo, LM Studio, vLLM), not a hosted service.
 */
export function isLocalEngine(cfg: ProviderConfig): boolean {
  if (cfg.type === "ollama") return true;
  if (cfg.type !== "openai-compat") return false;
  let host: string;
  try {
    host = new URL(cfg.baseUrl).hostname.replace(/^\[|\]$/g, "");
  } catch {
    return false;
  }
  return (
    host === "localhost" || host.endsWith(".local") || host === "::1" || /^127\./.test(host) || /^10\./.test(host) || /^192\.168\./.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host) || /^f[cd][0-9a-f]{2}:/i.test(host) || !host.includes(".")
  );
}

export function createProvider(name: string, cfg: ProviderConfig): Provider {
  switch (cfg.type) {
    case "ollama":
      return new OllamaProvider({ baseUrl: cfg.baseUrl });
    case "openai-compat":
      return new OpenAICompatProvider({
        id: name,
        baseUrl: cfg.baseUrl,
        apiKey: cfg.apiKey ?? (cfg.apiKeyEnv ? process.env[cfg.apiKeyEnv] : undefined),
        loadUrl: cfg.loadUrl,
      });
    case "anthropic":
      return new AnthropicProvider({ apiKey: key(cfg, name), baseUrl: cfg.baseUrl });
    case "gemini":
      return new GeminiProvider({ apiKey: key(cfg, name), baseUrl: cfg.baseUrl });
  }
}

/**
 * A model is named "<provider>:<model>", e.g. "Apollo:unsloth/Qwen4-35B-A3B-GGUF:Q4_K_M" or "anthropic:claude-opus-5-5".
 * A name without a configured provider in front means the engine that has that model: each configured engine is
 * asked for its models, and the name must be on exactly one of them.
 */
export async function resolveModel(spec: string, providers: Record<string, ProviderConfig>): Promise<{ providerName: string; model: string }> {
  const idx = spec.indexOf(":");
  if (idx > 0) {
    const prefix = spec.slice(0, idx);
    if (prefix in providers) return { providerName: prefix, model: spec.slice(idx + 1) };
  }
  const has = async (name: string, cfg: ProviderConfig) => {
    try {
      const models = await createProvider(name, cfg).listModels();
      // Ollama lists "qwen3.5:latest" for what is asked for as "qwen3.5".
      return models.some((m) => m.id === spec || m.id === `${spec}:latest`);
    } catch {
      return false; // not running, or a hosted engine without its key
    }
  };
  const entries = Object.entries(providers);
  const found = (await Promise.all(entries.map(async ([name, cfg]) => ((await has(name, cfg)) ? name : undefined)))).filter((n) => n !== undefined);
  if (found.length === 1) return { providerName: found[0]!, model: spec };
  if (found.length > 1) throw new Error(`"${spec}" is on more than one engine (${found.join(", ")}): name one, e.g. "${found[0]}:${spec}".`);
  if (!entries.length) throw new Error(`No engine is set up yet: add one (Settings, Models) to use "${spec}".`);
  throw new Error(`No running engine has a model "${spec}". Name its engine in front, e.g. "${entries[0]![0]}:${spec}".`);
}
