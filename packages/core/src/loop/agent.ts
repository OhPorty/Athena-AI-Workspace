// The agent turn: send the conversation to the model, run the tools it calls,
// feed the results back, repeat until it answers without calling a tool.
// There is deliberately no cap on rounds or tool calls (a turn ends when the
// model is done, or when the person stops it).

import { createHash } from "node:crypto";
import path from "node:path";
import { SessionMonitor } from "../adapt/monitor.ts";
import { THRESHOLDS, type ModelProfile } from "../adapt/profile.ts";
import { findMadeFiles, type MadeFile } from "../files/made.ts";
import { samplingFor } from "../adapt/sampling.ts";
import { describeToolsForText, parseTextToolCalls, toTextTranscript } from "../adapt/textcalls.ts";
import { ScriptVM } from "../code/vm.ts";
import { makeReplTool, REPL_TOOL } from "../tools/repl.ts";
import { faultKey, looksDifferent, type PageCheck } from "../browser/check.ts";
import type { Job } from "../browser/jail.ts";
import { fileProblems } from "../tools/files.ts";
import { FileWatch, type Changes } from "../tools/watch.ts";
import { outlineFiles, shellPaths } from "../tools/outline.ts";
import { misfits, shown } from "../tools/fit.ts";
import { leftover, Trials } from "../tools/trials.ts";
import { pageTitle } from "../tools/show.ts";
import type { Hooks } from "../extensions/hooks.ts";
import { ConversationMemory, estimateTokens, POLICIES, REMINDER, withoutTurnNotes } from "../memory/memory.ts";
import type { Summarizer } from "../memory/summarize.ts";
import { allowedInPlan, isReadOnlyCommand, modeApproval, type PermissionMode } from "../permissions/modes.ts";
import { newCallId, type ImagePart, type Message, type Provider, type Sampling, type StopReason, type ThinkingLevel, type ToolCall, type Usage } from "../providers/types.ts";
import {
  BackgroundJobs,
  PlanState,
  proposePlanTool,
  planFromText,
  toSchemas,
  validateArgs,
  type PermissionRequest,
  type PlanDecision,
  type PlanStep,
  type Tool,
  type ToolContext,
  type ToolResult,
} from "../tools/index.ts";

export type AgentEvent =
  | { type: "text"; text: string }
  | { type: "thinking"; text: string }
  /** `parent`: the repl call whose script made this call (code mode). */
  | { type: "tool_start"; call: ToolCall; parent?: string }
  | { type: "tool_end"; call: ToolCall; result: ToolResult; ms: number; parent?: string }
  | { type: "plan"; steps: PlanStep[] }
  | { type: "mode"; mode: PermissionMode; reason: string }
  | { type: "notice"; text: string }
  | { type: "round_end"; usage?: Usage; stopReason: StopReason }
  /** A page (an .html file in the workspace) to show in a panel. `fromAnswer`: it was made from the answer just given. */
  | { type: "page"; path: string; title: string; fromAnswer?: boolean }
  /** A fact Athena saved to long-term memory. */
  | { type: "remembered"; text: string }
  /** Documents and images the turn made or changed, for clients to offer as downloads. */
  | { type: "files"; files: MadeFile[] }
  | { type: "turn_end"; reason: "done" | "aborted" | "error"; error?: string };

/** Limits for one run, e.g. a scheduled task that runs with nobody watching. */
export interface RunOptions {
  /** Only these tools are offered and allowed. */
  only?: (tool: Tool) => boolean;
  /** Tools that don't need the mode's approval this run (always-ask checks inside tools still apply). */
  preapproved?: (toolName: string) => boolean;
  /** Small models plan first and wait for approval; off when nobody is there to approve. */
  planFirst?: boolean;
  /** The permission mode for this run, whatever the session's is. */
  mode?: PermissionMode;
}

export interface AgentOptions {
  /** The workspace's language servers: code navigation and errors after edits. */
  lsp?: import("../lsp/manager.ts").LanguageServers;
  /** After a turn: turn a long answer to a page-kind request into a page, if the model didn't make one. */
  autoPage?: (userText: string, answer: string) => Promise<{ path: string; title: string; args: Record<string, unknown> } | undefined>;
  /** Progress from a long-running tool, as it happens (tools can't yield events mid-call). */
  onToolProgress?: (call: ToolCall, text: string) => void;
  /**
   * After a turn: save lasting facts from the person's message, if the model didn't.
   * Returns what was saved, as lines to show.
   */
  remember?: (userText: string, modelSaved: boolean) => Promise<string[]>;
  provider: Provider;
  model: string;
  tools: Tool[];
  cwd: string;
  systemPrompt: string;
  ask: (req: PermissionRequest) => Promise<boolean>;
  /** Ask the person to approve a plan. Without it, plans are approved automatically. */
  approvePlan?: (plan: { summary: string; steps: string[] }) => Promise<PlanDecision>;
  /** The session's permission mode. Default: ask. */
  mode?: PermissionMode;
  /** Tier and help level; defaults to a standard model with native tools. */
  profile?: ModelProfile;
  /** Per-session folder for throwaway scripts; writable without asking. */
  scratchDir?: string;
  contextWindow?: number;
  temperature?: number;
  /** The person's own sampling settings for this model. */
  sampling?: Sampling;
  /** Thinking level for models that think. Undefined leaves it to the model (or to stepThinking). */
  thinking?: ThinkingLevel;
  /**
   * With no thinking level set: one level for a turn's first step, where the request is read and the work planned,
   * and another for the steps after tool results, which carry the plan out. Local models left to themselves can think
   * for tens of thousands of tokens before every step (Qwen4's default is its high effort).
   */
  stepThinking?: { first: ThinkingLevel; after: ThinkingLevel };
  /** Wraps every shell command (eval runs use this for a sandbox). */
  wrapShell?: (argv: string[]) => string[];
  /** Conversation memory (LCM). Defaults to an unsaved one sized for the profile's tier. */
  memory?: ConversationMemory;
  /** Writes summaries of old turns. Without one, code writes short fallback summaries. */
  summarizer?: Summarizer;
  /** Records the workspace before a turn first changes it (for undo). Returns the snapshot id. */
  snapshot?: (turn: number) => Promise<void>;
  /** Only tools and commands that look, never change (explore subagents). */
  readOnly?: boolean;
  /** Small models plan first and wait for approval. Default true; subagents turn it off. */
  planFirst?: boolean;
  /** The person's hook scripts. */
  hooks?: Hooks;
  /**
   * Code mode: the model gets one repl tool and calls the other tools from JavaScript it writes, many per round.
   * Every call a script makes goes through the same checks as a direct one. Off by default.
   */
  codeMode?: boolean;
  /** Run the page a turn made (the .html files it wrote, if any) in a locked-in browser, before the turn may end. */
  runPage?: (written: string[], signal?: AbortSignal) => Promise<PageCheck | undefined>;
  /** The project's own page, if it has one: run when a turn starts, so the model begins with what really happens. */
  pageTarget?: () => Job | undefined;
  /** Whether what the person said should become checks now; if so, what writes them (it gives what they say). */
  writeChecks?: (said: string, signal?: AbortSignal) => Promise<(() => Promise<string[]>) | undefined>;
  /** The model sees images, and its provider takes them in tool results. */
  seesResults?: () => boolean;
  /** Show .html files the model writes in the workspace as pages at the end of the turn. Default true; off for folders on another computer. */
  showWrittenPages?: boolean;
}

