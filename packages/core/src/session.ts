// One place that turns "a model name + a workspace" into a ready Agent, so the
// terminal app, the eval runner and (later) the server all set it up the same way.

import type { ToolCall } from "./providers/types.ts";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { defaultTarget, PageRuns } from "./browser/check.ts";
import { browserSetup } from "./browser/jail.ts";
import { CheckBook, makeChecksTool, type BookState } from "./checks/book.ts";
import { together } from "./checks/run.ts";
import { samplingFor } from "./adapt/sampling.ts";
import { makeRemoteRunPageTool, makeRunPageTool } from "./browser/tool.ts";
import { buildProfile, type ModelOverride, type ModelProfile } from "./adapt/profile.ts";
import { CONFIG_DIR, loadConfig, type AthenaConfig } from "./config.ts";
import { Agent, type AgentEvent } from "./loop/agent.ts";
import { CircleWatch, RepeatWatch } from "./loop/repeats.ts";
import { makeTaskTool, subScratch, type SubagentRun } from "./extensions/subagents.ts";
import { Hooks } from "./extensions/hooks.ts";
import { mcpTools, type McpStatus } from "./extensions/mcp.ts";
import { describeSkills, loadCommands, loadSkills, makeSkillTool, type SlashCommand } from "./extensions/skills.ts";
import { ConversationMemory, POLICIES } from "./memory/memory.ts";
import { BlobStore } from "./memory/blobs.ts";
import { makeNotesTool, openNotes } from "./notes/notes.ts";
import type { Depth } from "./research/pipeline.ts";
import { openResearch } from "./research/store.ts";
import { makeResearchTool } from "./research/tool.ts";
import { makePageTool } from "./pages/tool.ts";
import type { RemoteHost } from "./remote/host.ts";
import { remoteTools } from "./remote/tools.ts";
import { recallTool } from "./tools/recall.ts";
import { todoTool } from "./tools/plan.ts";
import { LanguageServers } from "./lsp/manager.ts";
import { makeCodeTool, makeRenameTool } from "./lsp/tools.ts";
import { fieldsFromAnswer, requestedKind, titleFrom, worthAPage } from "./pages/auto.ts";
import { describeMemories, extractFacts, makeMemoryTool, openMemories, soundsLasting } from "./memory/facts.ts";
import { Snapshots } from "./memory/snapshots.ts";
import { MemoryStore, workspaceHash, type SessionInfo, type SessionSettings } from "./memory/store.ts";
import { modelSummarizer, type Summarizer } from "./memory/summarize.ts";
import { PERMISSION_MODES, type PermissionMode } from "./permissions/modes.ts";
import { buildSystemPrompt } from "./prompt/system.ts";
import { createProvider, resolveModel, type ModelInfo, type Provider, type ThinkingLevel } from "./providers/index.ts";
import { githubRepoTool } from "./tools/github.ts";
import { showFileTool } from "./tools/show.ts";
import { coreTools, type PermissionRequest, type PlanDecision, type Tool } from "./tools/index.ts";
import { makeWebTools } from "./tools/web.ts";

