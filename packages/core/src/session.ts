// One place that turns "a model name + a workspace" into a ready Agent, so the
// terminal app, the eval runner and (later) the server all set it up the same way.

import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildProfile, type ModelProfile } from "./adapt/profile.ts";
import { CONFIG_DIR, loadConfig, type AthenaConfig } from "./config.ts";
import { Agent } from "./loop/agent.ts";
import { ConversationMemory, POLICIES } from "./memory/memory.ts";
import { MemoryStore, type SessionInfo } from "./memory/store.ts";
import { modelSummarizer } from "./memory/summarize.ts";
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
  /** Continue a session: its id, or "latest" for this workspace's most recent one. */
  resume?: string;
  /** Override the conversation database path (evals use a private one). */
  dbPath?: string;
}

export interface AgentSession {
  agent: Agent;
  profile: ModelProfile;
  providerName: string;
  model: string;
  scratchDir: string;
  session: SessionInfo;
  contextWindow: number;
  resumed: boolean;
}

const stores = new Map<string, MemoryStore>();
function openStore(file: string): MemoryStore {
  let store = stores.get(file);
  if (!store) {
    store = new MemoryStore(file);
    stores.set(file, store);
  }
  return store;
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

  // Ollama reports a model's trained maximum, not what it runs with; Athena sets that itself (32k by default).
  const contextWindow =
    override.contextWindow ?? config.contextWindow ?? (providerCfg.type === "ollama" ? undefined : info.contextWindow) ?? 32768;

  const store = openStore(opts.dbPath ?? config.dbPath ?? path.join(CONFIG_DIR, "athena.db"));
  let session: SessionInfo | undefined;
  if (opts.resume) {
    session = opts.resume === "latest" ? store.latestSession(opts.cwd) : store.getSession(opts.resume);
    if (!session) throw new Error(opts.resume === "latest" ? "No earlier conversation in this workspace." : `No session ${opts.resume}.`);
  }
  const resumed = !!session;
  session ??= store.createSession(opts.cwd, spec);

  const systemPrompt = await buildSystemPrompt({ cwd: opts.cwd, model: spec, scratchDir });
  const memory = new ConversationMemory({ systemPrompt, policy: POLICIES[profile.tier], contextWindow, store, sessionId: session.id });

  // Summaries come from the model in use unless config names another.
  let summarizer = modelSummarizer(provider, model, contextWindow);
  if (config.summarizer) {
    const s = resolveModel(config.summarizer, config.providers);
    const cfg = config.providers[s.providerName];
    if (cfg) summarizer = modelSummarizer(createProvider(s.providerName, cfg), s.model);
  }

  const agent = new Agent({
    provider,
    model,
    tools: opts.tools ?? coreTools,
    cwd: opts.cwd,
    profile,
    scratchDir,
    memory,
    summarizer,
    contextWindow,
    temperature: override.temperature,
    wrapShell: opts.wrapShell,
    systemPrompt,
    ask: opts.ask,
  });
  return { agent, profile, providerName, model, scratchDir, session, contextWindow, resumed };
}