/** What a turn's tool calls have done so far (shared by direct calls and the calls scripts make). */
interface TurnState {
  plan: PlanState;
  snapshotTaken: boolean;
  changedSomething: boolean;
  savedMemory: boolean;
  /** The turn wrote JavaScript or a page. */
  scripts: boolean;
  /** The page has been run since the last change (by the model, or before the end). */
  pageRan: boolean;
  /** A run of the page in the background, after a change. */
  pageRun?: PageRun;
  /** The picture the model was shown last, and whether it has seen one since the last change. */
  screenSeen?: string;
  looked?: boolean;
  /** What the model was last told about the page. */
  pageSaid?: string;
  madePage: boolean;
  /** The workspace's code files, to see what else than write and edit changes them. Not for another computer's folder. */
  watch?: FileWatch;
  /** .html files the turn wrote or edited, relative to the workspace: shown as pages when it ends. */
  htmlWritten: string[];
  /** Pages already shown this turn (by the tools that made or showed them). */
  pagesShown: Set<string>;
  /** Events from calls a running script makes, passed on as they happen. */
  queue: EventQueue;
}

interface PageRun {
  done: Promise<PageCheck | undefined>;
  /** Set when it has finished. */
  check?: PageCheck;
  finished: boolean;
  stop: () => void;
}

/** How long a turn waits for the page before it starts; a slower run's report comes with a later result. */
const PAGE_WAIT_MS = 15_000;
/** Two reports that tell the model the same. */
const pageGist = (c: PageCheck) => `${c.verdict}\n${faultKey(c)}\n${c.start?.picture?.rows.join() ?? ""}`;

/** Events produced while a tool runs (by the calls its script makes), for the turn to pass on as they happen. */
class EventQueue {
  private items: AgentEvent[] = [];
  private wake?: () => void;
  push(ev: AgentEvent) {
    this.items.push(ev);
    this.wake?.();
  }
  drain(): AgentEvent[] {
    return this.items.splice(0);
  }
  next(): Promise<void> {
    return this.items.length ? Promise.resolve() : new Promise((res) => (this.wake = () => ((this.wake = undefined), res())));
  }
}

const DEFAULT_PROFILE: ModelProfile = { tier: "standard", textTools: false, thresholds: THRESHOLDS.standard, why: "default" };

const PLAN_NOTE =
  "[Plan mode: you can look around with read-only tools, but you cannot change anything yet. If the request needs changes, look at what you need to, then call propose_plan with the steps and wait for approval. If it needs no changes, just answer.]";

const CHANGE_TOOLS = new Set(["write", "edit", "rename"]);
/** These check what they change themselves. */
const OWN_CHECKS = new Set(["write", "edit", "rename"]);



/** As often as this, the same calls with the same results in a row are no second look any more. */
const SAME_ROUNDS = 3;

/** Ends what is kept of a thought that went in circles. */
/** Background commands (a dev server, a watcher) are stopped once a conversation has been idle this long after a turn. */
export const BACKGROUND_IDLE_MINUTES = 30;
const STOPPED_THOUGHT = "\n[…the same thought repeated; stopped]";
const DRAFT_STOPPED = "\n[…stopped here: code goes into the file with write or edit]";
const DRAFT_NOTE =
  "[You were writing the code out in your thinking. Write it with write or edit now instead: there it is written once, it lands in the file, and nothing in a file is lost when older output is cleared. Keep design decisions you will need later in your working notes.]";

/** Lines that look like code rather than prose. */
const CODE_LINE = /^\s*(?:(?:export|import|const|let|var|function|class|interface|type|enum|return|if|for|while|switch|case|async|await|public|private|protected|def|fn|pub|struct|impl|use)\b.*|.*[{};]\s*|[}\])]+[;,)]*\s*)$/;

/**
 * Code drafted in a thought: lines inside a fenced block, or lines shaped like code, until there are `lines` of them.
 * Thinking about a design in words is not counted; writing the code itself out is.
 */
export class CodeWatch {
  private rest = "";
  private fenced = false;
  private code = 0;

  constructor(private readonly lines = 40) {}