export interface CreateAgentOptions {
  /** "<provider>:<model>" */
  model: string;
  cwd: string;
  ask: (req: PermissionRequest) => Promise<boolean>;
  config?: AthenaConfig;
  tools?: Tool[];
  /**
   * The workspace is a folder on another computer, reached through athena-connect. `cwd` is then only a
   * name for it (e.g. "remote:work-pc:C:\\code\\app"); nothing is read from or written to this computer's disk for it.
   */
  remote?: RemoteHost;
  /** Language servers for code navigation and errors after edits. Default on; evals turn it off. */
  lsp?: boolean;
  /** Turn long answers to review/comparison/explainer/report requests into pages. Default on; evals turn it off. */
  autoPages?: boolean;
  /** Long-term memory (facts kept across conversations). Default on; evals turn it off so runs don't affect each other. */
  longTermMemory?: boolean;
  /** This person's code-mode choice (else config codeMode; off by default). */
  codeMode?: boolean;
  /** This person's research-in-background choice (else config research.inBackground). */
  researchInBackground?: boolean;
  /** Whose long-term memory this conversation uses, when not its own account's (e.g. the owner's, for conversations started on this computer). */
  memoryAccountId?: string;
  /** Progress from long-running tools (research), as it happens. */
  onToolProgress?: (call: ToolCall, text: string) => void;
  /** The server's background research runner (used when research.inBackground is set). */
  startResearch?: (question: string, depth: Depth) => Promise<string>;
  /** Tools added to the usual set (e.g. the server's schedule tool). */
  extraTools?: Tool[];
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
  /** The current model's tier and help level (changes when the model does). */
  readonly profile: ModelProfile;
  readonly providerName: string;
  readonly model: string;
  readonly contextWindow: number;
  scratchDir: string;
  session: SessionInfo;
  /** Where this conversation's attached images are kept. */
  blobs: BlobStore;
  resumed: boolean;
  setMode: (mode: PermissionMode) => void;
  /** The conversation's model, thinking level and context window, plus what the model allows. */
  settings: () => ConversationSettings;
  /**
   * Ask the model's engine again what it reports (a model loaded since the conversation started now says which
   * thinking levels it takes). True when something changed, so clients get the new settings.
   */
  refreshModel: () => Promise<boolean>;
  /** Change model, thinking level or context window for this conversation (saved with it). */
  configure: (update: { model?: string; thinking?: ThinkingLevel | null; contextWindow?: number }) => Promise<ConversationSettings>;
  /** Custom slash commands from .athena/commands and ~/.athena/commands. */
  commands: SlashCommand[];
  /** Each configured MCP server and whether it connected. */
  mcp: McpStatus[];
  /** Put the workspace back to before the latest turn that changed it. */
  undo: () => Promise<{ turn: number; restored: string[]; removed: string[] } | undefined>;
}

