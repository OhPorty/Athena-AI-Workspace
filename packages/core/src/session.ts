// One place that turns "a model name + a workspace" into a ready Agent, so the
// terminal app, the eval runner and (later) the server all set it up the same way.

import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildProfile, type ModelProfile } from "./adapt/profile.ts";
import { CONFIG_DIR, loadConfig, type AthenaConfig } from "./config.ts";
import { Agent, type AgentEvent } from "./loop/agent.ts";
import { makeTaskTool, subScratch, type SubagentRun } from "./extensions/subagents.ts";
import { Hooks } from "./extensions/hooks.ts";
import { mcpTools, type McpStatus } from "./extensions/mcp.ts";
import { describeSkills, loadCommands, loadSkills, makeSkillTool, type SlashCommand } from "./extensions/skills.ts";
import { ConversationMemory, POLICIES } from "./memory/memory.ts";
import { Snapshots } from "./memory/snapshots.ts";
import { MemoryStore, workspaceHash, type SessionInfo } from "./memory/store.ts";
import { modelSummarizer } from "./memory/summarize.ts";
import { PERMISSION_MODES, type PermissionMode } from "./permissions/modes.ts";
import { buildSystemPrompt } from "./prompt/system.ts";
import { createProvider, OllamaProvider, resolveModel, type ModelInfo, type Provider } from "./providers/index.ts";
import { coreTools, type PermissionRequest, type PlanDecision, type Tool } from "./tools/index.ts";
import { makeWebTools } from "./tools/web.ts";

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
  /** Permission mode for this session. Default: a resumed session's own mode, else config defaultMode, else ask. */
  mode?: PermissionMode;
  approvePlan?: (plan: { summary: string; steps: string[] }) => Promise<PlanDecision>;
  /** Take undo snapshots (default true). */
  snapshots?: boolean;
  /** Use this provider instead of one built from config (tests, embedding). */
  provider?: Provider;
  /** Use this provider for subagents instead of one built from config (tests). */
  helperProvider?: Provider;
  /** Progress from inside subagents, for the UI. */
  onSubagentEvent?: (run: SubagentRun, event: AgentEvent) => void;
  /** The account a new session belongs to. */
  accountId?: string;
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
  setMode: (mode: PermissionMode) => void;
  /** Custom slash commands from .athena/commands and ~/.athena/commands. */
  commands: SlashCommand[];
  /** Each configured MCP server and whether it connected. */
  mcp: McpStatus[];
  /** Put the workspace back to before the latest turn that changed it. */
  undo: () => Promise<{ turn: number; restored: string[]; removed: string[] } | undefined>;
}

const stores = new Map<string, MemoryStore>();
/** One store per database file, shared by every session that uses it. */
export function openStore(file: string): MemoryStore {
  let store = stores.get(file);
  if (!store) {
    store = new MemoryStore(file);
    stores.set(file, store);
  }
  return store;
}

export function storePath(config: AthenaConfig, override?: string): string {
  return override ?? config.dbPath ?? path.join(CONFIG_DIR, "athena.db");
}

