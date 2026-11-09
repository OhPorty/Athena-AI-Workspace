// One place that turns "a model name + a workspace" into a ready Agent, so the
// terminal app, the eval runner and (later) the server all set it up the same way.

import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildProfile, type ModelProfile } from "./adapt/profile.ts";
import { loadConfig, type AthenaConfig } from "./config.ts";
import { Agent } from "./loop/agent.ts";
import { buildSystemPrompt } from "./prompt/system.ts";
import { createProvider, resolveModel, type ModelInfo } from "./providers/index.ts";
import { coreTools, type PermissionRequest, type Tool } from "./tools/index.ts";

export interface CreateAgentOptions {
  /** "<provider>:<model>" */
  model: string;
  cwd: string;
  ask: (req: PermissionRequest) => Promise<boolean>;
  config?: AthenaConfig;
  tools?: Tool[];
  /** Defaults to a fresh folder under the system temp folder. */
  scratchDir?: string;
  wrapShell?: (argv: string[]) => string[];
}

export interface AgentSession {
  agent: Agent;
  profile: ModelProfile;
  providerName: string;
  model: string;
  scratchDir: string;
}

export async function createAgent(opts: CreateAgentOptions): Promise<AgentSession> {
  const config = opts.config ?? (await loadConfig());
  const { providerName, model } = resolveModel(opts.model, config.providers);
  const providerCfg = config.providers[providerName];
  if (!providerCfg) throw new Error(`Unknown provider "${providerName}"`);
  const provider = createProvider(providerName, providerCfg);
  const spec = `${providerName}:${model}`;
  const override = config.models?.[spec] ?? config.models?.[opts.model] ?? {};
  const info: ModelInfo = (await provider.describe?.(model).catch(() => undefined)) ?? { id: model };
  const profile = buildProfile(providerName, info, override);
  const scratchDir = opts.scratchDir ?? (await fs.mkdtemp(path.join(os.tmpdir(), "athena-scratch-")));
  await fs.mkdir(scratchDir, { recursive: true });

  const agent = new Agent({
    provider,
    model,
    tools: opts.tools ?? coreTools,
    cwd: opts.cwd,
    profile,
    scratchDir,
    contextWindow: override.contextWindow ?? config.contextWindow,
    temperature: override.temperature,
    wrapShell: opts.wrapShell,
    systemPrompt: await buildSystemPrompt({ cwd: opts.cwd, model: spec, scratchDir }),
    ask: opts.ask,
  });
  return { agent, profile, providerName, model, scratchDir };
}