  add(chunk: string): boolean {
    const parts = (this.rest + chunk).split("\n");
    this.rest = parts.pop() ?? "";
    for (const line of parts) {
      if (/^\s*```/.test(line)) {
        this.fenced = !this.fenced;
        continue;
      }
      if (line.trim() && (this.fenced || CODE_LINE.test(line))) this.code++;
    }
    return this.code >= this.lines;
  }
}

/**
 * Notices a reply going round in circles: the same passage, word for word, again and again. (Thinking models do
 * this when they write a tool call inside their thinking, where it never runs, and start the thought over.)
 */
export class RepeatWatch {
  private buf = "";
  private sinceCheck = 0;
  /** Where the repeating stretch starts, once it's noticed. */
  start = -1;

  constructor(
    private readonly passage = 300,
    private readonly times = 4,
  ) {}

  add(chunk: string): boolean {
    this.buf += chunk;
    this.sinceCheck += chunk.length;
    if (this.sinceCheck < 400 || this.buf.length < this.passage * this.times) return false;
    this.sinceCheck = 0;
    const tail = this.buf.slice(-this.passage);
    const windowStart = Math.max(0, this.buf.length - 12_000);
    const found: number[] = [];
    for (let i = this.buf.indexOf(tail, windowStart); i !== -1 && found.length < this.times; i = this.buf.indexOf(tail, i + 1)) found.push(i);
    if (found.length < this.times) return false;
    this.start = found[0]!;
    return true;
  }
}

/**
 * Notices a thought that goes over the same ground again and again in slightly other words: how much of each stretch
 * this thought has already said (runs of six words, whatever the numbers in them). Ordinary thinking, however long,
 * stays far below this; measured on 317 long thoughts of ten models, only ones that were really stuck came above.
 */
export class CircleWatch {
  private rest = "";
  private words: string[] = [];
  private seen = new Set<string>();
  private said = 0;
  private count = 0;
  private inARow = 0;

  constructor(
    private readonly stretch = 700,
    private readonly share = 0.45,
    private readonly times = 3,
  ) {}

  add(chunk: string): boolean {
    const text = this.rest + chunk;
    // The last word may go on in the next chunk.
    const cut = text.search(/[\p{L}\p{N}_.#-]+$/u);
    this.rest = cut === -1 ? "" : text.slice(cut);
    const whole = cut === -1 ? text : text.slice(0, cut);
    for (const w of whole.toLowerCase().replace(/-?\d+(\.\d+)?/g, "#").match(/[\p{L}_#]+/gu) ?? []) {
      this.words.push(w);
      if (this.words.length > 6) this.words.shift();
      if (this.words.length < 6) continue;
      const run = this.words.join(" ");
      if (this.seen.has(run)) this.said++;
      this.seen.add(run);
      if (++this.count < this.stretch) continue;
      this.inARow = this.said / this.count >= this.share ? this.inARow + 1 : 0;
      this.said = this.count = 0;
      if (this.inARow >= this.times) return true;
    }
    return false;
  }
}

/** A thought that went in circles, each sentence once, and of a long one the end. */
export function withoutRepeats(text: string, keep = 1500): string {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const s of text.split(/(?<=[.!?:]\s)|\n+/)) {
    const key = s.trim().toLowerCase().replace(/\s+/g, " ");
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(s.trim());
  }
  let n = 0;
  const from = out.findLastIndex((s) => (n += s.length + 1) > keep) + 1;
  return (from < out.length ? out.slice(from) : out.slice(-1)).join(" ").slice(0, keep);
}

export class Agent {
  readonly memory: ConversationMemory;
  profile: ModelProfile;
  /** The session's permission mode; change it any time with setMode. */
  mode: PermissionMode;
  private readFiles = new Map<string, number>();
  /** Changes made while the page's fault stayed. */
  private trials: Trials;
  private allowedRoots: string[] = [];
  private toolsByName: Map<string, Tool>;
  private monitor: SessionMonitor;
  private notes: string[] = [];
  /** Background commands live as long as the session, across turns. */
  readonly background = new BackgroundJobs();
  /** Code mode's sandbox, made on first use; its variables last as long as the session. */
  private scripts?: ScriptVM;

  constructor(private opts: AgentOptions) {
    this.profile = opts.profile ?? DEFAULT_PROFILE;
    this.mode = opts.mode ?? "ask";
    const system = this.systemPrompt();
    this.memory =
      opts.memory ?? new ConversationMemory({ systemPrompt: system, policy: POLICIES[this.profile.tier], contextWindow: opts.contextWindow ?? 32768 });
    this.trials = new Trials(this.memory.trials, (t) => this.memory.saveTrials(t));
    this.memory.setSystemPrompt(system);
    this.memory.setLimits(POLICIES[this.profile.tier], opts.contextWindow ?? 32768);
    // Not for a folder on another computer: its files aren't on this disk.
    if (opts.showWrittenPages !== false) this.memory.setOutliner((paths, max) => outlineFiles(opts.cwd, paths, max), (command) => shellPaths(opts.cwd, command));
    this.toolsByName = new Map([...opts.tools, proposePlanTool].map((t) => [t.name, t]));
    this.monitor = new SessionMonitor(this.profile.thresholds);
  }

  /** Models that write tool calls as text get the tools described in the system prompt. */
  private systemPrompt(): string {
    if (!this.profile.textTools) return this.opts.systemPrompt;
    return `${this.opts.systemPrompt}\n\n${describeToolsForText(this.opts.codeMode ? [makeReplTool(this.opts.tools)] : this.opts.tools)}`;
  }

  /** End of the session: stop background commands and free the script sandbox. */
  close() {
    this.background.stopAll();
    this.scripts?.dispose();
    this.scripts = undefined;
  }

  /** The whole conversation, nothing shortened. */
  get messages(): Message[] {
    return this.memory.messages;
  }

  setMode(mode: PermissionMode) {
    this.mode = mode;
  }

  /** The settings a conversation can change between turns. */
  get settings(): { model: string; contextWindow?: number; thinking?: ThinkingLevel } {
    return { model: this.opts.model, contextWindow: this.opts.contextWindow, thinking: this.opts.thinking };
  }

  /**
   * Switch model, thinking level or context window between turns. The
   * conversation, its memory and everything read so far carry over; memory
   * resizes to the new window, and a different-sized model gets its own help level.
   */
  configure(update: { provider?: Provider; model?: string; profile?: ModelProfile; contextWindow?: number; thinking?: ThinkingLevel | null; stepThinking?: AgentOptions["stepThinking"] | null; temperature?: number; sampling?: Sampling }) {
    if (update.provider) this.opts.provider = update.provider;
    if (update.model) {
      this.opts.model = update.model;
      // These belong to the model, not to the conversation.
      this.opts.temperature = update.temperature;
      this.opts.sampling = update.sampling;
    }
    if (update.contextWindow) this.opts.contextWindow = update.contextWindow;
    if (update.thinking !== undefined) this.opts.thinking = update.thinking ?? undefined;
    if (update.stepThinking !== undefined) this.opts.stepThinking = update.stepThinking ?? undefined;
    if (update.profile) {
      this.profile = update.profile;
      this.monitor = new SessionMonitor(this.profile.thresholds);
      this.memory.setSystemPrompt(this.systemPrompt());
    }
    this.memory.setLimits(POLICIES[this.profile.tier], this.opts.contextWindow ?? 32768);
  }

  /** A word to the model in the middle of its turn. (Models that write their calls as text get it as a message.) */
  private remind(text: string, images?: ImagePart[]) {
    this.memory.remind(text, !!this.opts.provider.returnsThinking && !this.profile.textTools, images);
  }

  /** Something the model should know at the start of the next turn (e.g. the person undid its changes). */
  addNote(note: string) {
    this.notes.push(note);
  }

  private runOpts: RunOptions = {};

  async *run(userText: string, signal?: AbortSignal, images?: ImagePart[], runOpts: RunOptions = {}): AsyncGenerator<AgentEvent> {
    this.runOpts = runOpts;
    this.recording = false;
    this.background.busy();
    let end: { reason: string; error?: string } | undefined;
    try {
      for await (const ev of this.turn(userText, signal, images)) {
        if (ev.type === "turn_end") end = { reason: ev.reason, error: ev.error };
        yield ev;
      }
    } catch (err) {
      end = { reason: "error", error: (err as Error).message };
      throw err;
    } finally {
      // Every turn that began has a recorded end, also one whose listener went away.
      if (this.recording) this.memory.endTurnRecord(end?.reason ?? "interrupted", end?.error);
      this.recording = false;
      this.runOpts = {};
      this.background.idleAfter(BACKGROUND_IDLE_MINUTES);
    }
  }

  /** The current turn has begun (and has a record to finish). */
  private recording = false;

  private async *turn(userText: string, signal?: AbortSignal, images?: ImagePart[]): AsyncGenerator<AgentEvent> {
    const hooks = this.opts.hooks;
    const sessionInfo = { session: this.memory.sessionId };
    let hookContext = "";
    if (hooks?.has("prompt")) {
      const h = await hooks.run("prompt", { ...sessionInfo, prompt: userText });
      for (const p of h.problems) yield { type: "notice", text: p };
      if (h.act) {
        yield { type: "notice", text: `A hook blocked this message: ${h.message}` };
        return yield { type: "turn_end", reason: "error", error: `Blocked by a hook: ${h.message}` };
      }
      if (h.output) hookContext = `\n\n[Context from a hook:]\n${h.output}`;
    }
    await this.memory.summarizeOld(this.opts.summarizer);
    const notes = this.notes.splice(0).map((n) => `[${n}]`);
    this.memory.beginTurn((notes.length ? `${notes.join("\n")}\n\n${userText}` : userText) + hookContext, images);
    this.memory.startTurnRecord({ model: `${this.opts.provider.id}:${this.opts.model}`, tier: this.profile.tier, thinking: this.opts.thinking, contextWindow: this.opts.contextWindow });
    this.recording = true;
    let roundNo = 0;
    let firstStep = true;
    let saidTooBig = false;
    let hookContinued = false;
    // A second of slack: some filesystems keep coarse modification times.
    const turnStarted = Date.now() - 1000;
    const small = this.profile.tier === "small";
    const plan = new PlanState(small);
    this.memory.setPlanView(() => (plan.steps.length ? plan.render() : ""));
    const st: TurnState = { plan, snapshotTaken: false, changedSomething: false, scripts: false, pageRan: false, savedMemory: false, madePage: false, htmlWritten: [], pagesShown: new Set(), queue: new EventQueue(), ...(this.opts.showWrittenPages !== false ? { watch: new FileWatch(this.opts.cwd) } : {}) };
    // Small models always plan first and wait for approval; others plan when the session is in plan mode.
    const planFirst = (this.runOpts.planFirst ?? this.opts.planFirst) !== false;
    // The session's mode as it is now: the person can change it while a turn runs. A run's own mode (a task's) stays.
    const sessionMode = () => this.runOpts.mode ?? this.mode;
    let seenMode = sessionMode();
    let turnMode: PermissionMode = small && planFirst && !this.opts.readOnly ? "plan" : seenMode;
    /** After a plan is approved: on in the mode the session is in now, or asking first if that is still plan mode. */
    const afterPlan = (): PermissionMode => {
      seenMode = sessionMode();
      return seenMode === "plan" ? "ask" : seenMode;
    };
    const ctx: ToolContext = {
      cwd: this.opts.cwd,
      readFiles: this.readFiles,
      allowedRoots: this.allowedRoots,
      scratchDir: this.opts.scratchDir,
      wrapShell: this.opts.wrapShell,
      ask: this.opts.ask,
      approvePlan: this.opts.approvePlan,
      memory: this.memory,
      background: this.background,
      lsp: this.opts.lsp,
      plan,
      signal,
    };
    if (turnMode === "plan") yield { type: "mode", mode: "plan", reason: small ? "small models plan first" : "session is in plan mode" };

    const textMode = this.profile.textTools;
    let emptyInARow = 0;
    let remindedUnfinished = false;
    let remindedUnchecked = false;
    let remindedMisfits = false;
    const pageFaults = new Set<string>();
    let textPlanAsked = false;
    let repeatsInARow = 0;
    let draftedLast = false;
    let lastRound = "";
    let sameRounds = 0;
    let justNoted = false;
    try {
      yield* this.askedFor(signal);
      yield* this.runPageFirst(st, signal);
      while (true) {
        if (signal?.aborted) return yield { type: "turn_end", reason: "aborted" };
        // A mode the person chose during the turn applies from this step on.
        if (sessionMode() !== seenMode) {
          seenMode = sessionMode();
          turnMode = seenMode;
        }
        const allTools = this.toolsFor(turnMode);
        ctx.mode = turnMode;
        // Before older output is cleared to make room, a step to keep in the working notes what is needed from it:
        // a model that has to read it all again later loses far more than this step costs. Never twice in a row.
        // The tools offered stay the same (they come first in the prompt: another list would cost reading it all
        // again), and every call runs: a step the model spends on a call it may not make costs a whole thought.
        const notesTool = this.toolsByName.get("working_notes");
        const schemas = textMode ? undefined : toSchemas(allTools);
        const toolTokens = schemas?.length ? estimateTokens(JSON.stringify(schemas)) : 0;
        const due: { seq: number; call: string }[] = !justNoted && notesTool && (!this.runOpts.only || this.runOpts.only(notesTool)) ? this.memory.clearingDue(toolTokens) : [];
        const noting: boolean = due.length > 0;
        justNoted = noting;
        if (noting) this.remind(noteFirst(due));
        const tools = allTools;
        const context = this.memory.context(toolTokens, { holdClearing: noting });
        const size = this.memory.lastSize;
        if (!size.fits && !saidTooBig) {
          saidTooBig = true;
          yield {
            type: "notice",
            text: `This may not fit the model's context window of ${this.opts.contextWindow ?? 32768} tokens: the conversation takes about ${size.tokens} and the descriptions of ${tools.length} tools about ${size.toolTokens}. A larger window or fewer MCP servers would help.`,
          };
        }
        if (turnMode === "plan") context.push({ role: "system", content: PLAN_NOTE });
        let text = "";
        let thinking = "";
        let calls: ToolCall[] = [];
        let stopReason: StopReason = "end";
        let usage: Usage | undefined;
        // A reply that goes round in circles is stopped as soon as it's noticed (see RepeatWatch).
        const thinkingWatch = new RepeatWatch();
        const textWatch = new RepeatWatch();
        const circleWatch = new CircleWatch();
        let circled = false;
        // Code written out in a thought is written twice (the file's call has it again) and lost when older output
        // is cleared, so the model writes it once more: a thought that drafts code is stopped, to write it with a tool.
        // (Not right after such a stop: the model then thinks as it does.)
        const canWrite = tools.some((t) => t.name === "write" || t.name === "edit");
        const codeWatch = canWrite && !draftedLast ? new CodeWatch() : undefined;
        let drafted = false;
        const round = new AbortController();
        const passAbort = () => round.abort();
        signal?.addEventListener("abort", passAbort);
        let repeated: "thinking" | "text" | undefined;
        const sentAt = Date.now();
        let firstMs: number | undefined;
        const recordRound = (outcome: string, error?: string) =>
          this.memory.addRoundRecord({
            round: ++roundNo, model: `${this.opts.provider.id}:${this.opts.model}`, outcome, error, toolCalls: calls.length, toolsOffered: tools.length,
            estTokens: size.tokens, estToolTokens: size.toolTokens, usage, firstMs, totalMs: Date.now() - sentAt,
          });
        // The person's level, else the step's: more thinking where the turn is planned than where it is carried out.
        const step = this.opts.stepThinking;
        const level = this.opts.thinking ?? (step ? (firstStep ? step.first : step.after) : undefined);
        firstStep = false;
        try {
          for await (const ev of this.opts.provider.chat({
            model: this.opts.model,
            messages: textMode ? toTextTranscript(context) : context,
            tools: schemas,
            contextWindow: this.opts.contextWindow,
            temperature: this.opts.temperature,
            sampling: samplingFor(this.opts.model, level, this.opts.sampling),
            thinking: level,
            signal: round.signal,
          })) {
            firstMs ??= Date.now() - sentAt;
            if (ev.type === "text") {
              text += ev.text;
              yield ev;
              // (Not for models that write their tool calls as text: a file they write may well repeat a passage.)
              if (!textMode && textWatch.add(ev.text)) {
                repeated = "text";
                break;
              }
            } else if (ev.type === "thinking") {
              thinking += ev.text;
              yield ev;
              if (codeWatch?.add(ev.text)) {
                drafted = true;
                break;
              }
              if (thinkingWatch.add(ev.text) || (circled = circleWatch.add(ev.text))) {
                repeated = "thinking";
                break;
              }
            } else if (ev.type === "tool_call") calls.push(ev.call);
            else if (ev.type === "done") {
              stopReason = ev.stopReason;
              usage = ev.usage;
            }
          }
        } catch (err) {
          recordRound(signal?.aborted ? "aborted" : "error", (err as Error).message);
          throw err;
        }
        this.memory.calibrate(usage?.inputTokens);
        recordRound(signal?.aborted ? "aborted" : repeated ? "repeated" : drafted ? "drafted" : stopReason);
        draftedLast = drafted;
        if (drafted && !signal?.aborted) {
          round.abort();
          signal?.removeEventListener("abort", passAbort);
          // What it thought stays (the draft too: it can copy from it into the file); the reminder says where it goes.
          this.memory.add({ role: "assistant", content: text, thinking: `${thinking.trimEnd()}${DRAFT_STOPPED}` });
          this.remind(DRAFT_NOTE);
          yield { type: "notice", text: "Athena was writing code in its thinking, so it was stopped and asked to write it to the file." };
          continue;
        }
        signal?.removeEventListener("abort", passAbort);
        if (repeated) {
          round.abort();
          // Often the repeated thought holds the tool call the model meant to make (once per repeat): make it, once.
          const meant = parseTextToolCalls(repeated === "thinking" ? thinking : text, this.toolsByName.keys());
          // Keep what it came to, each thing once: a loop left in the conversation starts itself again.
          if (repeated === "thinking") thinking = withoutRepeats(thinking) + STOPPED_THOUGHT;
          else text = text.slice(0, Math.max(textWatch.start, 0)).trimEnd();
          if (meant.calls.length) {
            calls = meant.calls.slice(0, 1);
            yield { type: "notice", text: "Athena's thinking was repeating itself around a tool call, so it was stopped and the call was made." };
          } else {
            repeatsInARow++;
            this.memory.add({ role: "assistant", content: text, thinking: thinking || undefined });
            if (repeatsInARow > 2) return yield { type: "turn_end", reason: "error", error: "The model kept repeating the same thought, so this reply was stopped. Send a message to continue, or try another model." };
            // Again right after: what is left of those thoughts is what starts them, so it is taken out altogether.
            if (repeatsInARow > 1) this.memory.dropThoughts(STOPPED_THOUGHT);
            const page = await this.pageNow(st, signal);
            this.remind(
              (circled
                ? "[Your last thought kept going over the same ground, so it was stopped. What has to be calculated or traced, let the computer work out: run the project's own code on the numbers in question with a short script, or print them, and read the result. Make that tool call now, or give your answer.]"
                : "[Your last reply kept repeating the same thought word for word, so it was stopped. Don't think it through again: make your next tool call now, as an actual tool call (not written inside your thinking), or give your answer.]") + page,
            );
            yield { type: "notice", text: "Athena's reply was repeating itself, so it was stopped and asked to go on." };
            continue;
          }
        } else repeatsInARow = 0;

        // Text-mode models write their calls as text; native models sometimes leak them as text too.
        if (!calls.length && text) {
          const parsed = parseTextToolCalls(text, this.toolsByName.keys());
          if (parsed.calls.length) {
            calls = parsed.calls;
            text = parsed.text;
          }
        }
        // A reply that only repeats Athena's note on a turn says nothing: it counts as empty (below).
        text = withoutTurnNotes(text);
        this.memory.add({ role: "assistant", content: text, toolCalls: calls.length ? calls : undefined, thinking: thinking || undefined });
        yield { type: "round_end", usage, stopReason };
        // A note-taking step that ends with nothing is no answer: the task goes on, now with room made. (One that ends
        // in words is the answer: the model had what it needed.)
        if (noting && !calls.length && !text.trim()) continue;

        // A reply with no words and no tool call is not an answer (often the model
        // thought itself out of room, or its output got cut). Never end a turn on it silently.
        if (!calls.length && !text.trim()) {
          if (stopReason === "max_tokens") {
            return yield { type: "turn_end", reason: "error", error: "The model ran out of room before replying (its context window or output limit is full)." };
          }
          emptyInARow++;
          if (emptyInARow > 2) return yield { type: "turn_end", reason: "error", error: "The model kept returning empty replies." };
          this.remind("[Your last reply was empty. Continue the task: make your next tool call, or give your final answer.]");
          yield { type: "notice", text: "Athena's reply came back empty, so it was asked to continue." };
          continue;
        }
        emptyInARow = 0;
        if (!calls.length) {
          // Plan mode: a plan written as a reply (numbered steps, no propose_plan) goes to the person like a proposed
          // one, so approving it unlocks changes the same way. Once a turn; a declined one comes back to be revised.
          const textPlan = turnMode === "plan" && !textPlanAsked && this.opts.approvePlan ? planFromText(text) : undefined;
          if (textPlan) {
            textPlanAsked = true;
            const call: ToolCall = { id: `text-plan-${this.memory.currentTurn}`, name: "propose_plan", args: textPlan };
            this.memory.add({ role: "assistant", content: "", toolCalls: [call] });
            yield { type: "tool_start", call };
            const started = Date.now();
            const result = await this.runTool(call, ctx, turnMode);
            yield { type: "tool_end", call, result, ms: Date.now() - started };
            this.memory.add({ role: "tool", toolCallId: call.id, toolName: call.name, content: result.content, isError: result.isError });
            yield { type: "plan", steps: plan.steps.map((s) => ({ ...s })) };
            if (!result.isError) {
              turnMode = afterPlan();
              yield { type: "mode", mode: turnMode, reason: "plan approved" };
            }
            continue;
          }
          // Also what changed while nothing was looking (a background command, a helper).
          if (st.watch) this.noteChanges(await st.watch.changes(), st);
          // Files that don't fit together can't work: said once, with what is really there.
          if (st.scripts && this.opts.showWrittenPages !== false && !remindedMisfits) {
            const found = await misfits(this.opts.cwd).catch(() => []);
            if (found.length) {
              remindedMisfits = true;
              this.remind(`[Some files don't fit together yet:\n${shown(found)}\nFix these, or say why they're fine, before you finish.]`);
              yield { type: "notice", text: `Athena was told that ${found.length === 1 ? "one thing doesn't" : `${found.length} things don't`} fit together between files.` };
              continue;
            }
          }
          // For what was made in this very turn: now there are files to check.
          if (st.scripts && (yield* this.askedFor(signal))) st.pageRan = false;
          // A page that doesn't work isn't done. Said as long as something new is wrong with it; the same thing once.
          if (st.scripts && !st.pageRan && this.opts.runPage) {
            yield { type: "notice", text: "Athena is running the page to see whether it works." };
            // One that is already running, or has run since the last change, counts.
            const c = await (st.pageRun ?? this.startPageRun(st, signal)).done;
            st.pageRun = undefined;
            if (signal?.aborted) return yield { type: "turn_end", reason: "aborted" };
            st.pageRan = true;
            if (c) st.pageSaid = pageGist(c);
            const vain = c ? await this.pageHeard(c) : "";
            if (c?.verdict === "yes" && vain) {
              plan.record("run");
              this.remind(vain);
              yield { type: "notice", text: "Athena was asked about earlier changes that didn't fix the page." };
              continue;
            }
            if (c?.verdict === "yes") plan.record("run");
            else if (c?.verdict === "no" && !pageFaults.has(faultKey(c))) {
              pageFaults.add(faultKey(c));
              this.remind(`[Before you finish, it was run, and it doesn't work yet.\n${c.report}\nFix this, or say plainly in your answer that it doesn't work.]`);
              yield { type: "notice", text: `The page doesn't work yet (${c.faults[0]?.text.trim().split("\n")[0]?.slice(0, 120) ?? "see the report"}), so Athena was told.` };
              continue;
            }
          }
          // Working isn't looking right: a model that sees looks at what it made, once for each state of it.
          if (st.scripts && this.opts.runPage && this.opts.seesResults?.() && !st.looked) {
            const c = await this.opts.runPage(st.htmlWritten, signal).catch(() => undefined);
            if (signal?.aborted) return yield { type: "turn_end", reason: "aborted" };
            st.looked = true;
            const images = c && this.screen(c, st);
            if (images) {
              this.remind("[Before you finish: the picture is what the page looks like now, after a click and a few steps. Compare it with what the person asked for and said is wrong. If it doesn't look like that, go on; if it does, finish your answer.]", images);
              yield { type: "notice", text: "Athena was shown what the page looks like before finishing." };
              continue;
            }
          }
          // All but the largest models: changed files that nothing has run since get one reminder (done means seen working).
          if (this.profile.tier !== "large" && plan.changedSinceRun.length && !remindedUnchecked) {
            remindedUnchecked = true;
            this.remind(`[You changed ${plan.changedSinceRun.join(", ")} and nothing has run successfully since. Run the tests or the program and check the output before you finish, or say why it can't be run.]`);
            yield { type: "notice", text: `Athena was reminded to run what it changed (${plan.changedSinceRun.join(", ")}) before finishing.` };
            continue;
          }
          // One reminder when an approved plan still has open steps; after that the model's answer stands.
          const open = plan.unfinished();
          if (open.length && !remindedUnfinished) {
            remindedUnfinished = true;
            this.remind(`[These plan steps are not marked done: ${open.map((s) => `"${s.text}"`).join(", ")}. Continue with them, or if you stopped on purpose, say why in your answer.]`);
            yield { type: "notice", text: `Athena was reminded that ${open.length === 1 ? "a plan step wasn't" : `${open.length} plan steps weren't`} marked done.` };
            continue;
          }
          if (hooks?.has("turn_end")) {
            const h = await hooks.run("turn_end", { ...sessionInfo, continued: hookContinued, answer: text });
            for (const p of h.problems) yield { type: "notice", text: p };
            if (h.act) {
              hookContinued = true;
              yield { type: "notice", text: `A hook asked to continue: ${h.message}` };
              this.remind(`[A hook asked you to continue:]\n${h.message}`);
              continue;
            }
          }
          // What the model made is what the person sees: the .html files it wrote open as pages, and then (as when it
          // made a page or a document) no page is made from its answer on top of them.
          for (const rel of st.htmlWritten.filter((p) => !st.pagesShown.has(p))) {
            st.madePage = true;
            yield { type: "page", path: rel, title: await pageTitle(path.join(this.opts.cwd, rel)) };
          }
          const files = st.changedSomething ? await findMadeFiles(this.opts.cwd, turnStarted).catch(() => []) : [];
          if (this.opts.autoPage && !st.madePage && !files.length && text.trim()) {
            const page = await this.opts.autoPage(userText, text).catch(() => undefined);
            if (page) {
              // Recorded like a page Athena made, so the conversation (and its history) knows about it.
              const id = `auto-page-${this.memory.currentTurn}`;
              this.memory.add({ role: "assistant", content: "", toolCalls: [{ id, name: "page", args: { ...page.args, auto: true } }] });
              this.memory.add({ role: "tool", toolCallId: id, toolName: "page", content: `Made the page ${page.path} ("${page.title}") from the answer above; the person sees it now.` });
              yield { type: "page", path: page.path, title: page.title, fromAnswer: true };
            }
          }
          if (files.length) yield { type: "files", files };
          if (this.opts.remember) {
            const saved = await this.opts.remember(userText, st.savedMemory).catch(() => []);
            for (const text of saved) yield { type: "remembered", text };
          }
          return yield { type: "turn_end", reason: "done" };
        }

        const results: string[] = [];
        for (const call of calls) {
          if (signal?.aborted) {
            this.memory.add({ role: "tool", toolCallId: call.id, toolName: call.name, content: "Stopped by the person before this ran.", isError: true });
            continue;
          }
          // A run that has finished is told, also when this call makes it a thing of the past.
          const early = st.pageRun?.finished ? st.pageRun : undefined;
          const made = yield* this.execute(call, ctx, turnMode, st);
          const news = early && st.pageRun !== early && call.name !== "run_page" ? await this.pageNews(st, early) : await this.pageNews(st);
          const about = news.text;
          // First: at the end of a long result it isn't taken in.
          const result = about ? { ...made, content: `${about}\n\n${made.content}` } : made;
          const images = news.images ?? (made.pageCheck && this.screen(made.pageCheck, st));
          this.memory.add({ role: "tool", toolCallId: call.id, toolName: call.name, content: result.content, isError: result.isError, ...(images ? { images } : {}) });
          results.push(made.content);
          if (call.name === "propose_plan" && !result.isError && turnMode === "plan") {
            turnMode = afterPlan();
            yield { type: "mode", mode: turnMode, reason: "plan approved" };
          }
        }
        // The very same round over and over: seeing it many times is what makes a model do it again. One of them stays
        // in what it sees, with how often it was made and what is really the case now.
        const round_ = JSON.stringify([calls.map((c) => [c.name, c.args]), results.map((r) => r.replace(/\d+/g, "#"))]);
        sameRounds = round_ === lastRound ? sameRounds + 1 : 1;
        lastRound = round_;
        if (sameRounds >= SAME_ROUNDS) {
          const page = await this.pageNow(st, signal);
          this.memory.foldRound(sameRounds, `[This exact call has been made ${sameRounds} times in a row now, each time with this result; only the last one is kept here. It changes nothing any more, so whatever is still wrong has another cause.]${page}`);
          yield { type: "notice", text: `Athena made the same call ${sameRounds} times in a row with the same result, so it was told, with how things are now.` };
        }
      }
    } catch (err) {
      if (signal?.aborted) return yield { type: "turn_end", reason: "aborted" };
      return yield { type: "turn_end", reason: "error", error: (err as Error).message };
    } finally {
      st.pageRun?.stop();
    }
  }