export async function createAgent(opts: CreateAgentOptions): Promise<AgentSession> {
  const config = opts.config ?? (await loadConfig());
  const { providerName, model } = resolveModel(opts.model, config.providers);
  const providerCfg = config.providers[providerName];
  if (!providerCfg) throw new Error(`Unknown provider "${providerName}"`);
  const provider = opts.provider ?? createProvider(providerName, providerCfg);
  const spec = `${providerName}:${model}`;
  const override = config.models?.[spec] ?? config.models?.[opts.model] ?? {};
  const info: ModelInfo = (await provider.describe?.(model).catch(() => undefined)) ?? { id: model };
  const profile = buildProfile(providerName, info, override);
  const scratchDir = opts.scratchDir ?? (await fs.mkdtemp(path.join(os.tmpdir(), "athena-scratch-")));
  await fs.mkdir(scratchDir, { recursive: true });

  // Ollama reports a model's trained maximum, not what it runs with; Athena sets that itself (32k by default).
  const contextWindow =
    override.contextWindow ?? config.contextWindow ?? (providerCfg.type === "ollama" ? undefined : info.contextWindow) ?? 32768;

  const store = openStore(storePath(config, opts.dbPath));
  let session: SessionInfo | undefined;
  if (opts.resume) {
    session = opts.resume === "latest" ? store.latestSession(opts.cwd) : store.getSession(opts.resume);
    if (!session) throw new Error(opts.resume === "latest" ? "No earlier conversation in this workspace." : `No session ${opts.resume}.`);
  }
  const resumed = !!session;
  session ??= store.createSession(opts.cwd, spec, opts.accountId);
  const mode: PermissionMode =
    opts.mode ?? (PERMISSION_MODES.includes(session.mode as PermissionMode) ? (session.mode as PermissionMode) : undefined) ?? config.defaultMode ?? "ask";
  store.setMode(session.id, mode);
  session.mode = mode;

  const mcp = await mcpTools(config.mcpServers);
  // Small models get the top pages read for them along with search results.
  const webTools = makeWebTools({ searchUrl: config.search?.url, autoRead: profile.tier === "small" ? 3 : 0 });
  const skills = await loadSkills(opts.cwd);
  const commands = await loadCommands(opts.cwd);
  const systemPrompt = await buildSystemPrompt({ cwd: opts.cwd, model: spec, scratchDir, extra: [describeSkills(skills)] });
  const memory = new ConversationMemory({ systemPrompt, policy: POLICIES[profile.tier], contextWindow, store, sessionId: session.id });

  // Summaries come from the model in use unless config names another.
  let summarizer = modelSummarizer(provider, model, contextWindow);
  if (config.summarizer) {
    const s = resolveModel(config.summarizer, config.providers);
    const cfg = config.providers[s.providerName];
    if (cfg) summarizer = modelSummarizer(createProvider(s.providerName, cfg), s.model);
  }

  // Subagents run on the helper model. When it's a different local model, the
  // main one is unloaded while the helper works, and the helper afterwards.
  const helper = resolveModel(config.subagentModel ?? spec, config.providers);
  const helperCfg = config.providers[helper.providerName];
  const helperProvider = opts.helperProvider ?? (helper.providerName === providerName && helper.model === model ? provider : helperCfg ? createProvider(helper.providerName, helperCfg) : provider);
  const swap = helper.model !== model && provider instanceof OllamaProvider && helperProvider instanceof OllamaProvider;
  let helperProfile: ReturnType<typeof buildProfile> | undefined;
  const taskTool = makeTaskTool({
    beforeRun: swap ? async () => void (await (provider as OllamaProvider).unloadOthers(helper.model).catch(() => [])) : undefined,
    afterRun: swap ? async () => void (await (helperProvider as OllamaProvider).unloadOthers(undefined).catch(() => [])) : undefined,
    onEvent: opts.onSubagentEvent,
    createAgent: async (kind, ctx) => {
      if (!helperProfile) {
        const hinfo: ModelInfo = (await helperProvider.describe?.(helper.model).catch(() => undefined)) ?? { id: helper.model };
        helperProfile = buildProfile(helper.providerName, hinfo, config.models?.[`${helper.providerName}:${helper.model}`] ?? {});
      }
      return new Agent({
        provider: helperProvider,
        model: helper.model,
        tools: [...coreTools, ...makeWebTools({ searchUrl: config.search?.url, autoRead: helperProfile.tier === "small" ? 3 : 0 })],
        cwd: opts.cwd,
        profile: helperProfile,
        readOnly: kind === "explore",
        planFirst: false,
        mode: ctx.mode && ctx.mode !== "plan" ? ctx.mode : agent.mode,
        scratchDir: await subScratch(ctx.scratchDir, kind),
        wrapShell: opts.wrapShell,
        contextWindow,
        systemPrompt: await buildSystemPrompt({ cwd: opts.cwd, model: `${helper.providerName}:${helper.model}`, scratchDir: ctx.scratchDir }),
        ask: ctx.ask,
      });
    },
  });

  const snaps = opts.snapshots === false ? undefined : new Snapshots(path.join(CONFIG_DIR, "snapshots", `${workspaceHash(opts.cwd)}.git`), opts.cwd);

  const agent = new Agent({
    provider,
    model,
    tools: opts.tools ?? [...coreTools, ...webTools, taskTool, ...(skills.length ? [makeSkillTool(skills)] : []), ...mcp.tools],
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
    hooks: config.hooks ? new Hooks(config.hooks, opts.cwd) : undefined,
    approvePlan: opts.approvePlan,
    mode,
    snapshot: snaps
      ? async (turn) => {
          store.addSnapshot(session!.id, turn, await snaps.take(`session ${session!.id} turn ${turn}`));
        }
      : undefined,
  });
  return {
    agent, profile, providerName, model, scratchDir, session, contextWindow, resumed, commands, mcp: mcp.status,
    /** Change the mode for the rest of the session (saved with it). */
    setMode: (m: PermissionMode) => {
      agent.setMode(m);
      store.setMode(session!.id, m);
    },
    undo: async () => {
      const last = snaps && store.lastSnapshot(session!.id);
      if (!snaps || !last) return undefined;
      const res = await snaps.restore(last.snapshot);
      store.markUndone(session!.id, last.turn);
      const files = [...res.restored, ...res.removed];
      agent.addNote(`The person undid the file changes from an earlier request${files.length ? ` (${files.slice(0, 10).join(", ")})` : ""}. The workspace is back as it was before that request.`);
      return { turn: last.turn, ...res };
    },
  };
}
