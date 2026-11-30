import type { AthenaConfig } from "@athena/core";

/**
 * The person's config as evals may use it: the same models and settings, but nothing that reaches past the sandbox.
 * Evals run in full-auto, and only shell commands are sandboxed: MCP servers would act on real things (a video
 * project that happens to be open), and hooks are the person's own scripts.
 */
export function evalConfig(config: AthenaConfig): AthenaConfig {
  return { ...config, mcpServers: {}, hooks: undefined };
}
