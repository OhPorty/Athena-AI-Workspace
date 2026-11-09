import { AnthropicProvider } from "./anthropic.ts";
import { GeminiProvider } from "./gemini.ts";
import { OllamaProvider } from "./ollama.ts";
import { OpenAICompatProvider } from "./openai.ts";
import type { Provider } from "./types.ts";

export * from "./types.ts";
export { AnthropicProvider, GeminiProvider, OllamaProvider, OpenAICompatProvider };

export type ProviderConfig =
  | { type: "ollama"; baseUrl?: string }
  | { type: "openai-compat"; baseUrl: string; apiKey?: string; apiKeyEnv?: string }
  | { type: "anthropic"; apiKey?: string; apiKeyEnv?: string; baseUrl?: string }
  | { type: "gemini"; apiKey?: string; apiKeyEnv?: string; baseUrl?: string };

/** Built in, so a fresh install works with a local Ollama and no config. */
export const DEFAULT_PROVIDERS: Record<string, ProviderConfig> = {
  ollama: { type: "ollama" },
  anthropic: { type: "anthropic", apiKeyEnv: "ANTHROPIC_API_KEY" },
  gemini: { type: "gemini", apiKeyEnv: "GEMINI_API_KEY" },
  openrouter: { type: "openai-compat", baseUrl: "https://openrouter.ai/api/v1", apiKeyEnv: "OPENROUTER_API_KEY" },
};

function key(cfg: { apiKey?: string; apiKeyEnv?: string }, name: string): string {
  const k = cfg.apiKey ?? (cfg.apiKeyEnv ? process.env[cfg.apiKeyEnv] : undefined);
  if (!k) throw new Error(`provider "${name}" needs an API key${cfg.apiKeyEnv ? ` (set ${cfg.apiKeyEnv})` : ""}`);
  return k;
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
      });
    case "anthropic":
      return new AnthropicProvider({ apiKey: key(cfg, name), baseUrl: cfg.baseUrl });
    case "gemini":
      return new GeminiProvider({ apiKey: key(cfg, name), baseUrl: cfg.baseUrl });
  }
}

/**
 * A model is named "<provider>:<model>", e.g. "ollama:qwen3.5:4b" or
 * "anthropic:claude-opus-5-5". Without a known provider prefix it means Ollama.
 */
export function resolveModel(spec: string, providers: Record<string, ProviderConfig>): { providerName: string; model: string } {
  const idx = spec.indexOf(":");
  if (idx > 0) {
    const prefix = spec.slice(0, idx);
    if (prefix in providers) return { providerName: prefix, model: spec.slice(idx + 1) };
  }
  return { providerName: "ollama", model: spec };
}