  /** What the person asked for, made into checks (once for a conversation). */
  private async *askedFor(signal?: AbortSignal): AsyncGenerator<AgentEvent, boolean> {
    if (!this.opts.writeChecks || this.opts.readOnly) return false;
    const said = this.memory.messages.filter((m) => m.role === "user").map((m) => m.content).join("\n\n");
    const write = await this.opts.writeChecks(said, signal).catch(() => undefined);
    if (!write) return false;
    yield { type: "notice", text: "Athena is turning what you asked for into checks it can run." };
    const says = await write().catch(() => [] as string[]);
    yield { type: "notice", text: says.length ? `Athena will check that:\n${says.map((s) => `- ${s}`).join("\n")}` : "There was nothing Athena could check by running it." };
    return says.length > 0;
  }

  /** The project's page, run before the model starts: in the conversation like a run it asked for itself. */
  private async *runPageFirst(st: TurnState, signal?: AbortSignal): AsyncGenerator<AgentEvent> {
    const tool = this.toolsByName.get("run_page");
    if (!this.opts.runPage || !tool || (this.runOpts.only && !this.runOpts.only(tool))) return;
    const job = this.opts.pageTarget?.();
    if (!job) return;
    const call: ToolCall = { id: `page-first-${this.memory.currentTurn}`, name: "run_page", args: { ...(job.page ? { page: job.page } : {}), ...(job.command ? { command: job.command } : {}) } };
    yield { type: "tool_start", call };
    const started = Date.now();
    const run = this.startPageRun(st, signal);
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([run.done, new Promise((r) => (timer = setTimeout(r, PAGE_WAIT_MS)))]);
    clearTimeout(timer);
    const c = run.check;
    const content = c ? `Run by itself as this turn starts (nothing has been changed yet).\n${c.report}` : run.finished ? "The page couldn't be run." : "The page is still running.";
    yield { type: "tool_end", call, result: { content, isError: c?.verdict === "no" }, ms: Date.now() - started };
    if (!c || c.verdict === "unknown" || signal?.aborted) return;
    st.pageRun = undefined;
    st.pageSaid = pageGist(c);
    const images = this.screen(c, st);
    const vain = await this.pageHeard(c); // (what a person fixed by hand in between, say)
    this.memory.add({ role: "assistant", content: "", toolCalls: [call] });
    this.memory.add({ role: "tool", toolCallId: call.id, toolName: call.name, content: vain ? `${content}\n${vain}` : content, isError: c.verdict === "no", ...(images ? { images } : {}) });
  }