export interface ConversationSettings {
  /** "<provider>:<model>" */
  model: string;
  thinking?: ThinkingLevel;
  contextWindow: number;
  /** The most the model can take, when known. */
  maxContextWindow?: number;
  /** False when the model doesn't think, so a thinking level does nothing. */
  supportsThinking?: boolean;
  /** The thinking levels the model's engine reported for it, lowest first; undefined until it has. */
  thinkingLevels?: string[];
  /** False when the model can't see images; undefined when unknown. */
  supportsVision?: boolean;
  tier: string;
  tierWhy: string;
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

const blobStores = new Map<string, BlobStore>();
/** Attached files live next to the database they belong to. */
export function openBlobs(dbFile: string): BlobStore {
  const dir = path.join(path.dirname(dbFile), "blobs");
  let b = blobStores.get(dir);
  if (!b) {
    b = new BlobStore(dir);
    blobStores.set(dir, b);
  }
  return b;
}

export function storePath(config: AthenaConfig, override?: string): string {
  return override ?? config.dbPath ?? path.join(CONFIG_DIR, "athena.db");
}

interface ModelChoice {
  providerName: string;
  model: string;
  spec: string;
  provider: Provider;
  info: ModelInfo;
  profile: ModelProfile;
  override: ModelOverride;
  /** The window this model runs with unless the conversation says otherwise. */
  defaultWindow: number;
  /** The most it can be: servers such as llama.cpp and Strata run with a fixed window and refuse longer prompts. */
  maxWindow: number;
}

async function chooseModel(config: AthenaConfig, wanted: string, given?: Provider): Promise<ModelChoice> {
  const { providerName, model } = await resolveModel(wanted, config.providers);
  const providerCfg = config.providers[providerName];
  if (!providerCfg) throw new Error(`No engine named "${providerName}" is set up: add it (Settings, Models) or pick a model on one that is.`);
  const provider = given ?? createProvider(providerName, providerCfg);
  const spec = `${providerName}:${model}`;
  const override = config.models?.[spec] ?? config.models?.[wanted] ?? {};
  const info: ModelInfo = (await provider.describe?.(model).catch(() => undefined)) ?? { id: model };
  // Ollama reports a model's trained maximum, not what it runs with; Athena sets that itself (32k by default). So does
  // a server that takes the window at load (Apollo): there the model's maximum is the limit, not a default.
  const setsWindow = providerCfg.type === "ollama" || (providerCfg.type === "openai-compat" && !!providerCfg.loadUrl);
  const maxWindow = providerCfg.type === "openai-compat" && info.contextWindow ? info.contextWindow : Infinity;
  const defaultWindow = override.contextWindow ?? config.contextWindow ?? (setsWindow ? undefined : info.contextWindow) ?? 32768;
  return { providerName, model, spec, provider, info, profile: buildProfile(providerName, info, override), override, defaultWindow: Math.min(defaultWindow, maxWindow), maxWindow };
}

export async function createAgent(opts: CreateAgentOptions): Promise<AgentSession> {
  const config = opts.config ?? (await loadConfig());
  const scratchDir = opts.scratchDir ?? (await fs.mkdtemp(path.join(os.tmpdir(), "athena-scratch-")));
  await fs.mkdir(scratchDir, { recursive: true });

  const dbFile = storePath(config, opts.dbPath);
  const store = openStore(dbFile);
  const blobs = openBlobs(dbFile);
  let session: SessionInfo | undefined;
  if (opts.resume) {
    session = opts.resume === "latest" ? store.latestSession(opts.cwd) : store.getSession(opts.resume);
    if (!session) throw new Error(opts.resume === "latest" ? "No earlier conversation in this workspace." : `No session ${opts.resume}.`);
  }
  const resumed = !!session;
  // A model's full list of levels is kept per model, so it's known (and offered) while the model isn't loaded too;
  // until it's known, what the engine takes for every model (llama.cpp's "none").
  const withLevels = (c: ModelChoice): ModelChoice => {
    if (c.info.thinkingLevels?.length && !c.info.thinkingLevelsPartial) store.saveThinkingLevels(c.spec, c.info.thinkingLevels);
    else {
      const kept = store.thinkingLevels(c.spec);
      if (kept) {
        c.info.thinkingLevels = kept;
        c.info.thinkingLevelsPartial = false;
      }
    }
    return c;
  };
  let current = withLevels(await chooseModel(config, opts.model, opts.provider));
  /** Models asked again for their levels after a turn (see refreshModel). */
  const refreshed = new Set<string>();
  session ??= store.createSession(opts.cwd, current.spec, opts.accountId);
  const saved = session.settings ?? {};
  let contextWindow = Math.min(saved.contextWindow ?? current.defaultWindow, current.maxWindow);
  let thinking: ThinkingLevel | undefined = saved.thinking ?? current.override.thinking;

  const mode: PermissionMode =
    opts.mode ?? (PERMISSION_MODES.includes(session.mode as PermissionMode) ? (session.mode as PermissionMode) : undefined) ?? config.defaultMode ?? "ask";
  store.setMode(session.id, mode);
  session.mode = mode;

  const mcp = await mcpTools(config.mcpServers);
  // Small models get the top pages read for them along with search results.
  const webTools = makeWebTools({ searchUrl: config.search?.url, autoRead: current.profile.tier === "small" ? 3 : 0 });
  const remote = opts.remote;
  // Project-level skills and commands live in the folder on the other computer; only the person's own and Athena's apply there.
  const skillsFrom = remote ? path.join(os.tmpdir(), "athena-no-project") : opts.cwd;
  const skills = (await loadSkills(skillsFrom, undefined, { builtin: true, smallModel: current.profile.tier === "small" })).filter((s) => !config.disabledSkills?.includes(s.name));
  const commands = (await loadCommands(skillsFrom)).filter((c) => !config.disabledCommands?.includes(c.name));
  // Long-term memory belongs to the conversation's account (a resumed one keeps its own).
  const memories = openMemories(dbFile);
  const memoryOwner = session.accountId ?? opts.accountId ?? opts.memoryAccountId;
  const useMemory = (opts.longTermMemory ?? config.longTermMemory) !== false;
  const codeMode = (opts.codeMode ?? config.codeMode) === true;
  const memoryTool = makeMemoryTool(memories, { accountId: memoryOwner, workspace: opts.cwd });
  // Notes belong to the same person as the memory.
  const notesTool = makeNotesTool(openNotes(dbFile), { accountId: memoryOwner });
  const lsp = remote || opts.lsp === false || config.lsp?.enabled === false ? undefined : new LanguageServers(opts.cwd, config.lsp?.servers);
  const pageTool = makePageTool({ workspace: opts.cwd, large: current.profile.tier !== "small" });
  const researchTool = makeResearchTool({
    store: openResearch(dbFile),
    accountId: memoryOwner,
    workspace: remote ? undefined : opts.cwd,
    config,
    current: () => ({ provider: current.provider, model: current.model, spec: current.spec, contextWindow }),
    startInBackground: opts.startResearch,
    inBackground: opts.researchInBackground,
  });
  // ATHENA.md for a remote folder comes through the connector.
  let remoteInstructions: string | undefined;
  if (remote) remoteInstructions = await remote.request<{ text?: string }>("read", { path: "ATHENA.md" }).then((r) => r.text, () => undefined);
  const systemPrompt = await buildSystemPrompt({
    remote: remote ? { ...remote.info, instructions: remoteInstructions } : undefined,
    cwd: opts.cwd,
    model: current.spec,
    scratchDir,
    extra: [useMemory ? describeMemories(memories.list(memoryOwner, { workspace: opts.cwd })) : "", describeSkills(skills)],
  });
  const memory = new ConversationMemory({ systemPrompt, policy: POLICIES[current.profile.tier], contextWindow, store, sessionId: session.id, blobs });

  // Summaries come from the model in use unless config names another.
  let summarizer: Summarizer = (t) => modelSummarizer(current.provider, current.model, contextWindow)(t);
  if (config.summarizer) {
    const sm = await resolveModel(config.summarizer, config.providers);
    const cfg = config.providers[sm.providerName];
    if (cfg) summarizer = modelSummarizer(createProvider(sm.providerName, cfg), sm.model);
  }

  // Subagents run on the helper model. When it's a different local model than
  // the one in use, the main one is unloaded while the helper works, and the helper afterwards.
  const helper = await resolveModel(config.subagentModel ?? current.spec, config.providers);
  const helperCfg = config.providers[helper.providerName];
  const helperProvider =
    opts.helperProvider ?? (!config.subagentModel ? current.provider : helperCfg ? createProvider(helper.providerName, helperCfg) : current.provider);
  // Both on one engine that holds models in memory (Ollama, Apollo): only one of them loaded at a time.
  const swapping = () => helper.providerName === current.providerName && helper.model !== current.model && !!current.provider.unloadOthers && !!helperProvider.unloadOthers;
  let helperProfile: ModelProfile | undefined;
  const taskTool = makeTaskTool({
    beforeRun: async () => {
      if (swapping()) await current.provider.unloadOthers!(helper.model).catch(() => []);
    },
    afterRun: async () => {
      if (swapping()) await helperProvider.unloadOthers!(undefined).catch(() => []);
    },
    onEvent: opts.onSubagentEvent,
    createAgent: async (kind, ctx) => {
      if (!helperProfile) {
        const hinfo: ModelInfo = (await helperProvider.describe?.(helper.model).catch(() => undefined)) ?? { id: helper.model };
        helperProfile = buildProfile(helper.providerName, hinfo, config.models?.[`${helper.providerName}:${helper.model}`] ?? {});
      }
      return new Agent({
        provider: helperProvider,
        model: helper.model,
        tools: [...coreTools, ...makeWebTools({ searchUrl: config.search?.url, autoRead: helperProfile.tier === "small" ? 3 : 0 }), githubRepoTool],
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
        codeMode,
      });
    },
  });

  // Pages are run where they can be locked in; elsewhere Athena does without. A folder on another computer's pages
  // are opened here, through the connector.
  const browser = browserSetup(config.browser);
  const runIn = browser && "program" in browser ? browser : undefined;
  // What runs a page from this computer's disk: only for a folder here.
  const localRunIn = remote ? undefined : runIn;

  // A folder on another computer: its own file and command tools, and only tools that don't touch this computer's disk.
  const remoteToolset = remote
    ? [...remoteTools(remote), ...(runIn ? [makeRemoteRunPageTool(runIn, remote)] : []), recallTool, todoTool, ...webTools, githubRepoTool, ...(skills.length ? [makeSkillTool(skills)] : []), ...mcp.tools, ...(config.search?.url ? [researchTool] : []), ...(useMemory ? [memoryTool, notesTool] : []), ...(opts.extraTools ?? [])]
    : undefined;
  const snaps = remote || opts.snapshots === false ? undefined : new Snapshots(path.join(CONFIG_DIR, "snapshots", `${workspaceHash(opts.cwd)}.git`), opts.cwd);

  const pageRuns = new PageRuns();

  // Where code can be locked in, what the person asks for becomes checks that are run on the project's files.
  const savedChecks = store.checks(session.id);
  const book = localRunIn && config.checks?.enabled === true ? new CheckBook(localRunIn, opts.cwd, savedChecks ? (JSON.parse(savedChecks) as BookState) : undefined, (s) => store.setChecks(session!.id, JSON.stringify(s))) : undefined;

  const agent = new Agent({
    provider: current.provider,
    model: current.model,
    tools: opts.tools ?? remoteToolset ?? [...coreTools, ...webTools, githubRepoTool, taskTool, ...(skills.length ? [makeSkillTool(skills)] : []), ...mcp.tools, ...(config.search?.url ? [researchTool] : []), pageTool, showFileTool, ...(localRunIn ? [makeRunPageTool(localRunIn, pageRuns, book)] : []), ...(book ? [makeChecksTool(book)] : []), ...(lsp ? [makeCodeTool(), makeRenameTool()] : []), ...(useMemory ? [memoryTool, notesTool] : []), ...(opts.extraTools ?? [])],
    cwd: opts.cwd,
    profile: current.profile,
    scratchDir,
    memory,
    summarizer,
    onToolProgress: opts.onToolProgress,
    lsp,
    autoPage: async (userText, answer) => {
      if (remote || (opts.autoPages ?? config.autoPages) === false) return undefined;
      const kind = requestedKind(userText);
      if (!kind || !worthAPage(answer)) return undefined;
      const complete = async (prompt: string) => {
        let out = "";
        const req = { model: current.model, messages: [{ role: "user" as const, content: prompt }], contextWindow, maxOutputTokens: 2500, temperature: 0.1, thinking: "off" as const };
        for await (const ev of current.provider.chat(req)) if (ev.type === "text") out += ev.text;
        return out;
      };
      const title = titleFrom(userText, kind);
      const content = (await fieldsFromAnswer(complete, kind, userText, answer).catch(() => undefined)) ?? { sections: [{ body: answer }] };
      const args = { title, kind: content.sections && !content.summary ? "explainer" : kind, content };
      const r = await pageTool.run(args, { cwd: opts.cwd, readFiles: new Map(), allowedRoots: [], ask: async () => false });
      return r.page && !r.isError ? { ...r.page, args: { title, kind: args.kind } } : undefined;
    },
    remember: async (userText, modelSaved) => {
      if (!useMemory || modelSaved || !soundsLasting(userText)) return [];
      const complete = async (system: string, user: string) => {
        let text = "";
        const req = { model: current.model, messages: [{ role: "system" as const, content: system }, { role: "user" as const, content: user }], contextWindow, maxOutputTokens: 300, temperature: 0.1, thinking: "off" as const };
        for await (const ev of current.provider.chat(req)) if (ev.type === "text") text += ev.text;
        return text;
      };
      const found = await extractFacts(complete, userText);
      const saved: string[] = [];
      for (const [scope, list] of [["user", found.user], ["project", found.project]] as const) {
        for (const text of list) {
          try {
            const f = memories.add(memoryOwner, scope, text, opts.cwd);
            saved.push(`${f.text}${scope === "project" ? " (this project)" : ""}`);
          } catch {
            /* too long or too many: skip it */
          }
        }
      }
      return saved;
    },
    contextWindow,
    thinking,
    temperature: current.override.temperature,
    sampling: current.override.sampling,
    wrapShell: opts.wrapShell,
    systemPrompt,
    ask: opts.ask,
    // Hooks are commands on this computer; they don't run for a folder on another one.
    hooks: config.hooks && !remote ? new Hooks(config.hooks, opts.cwd) : undefined,
    approvePlan: opts.approvePlan,
    mode,
    codeMode,
    runPage: localRunIn
      ? async (written, signal) => {
          const job = defaultTarget(opts.cwd, written);
          const [page, results] = await Promise.all([job && pageRuns.run(localRunIn, opts.cwd, job, signal, true), book?.run(signal) ?? []]);
          return together(page, results, [...(book?.checks ?? [])]);
        }
      : undefined,
    seesResults: () => !!current.info.supportsVision && !!current.provider.seesToolImages,
    pageTarget: localRunIn ? () => defaultTarget(opts.cwd) ?? (book?.checks.length ? {} : undefined) : undefined,
    writeChecks: book
      ? async (said, signal) => {
          if (!(await book.wanted(said))) return undefined;
          return () =>
            book.write(
              said,
              async (messages) => {
                let text = "";
                const round = new AbortController();
                const pass = () => round.abort();
                signal?.addEventListener("abort", pass, { once: true });
                const [repeats, circles] = [new RepeatWatch(), new CircleWatch()];
                try {
                  for await (const ev of current.provider.chat({ model: current.model, messages, contextWindow, sampling: samplingFor(current.model, agent.settings.thinking, current.override.sampling), thinking: agent.settings.thinking, signal: round.signal })) {
                    if (ev.type === "text") text += ev.text;
                    else if (ev.type === "thinking" && (repeats.add(ev.text) || circles.add(ev.text))) break;
                  }
                } finally {
                  round.abort();
                  signal?.removeEventListener("abort", pass);
                }
                return text;
              },
              signal,
            );
        }
      : undefined,
    // Pages are shown from this computer's disk; a folder on another computer has none here.
    showWrittenPages: !remote,
    snapshot: snaps
      ? async (turn) => {
          store.addSnapshot(session!.id, turn, await snaps.take(`session ${session!.id} turn ${turn}`));
        }
      : undefined,
  });

  const settings = (): ConversationSettings => ({
    model: current.spec,
    thinking,
    contextWindow,
    maxContextWindow: current.info.contextWindow,
    supportsThinking: current.info.supportsThinking,
    thinkingLevels: current.info.thinkingLevels,
    supportsVision: current.info.supportsVision,
    tier: current.profile.tier,
    tierWhy: current.profile.why,
  });

  return {
    agent, scratchDir, session, resumed, blobs, commands, mcp: mcp.status, settings,
    get profile() {
      return current.profile;
    },
    get providerName() {
      return current.providerName;
    },
    get model() {
      return current.model;
    },
    get contextWindow() {
      return contextWindow;
    },
    refreshModel: async () => {
      // Once per model, while its full list isn't known: after a turn it has loaded, and then it says if it ever will.
      if ((current.info.thinkingLevels?.length && !current.info.thinkingLevelsPartial) || refreshed.has(current.spec)) return false;
      refreshed.add(current.spec);
      const info = await current.provider.describe?.(current.model).catch(() => undefined);
      const levels = info?.thinkingLevels;
      if (!levels?.length || info?.thinkingLevelsPartial) return false;
      current.info.thinkingLevels = levels;
      current.info.thinkingLevelsPartial = false;
      store.saveThinkingLevels(current.spec, levels);
      return true;
    },
    configure: async (update) => {
      const userWindow = update.contextWindow ?? (session!.settings?.contextWindow);
      const next = update.model && update.model !== current.spec ? withLevels(await chooseModel(config, update.model)) : current;
      // Nothing changes unless all of it can: a thinking level is one the model's engine reported for it.
      if (update.contextWindow !== undefined && !(Number.isFinite(update.contextWindow) && update.contextWindow >= 2048)) throw new Error("The context window must be at least 2048 tokens.");
      if (update.thinking) {
        const levels = next.info.thinkingLevels;
        if (!levels?.includes(update.thinking)) {
          throw new Error(
            levels?.length
              ? `${next.spec} takes these thinking levels: ${levels.join(", ")}, or its own default.`
              : `${next.spec} hasn't reported which thinking levels it takes yet; they're offered once it has run. Until then it thinks at its own default.`,
          );
        }
      }
      if (next !== current) {
        current = next;
        // A window the person chose stays; otherwise the new model's own default applies.
        contextWindow = Math.min(userWindow ?? current.defaultWindow, current.maxWindow);
        // A level chosen for the last model stays only where this one takes it too; else this model's own setting.
        if (update.thinking === undefined && !(thinking && current.info.thinkingLevels?.includes(thinking))) thinking = current.override.thinking;
        agent.configure({ provider: current.provider, model: current.model, profile: current.profile, contextWindow, temperature: current.override.temperature, sampling: current.override.sampling });
      }
      if (update.contextWindow) contextWindow = Math.min(Math.round(update.contextWindow), current.maxWindow);
      if (update.thinking !== undefined) thinking = update.thinking ?? undefined;
      agent.configure({ contextWindow, thinking: thinking ?? null });
      const keep: SessionSettings = {
        ...(update.contextWindow || session!.settings?.contextWindow ? { contextWindow } : {}),
        ...(thinking ? { thinking } : {}),
      };
      session!.settings = keep;
      session!.model = current.spec;
      store.setSettings(session!.id, current.spec, keep);
      return settings();
    },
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