  /** What the page looks like, for a model that sees; not the same picture twice. */
  private screen(c: PageCheck, st: TurnState): ImagePart[] | undefined {
    if (!c.screen || this.profile.textTools || !this.opts.seesResults?.()) return undefined;
    const key = createHash("sha256").update(c.screen).digest("hex");
    if (st.screenSeen === key) return undefined;
    st.screenSeen = key;
    st.looked = true;
    return [{ mediaType: "image/jpeg", data: c.screen, name: "what the page looks like" }];
  }

  /** The model hears of a run: the next is compared with it. Gives the changes that were tried in vain, when their fault is gone. */
  private async pageHeard(c: PageCheck): Promise<string> {
    c.told?.();
    if (c.verdict === "unknown") return "";
    return leftover(this.opts.cwd, this.trials.saw(c.verdict === "no" ? faultKey(c) : undefined));
  }

  private startPageRun(st: TurnState, signal?: AbortSignal): PageRun {
    st.pageRun?.stop();
    const ac = new AbortController();
    const pass = () => ac.abort();
    if (signal?.aborted) pass();
    signal?.addEventListener("abort", pass, { once: true });
    const run: PageRun = {
      finished: false,
      stop: pass,
      done: this.opts.runPage!(st.htmlWritten, ac.signal)
        .catch(() => undefined)
        .then((c) => {
          signal?.removeEventListener("abort", pass);
          run.finished = true;
          return (run.check = ac.signal.aborted ? undefined : c);
        }),
    };
    return (st.pageRun = run);
  }

  /** After a change: run the page meanwhile, once the files fit together (half of a change doesn't work anyway). */
  private async rerunPage(st: TurnState, signal?: AbortSignal): Promise<void> {
    st.pageRun?.stop();
    st.pageRun = undefined;
    if (!this.opts.runPage || !this.opts.pageTarget || !st.scripts || this.opts.showWrittenPages === false) return;
    if ((await misfits(this.opts.cwd).catch(() => [""])).length) return;
    this.startPageRun(st, signal);
  }

  /** When a thought goes in circles: something new to go by, how the page really runs now. */
  private async pageNow(st: TurnState, signal?: AbortSignal): Promise<string> {
    const tool = this.toolsByName.get("run_page");
    if (!st.scripts || !tool || !this.opts.runPage || !this.opts.pageTarget?.()) return "";
    const c = await (st.pageRun ?? this.startPageRun(st, signal)).done;
    st.pageRun = undefined;
    if (!c || c.verdict === "unknown") return "";
    st.pageSaid = pageGist(c);
    const vain = await this.pageHeard(c);
    return `\n[How the page runs with the files as they are now: ${c.report.slice(0, 2500)}]${vain ? `\n${vain}` : ""}`;
  }

  /** For the next result: how the page runs since the last change, when that is news. */
  private async pageNews(st: TurnState, past?: PageRun): Promise<{ text: string; images?: ImagePart[] }> {
    const run = past ?? st.pageRun;
    if (!run?.finished) return { text: "" };
    const c = run.check;
    const when = past ? "as they were before this call" : "as they are now";
    if (!past) st.pageRun = undefined;
    if (!c || c.verdict === "unknown") return { text: "" };
    if (c.verdict === "yes" && !past) {
      st.plan.record("run");
      st.pageRan = true;
    }
    const vain = await this.pageHeard(c);
    if (st.pageSaid === pageGist(c) && !looksDifferent(c)) return { text: c.verdict === "no" ? `[The page was run again with the files ${when}: the same faults as before, and the picture is about the same.]` : "" };
    st.pageSaid = pageGist(c);
    const images = this.screen(c, st);
    return { text: `[The page was run with the files ${when}. ${c.report.slice(0, 2500)}]${vain ? `\n${vain}` : ""}${images ? `\n[The picture with this result is what the page ${past ? "looked like then" : "looks like now"}.]` : ""}`, images };
  }

  /**
   * One tool call, start to finish: hooks, the undo snapshot, the checks in runTool, the monitor's notes and the
   * plan's record. Direct calls and the calls a script makes both come through here.
   */
  private async *execute(call: ToolCall, ctx: ToolContext, mode: PermissionMode, st: TurnState, parent?: string): AsyncGenerator<AgentEvent, ToolResult> {
    const hooks = this.opts.hooks;
    const sessionInfo = { session: this.memory.sessionId };
    yield { type: "tool_start", call, parent };
    const started = Date.now();
    const tool = this.toolsByName.get(call.name);
    const changes = !!tool && !tool.readOnly && !(call.name === "bash" && isReadOnlyCommand(String(call.args.command ?? "")));
    if (changes) st.changedSomething = true;
    if (call.name === "memory") st.savedMemory = true;
    if (call.name === "page" || call.name === "research") st.madePage = true;
    if (changes && !st.snapshotTaken && this.opts.snapshot) {
      st.snapshotTaken = true;
      await this.opts.snapshot(this.memory.currentTurn).catch(() => undefined); // undo is a convenience; never block work on it
    }
    if (changes) await st.watch?.start();
    let raw: ToolResult | undefined;
    if (hooks?.has("before_tool")) {
      const h = await hooks.run("before_tool", { ...sessionInfo, tool: call.name, args: call.args }, call.name);
      for (const p of h.problems) yield { type: "notice", text: p };
      if (h.act) raw = { content: `Blocked by a hook: ${h.message}`, isError: true };
    }
    // Its own context: calls a script makes can run at the same time, each with its own progress line.
    const callCtx: ToolContext = {
      ...ctx,
      progress: this.opts.onToolProgress ? (text) => this.opts.onToolProgress!(call, text) : undefined,
      runScript: call.name === REPL_TOOL && this.opts.codeMode ? (code) => this.runScript(code, call, callCtx, mode, st) : undefined,
    };
    raw ??= yield* this.whileRunning(this.runTool(call, callCtx, mode), st.queue);
    if (hooks?.has("after_tool") && !raw.content.startsWith("Blocked by a hook")) {
      const h = await hooks.run("after_tool", { ...sessionInfo, tool: call.name, args: call.args, result: raw.content, is_error: !!raw.isError }, call.name);
      for (const p of h.problems) yield { type: "notice", text: p };
      if (h.act) raw = { ...raw, content: `${raw.content}\n\n[A hook says:] ${h.message}` };
    }
    // Files changed another way than by write and edit get the same checks, and count the same.
    let filesChanged = false;
    if (changes && st.watch) {
      const diff = await st.watch.changes();
      if (!OWN_CHECKS.has(call.name) && diff.same.length && !diff.changed.length && !diff.deleted.length) {
        raw = { ...raw, content: `${raw.content}\n\n[This wrote ${diff.same.slice(0, 8).map((p) => path.relative(this.opts.cwd, p)).join(", ")} again with the same content as before, so nothing changed.]` };
      }
      if (!OWN_CHECKS.has(call.name) && (diff.changed.length || diff.deleted.length)) {
        filesChanged = true;
        this.noteChanges(diff, st);
        const about = await this.aboutChanges(diff, ctx);
        raw = { ...raw, content: `${raw.content}\n\n${about}` };
      }
    }
    if (raw.pageCheck) {
      const vain = await this.pageHeard(raw.pageCheck);
      if (vain) raw = { ...raw, content: `${raw.content}\n${vain}` };
    }
    if (!raw.isError && (call.name === "edit" || call.name === "write")) {
      const p = path.relative(this.opts.cwd, path.resolve(this.opts.cwd, String(call.args.path ?? ""))).split(path.sep).join("/");
      this.trials.changed(call.name === "edit" ? { path: p, from: String(call.args.old_text ?? ""), to: String(call.args.new_text ?? "") } : { path: p });
    }
    const note = this.monitor.observe(call, raw, tool, !!tool && !tool.readOnly && !raw.isError);
    const result = note ? { ...raw, content: raw.content + note } : raw;
    yield { type: "tool_end", call, result, ms: Date.now() - started, parent };
    if (result.page && !result.isError) {
      st.madePage = true;
      st.pagesShown.add(result.page.path);
      yield { type: "page", ...result.page };
    }
    if (result.files?.length && !result.isError) {
      st.madePage = true;
      yield { type: "files", files: result.files };
    }
    if (!raw.isError && CHANGE_TOOLS.has(call.name) && /\.(m?js|html?)$/i.test(String(call.args.path ?? ""))) st.scripts = true;
    if (!raw.isError && (call.name === "write" || call.name === "edit") && this.opts.showWrittenPages !== false) {
      const rel = path.relative(this.opts.cwd, path.resolve(this.opts.cwd, String(call.args.path ?? "")));
      if (/\.html?$/i.test(rel) && !rel.startsWith("..") && !path.isAbsolute(rel) && !st.htmlWritten.includes(rel)) st.htmlWritten.push(rel);
    }

    // Track work for the plan's done-means-checked rule.
    const plan = st.plan;
    if (!raw.isError && (CHANGE_TOOLS.has(call.name) || filesChanged)) st.looked = false;
    if (!raw.isError && (CHANGE_TOOLS.has(call.name) || changes)) st.pageRan = false;
    if (call.name === "run_page") {
      st.pageRan = true;
      if (raw.pageCheck) st.pageSaid = pageGist(raw.pageCheck);
      st.pageRun?.stop();
      st.pageRun = undefined;
    }
    if (!raw.isError && CHANGE_TOOLS.has(call.name)) plan.record("change", String(call.args.path ?? ""));
    // A successful make_file built the file from its content: that is the check.
    // (A command that changed code is a change, whatever else it ran: the code as it is now hasn't run yet.)
    else if (!raw.isError && ((call.name === "bash" && !filesChanged && !isReadOnlyCommand(String(call.args.command ?? ""))) || call.name === "make_file" || call.name === "run_page")) plan.record("run");
    else if (call.name !== REPL_TOOL && !filesChanged) plan.record("other");
    // (A command that looks like it might change something, but changed nothing, leaves the page as it was.)
    if (!raw.isError && (filesChanged || CHANGE_TOOLS.has(call.name))) await this.rerunPage(st, ctx.signal);
    if (call.name === "todo" || call.name === "propose_plan") yield { type: "plan", steps: plan.steps.map((s) => ({ ...s })) };
    return result;
  }

  /** Changed files count as the turn's work, however they were changed. */
  private noteChanges(diff: Changes, st: TurnState) {
    if (!diff.changed.length && !diff.deleted.length) return;
    st.changedSomething = true;
    st.pageRan = false;
    st.looked = false;
    st.pageRun?.stop();
    st.pageRun = undefined;
    const rel = (p: string) => path.relative(this.opts.cwd, p).split(path.sep).join("/");
    for (const p of [...diff.changed, ...diff.deleted]) if (/\.(m?js|html?)$/i.test(p)) st.scripts = true;
    for (const p of diff.changed) if (/\.html?$/i.test(p) && !st.htmlWritten.includes(rel(p))) st.htmlWritten.push(rel(p));
    for (const p of diff.changed.slice(0, 12)) st.plan.record("change", rel(p));
  }

  /** For the result of the command that changed them: which files, and what is wrong with them now. */
  private async aboutChanges(diff: Changes, ctx: ToolContext): Promise<string> {
    const rel = (p: string) => path.relative(this.opts.cwd, p);
    const list = (ps: string[]) => ps.slice(0, 8).map(rel).join(", ") + (ps.length > 8 ? ` and ${ps.length - 8} more` : "");
    const problems: string[] = [];
    const looked = diff.changed.slice(0, 6);
    for (const p of looked) {
      const bad = await fileProblems(ctx, p).catch(() => "");
      if (bad) problems.push(`${rel(p)}: ${bad}`);
    }
    const what = [diff.changed.length ? `changed ${list(diff.changed)}` : "", diff.deleted.length ? `deleted ${list(diff.deleted)}` : ""].filter(Boolean).join(" and ");
    if (problems.length) return `[This ${what}. There is a problem to fix:\n${problems.join("\n").slice(0, 2500)}]`;
    return `[This ${what}. No problems found${diff.changed.length > looked.length ? " in those checked" : ""}.]`;
  }

  /** Wait for a tool, passing on the events of the calls its script makes as they happen. */
  private async *whileRunning<T>(work: Promise<T>, queue: EventQueue): AsyncGenerator<AgentEvent, T> {
    let done = false;
    const settled = work.finally(() => (done = true));
    settled.catch(() => undefined);
    while (true) {
      for (const ev of queue.drain()) yield ev;
      if (done) return await settled;
      await Promise.race([settled.catch(() => undefined), queue.next()]);
    }
  }

  /** Code mode: run a repl script. Each tool call it makes is a full call of its own (execute), shown under the repl call. */
  private async runScript(code: string, parent: ToolCall, ctx: ToolContext, mode: PermissionMode, st: TurnState): Promise<ToolResult> {
    const only = this.runOpts.only;
    const allowed = (only ? this.opts.tools.filter(only) : this.opts.tools).filter((t) => t.name !== REPL_TOOL);
    const callable = new Map(allowed.map((t) => [t.name, t]));
    // A script can make calls side by side; questions to the person still come one at a time.
    let asking: Promise<unknown> = Promise.resolve();
    const ask = (req: PermissionRequest) => {
      const answer = asking.then(() => ctx.ask(req));
      asking = answer.catch(() => undefined);
      return answer;
    };
    const inner: ToolContext = { ...ctx, ask, runScript: undefined };
    this.scripts ??= new ScriptVM();
    return this.scripts.execute(code, [...callable.keys()], {
      signal: ctx.signal,
      describe: (name) => {
        const t = callable.get(name);
        return t && `${t.description}\n\nInput schema: ${JSON.stringify(t.parameters)}`;
      },
      callTool: async (name, args) => {
        if (!callable.has(name)) return { content: `There is no tool named "${name}" for scripts. Tools: ${[...callable.keys()].join(", ")}.`, isError: true };
        const call: ToolCall = { id: newCallId(), name, args };
        const run = this.execute(call, inner, mode, st, parent.id);
        for (let r = await run.next(); ; r = await run.next()) {
          if (r.done) return r.value;
          st.queue.push(r.value);
        }
      },
    });
  }

  /** Plan mode offers only what can look around, plus propose_plan. Other modes offer everything else. */
  private directTools(mode: PermissionMode): Tool[] {
    const only = this.runOpts.only;
    const tools = only ? this.opts.tools.filter(only) : this.opts.tools;
    const looking = tools.filter((t) => t.readOnly || t.name === "bash");
    if (this.opts.readOnly) return looking;
    if (mode === "plan") return [...looking, proposePlanTool];
    return tools;
  }

  /** What the model is offered this round. Code mode: the repl tool (whose scripts call the rest), and propose_plan in plan mode. */
  private toolsFor(mode: PermissionMode): Tool[] {
    const direct = this.directTools(mode);
    if (!this.opts.codeMode) return direct;
    const repl = makeReplTool(direct.filter((t) => t !== proposePlanTool));
    this.toolsByName.set(REPL_TOOL, repl);
    return [repl, ...direct.filter((t) => t === proposePlanTool)];
  }

  private async runTool(call: ToolCall, ctx: ToolContext, mode: PermissionMode): Promise<ToolResult> {
    // Having seen reminders come as the result of a call, a model may make that call itself. Nothing is wrong with that.
    if (call.name === REMINDER) return { content: "There are no reminders. Go on with the task, or give your final answer." };
    const tool = this.toolsByName.get(call.name);
    if (!tool || (this.runOpts.only && !this.runOpts.only(tool) && tool !== proposePlanTool && tool.name !== REPL_TOOL)) {
      return { content: `There is no tool named "${call.name}" here. Available tools: ${this.toolsFor(mode).map((t) => t.name).join(", ")}.`, isError: true };
    }
    if (call.parseError) return { content: `The arguments for ${call.name} could not be read: ${call.parseError}. Send them again as a JSON object.`, isError: true };
    const checked = validateArgs(tool.parameters, call.args);
    if (checked.error) return { content: checked.error, isError: true };
    // A note that stands for cleared text must never end up in a file in place of that text.
    const copied = tool.readOnly ? undefined : this.memory.copiedStandIn(checked.args);
    if (copied) {
      return {
        content: `Nothing was changed: these arguments contain a note that stands for text cleared from view ("cleared to save space"), not the text itself. ${
          typeof checked.args.path === "string" ? `Read ${checked.args.path} to see it as it is now, or open` : "Open"
        } ${copied} with recall, then send the real text.`,
        isError: true,
      };
    }
    if (this.opts.readOnly && !allowedInPlan(tool.name, tool.readOnly, checked.args)) {
      return { content: "This agent can only look, not change anything. Report what should be changed instead.", isError: true };
    }
    if (mode === "plan" && !allowedInPlan(tool.name, tool.readOnly, checked.args)) {
      return { content: "Nothing can be changed in plan mode. Call propose_plan with your steps first; once it's approved you can make changes.", isError: true };
    }
    if (mode !== "plan" && call.name === "propose_plan") {
      return { content: "You can already make changes; use todo to track your steps.", isError: true };
    }
    const reason = this.runOpts.preapproved?.(tool.name) ? undefined : modeApproval(mode, tool.name, tool.readOnly, checked.args);
    if (reason) {
      const summary = tool.name === "bash" ? String(checked.args.command) : `${tool.name} ${String(checked.args.path ?? checked.args.question ?? "")}`;
      // One question per call: when the tool would ask about this very thing itself, its reason goes along.
      const own = tool.alwaysAsks?.(checked.args, ctx);
      if (!(await ctx.ask({ tool: tool.name, summary, reason: own ? `${reason} ${own}` : reason }))) {
        return { content: "The person declined this. Ask them how they'd like to proceed, or find another way.", isError: true };
      }
      if (own) {
        const ask = ctx.ask;
        let answered = false;
        ctx = {
          ...ctx,
          ask: (req) => {
            // Only the question that was just answered, once; anything else is asked.
            if (!answered && req.tool === tool.name && req.reason === own) {
              answered = true;
              return Promise.resolve(true);
            }
            return ask(req);
          },
        };
      }
    }
    try {
      return await tool.run(checked.args, ctx);
    } catch (err) {
      return { content: `${call.name} failed: ${(err as Error).message}`, isError: true };
    }
  }
}

/** What comes before older output is cleared: which, and what to keep from it. */
function noteFirst(due: { seq: number; call: string }[]): string {
  const list = due.slice(0, 25).map((d) => `- ${d.call} (recall id m${d.seq})`).join("\n") + (due.length > 25 ? `\n- and ${due.length - 25} more` : "");
  return `[To make room, the output of these calls is cleared from view after this step (recall can still open it), and the thinking that led to them goes with it:\n${list}\nIn this step, keep in your working notes what you will need from them: what each file offers and the details you will use (names, signatures, line numbers), and any design or decision you worked out, so you don't have to work it out again. Then go on with the task as usual.]`;
}
