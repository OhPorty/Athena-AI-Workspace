// The agent turn: send the conversation to the model, run the tools it calls,
// feed the results back, repeat until it answers without calling a tool.
// There is deliberately no cap on rounds or tool calls (a turn ends when the
// model is done, or when the person stops it).

import { SessionMonitor } from "../adapt/monitor.ts";
import { THRESHOLDS, type ModelProfile } from "../adapt/profile.ts";
import { findMadeFiles, type MadeFile } from "../files/made.ts";
import { describeToolsForText, parseTextToolCalls, toTextTranscript } from "../adapt/textcalls.ts";
import type { Hooks } from "../extensions/hooks.ts";
import { ConversationMemory, POLICIES } from "../memory/memory.ts";
import type { Summarizer } from "../memory/summarize.ts";
import { allowedInPlan, isReadOnlyCommand, modeApproval, type PermissionMode } from "../permissions/modes.ts";
import type { ImagePart, Message, Provider, StopReason, ThinkingLevel, ToolCall, Usage } from "../providers/types.ts";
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
  | { type: "tool_start"; call: ToolCall }
  | { type: "tool_end"; call: ToolCall; result: ToolResult; ms: number }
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
  /** Thinking level for models that think. Undefined leaves it to the model. */
  thinking?: ThinkingLevel;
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
}

const DEFAULT_PROFILE: ModelProfile = { tier: "standard", textTools: false, thresholds: THRESHOLDS.standard, why: "default" };

const PLAN_NOTE =
  "[Plan mode: you can look around with read-only tools, but you cannot change anything yet. If the request needs changes, look at what you need to, then call propose_plan with the steps and wait for approval. If it needs no changes, just answer.]";

const CHANGE_TOOLS = new Set(["write", "edit", "rename"]);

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

export class Agent {
  readonly memory: ConversationMemory;
  profile: ModelProfile;
  /** The session's permission mode; change it any time with setMode. */
  mode: PermissionMode;
  private readFiles = new Map<string, number>();
  private allowedRoots: string[] = [];
  private toolsByName: Map<string, Tool>;
  private monitor: SessionMonitor;
  private notes: string[] = [];
  /** Background commands live as long as the session, across turns. */
  readonly background = new BackgroundJobs();

  constructor(private opts: AgentOptions) {
    this.profile = opts.profile ?? DEFAULT_PROFILE;
    this.mode = opts.mode ?? "ask";
    const system = this.profile.textTools ? `${opts.systemPrompt}\n\n${describeToolsForText(opts.tools)}` : opts.systemPrompt;
    this.memory =
      opts.memory ?? new ConversationMemory({ systemPrompt: system, policy: POLICIES[this.profile.tier], contextWindow: opts.contextWindow ?? 32768 });
    this.memory.setSystemPrompt(system);
    this.memory.setLimits(POLICIES[this.profile.tier], opts.contextWindow ?? 32768);
    this.toolsByName = new Map([...opts.tools, proposePlanTool].map((t) => [t.name, t]));
    this.monitor = new SessionMonitor(this.profile.thresholds);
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
  configure(update: { provider?: Provider; model?: string; profile?: ModelProfile; contextWindow?: number; thinking?: ThinkingLevel | null }) {
    if (update.provider) this.opts.provider = update.provider;
    if (update.model) this.opts.model = update.model;
    if (update.contextWindow) this.opts.contextWindow = update.contextWindow;
    if (update.thinking !== undefined) this.opts.thinking = update.thinking ?? undefined;
    if (update.profile) {
      this.profile = update.profile;
      this.monitor = new SessionMonitor(this.profile.thresholds);
      const system = this.profile.textTools ? `${this.opts.systemPrompt}\n\n${describeToolsForText(this.opts.tools)}` : this.opts.systemPrompt;
      this.memory.setSystemPrompt(system);
    }
    this.memory.setLimits(POLICIES[this.profile.tier], this.opts.contextWindow ?? 32768);
  }

  /** Something the model should know at the start of the next turn (e.g. the person undid its changes). */
  addNote(note: string) {
    this.notes.push(note);
  }

  private runOpts: RunOptions = {};

  async *run(userText: string, signal?: AbortSignal, images?: ImagePart[], runOpts: RunOptions = {}): AsyncGenerator<AgentEvent> {
    this.runOpts = runOpts;
    try {
      yield* this.turn(userText, signal, images);
    } finally {
      this.runOpts = {};
    }
  }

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
    let hookContinued = false;
    let snapshotTaken = false;
    let changedSomething = false;
    let savedMemory = false;
    let madePage = false;
    // A second of slack: some filesystems keep coarse modification times.
    const turnStarted = Date.now() - 1000;
    const small = this.profile.tier === "small";
    const plan = new PlanState(small);
    // Small models always plan first and wait for approval; others plan when the session is in plan mode.
    const planFirst = (this.runOpts.planFirst ?? this.opts.planFirst) !== false;
    const baseMode = this.runOpts.mode ?? this.mode;
    let turnMode: PermissionMode = small && planFirst && !this.opts.readOnly ? "plan" : baseMode;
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
    let textPlanAsked = false;
    let repeatsInARow = 0;
    try {
      while (true) {
        if (signal?.aborted) return yield { type: "turn_end", reason: "aborted" };
        const tools = this.toolsFor(turnMode);
        ctx.mode = turnMode;
        const context = this.memory.context();
        if (turnMode === "plan") context.push({ role: "system", content: PLAN_NOTE });
        let text = "";
        let thinking = "";
        let calls: ToolCall[] = [];
        let stopReason: StopReason = "end";
        let usage: Usage | undefined;
        // A reply that goes round in circles is stopped as soon as it's noticed (see RepeatWatch).
        const thinkingWatch = new RepeatWatch();
        const textWatch = new RepeatWatch();
        const round = new AbortController();
        const passAbort = () => round.abort();
        signal?.addEventListener("abort", passAbort);
        let repeated: "thinking" | "text" | undefined;
        for await (const ev of this.opts.provider.chat({
          model: this.opts.model,
          messages: textMode ? toTextTranscript(context) : context,
          tools: textMode ? undefined : toSchemas(tools),
          contextWindow: this.opts.contextWindow,
          temperature: this.opts.temperature,
          thinking: this.opts.thinking,
          signal: round.signal,
        })) {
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
            if (thinkingWatch.add(ev.text)) {
              repeated = "thinking";
              break;
            }
          } else if (ev.type === "tool_call") calls.push(ev.call);
          else if (ev.type === "done") {
            stopReason = ev.stopReason;
            usage = ev.usage;
          }
        }
        signal?.removeEventListener("abort", passAbort);
        if (repeated) {
          round.abort();
          // Often the repeated thought holds the tool call the model meant to make (once per repeat): make it, once.
          const meant = parseTextToolCalls(repeated === "thinking" ? thinking : text, this.toolsByName.keys());
          // Keep the thought once, not over and over.
          if (repeated === "thinking") thinking = thinking.slice(0, Math.max(thinkingWatch.start, 0)).trimEnd() + "\n[…the same thought repeated; stopped]";
          else text = text.slice(0, Math.max(textWatch.start, 0)).trimEnd();
          if (meant.calls.length) {
            calls = meant.calls.slice(0, 1);
            yield { type: "notice", text: "Athena's thinking was repeating itself around a tool call, so it was stopped and the call was made." };
          } else {
            repeatsInARow++;
            this.memory.add({ role: "assistant", content: text, thinking: thinking || undefined });
            if (repeatsInARow > 1) return yield { type: "turn_end", reason: "error", error: "The model kept repeating the same thought, so this reply was stopped. Send a message to continue, or try another model." };
            this.memory.add({
              role: "user",
              content: "[Your last reply kept repeating the same thought word for word, so it was stopped. Don't think it through again: make your next tool call now, as an actual tool call (not written inside your thinking), or give your answer.]",
            });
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
        this.memory.add({ role: "assistant", content: text, toolCalls: calls.length ? calls : undefined, thinking: thinking || undefined });
        yield { type: "round_end", usage, stopReason };

        // A reply with no words and no tool call is not an answer (often the model
        // thought itself out of room, or its output got cut). Never end a turn on it silently.
        if (!calls.length && !text.trim()) {
          if (stopReason === "max_tokens") {
            return yield { type: "turn_end", reason: "error", error: "The model ran out of room before replying (its context window or output limit is full)." };
          }
          emptyInARow++;
          if (emptyInARow > 2) return yield { type: "turn_end", reason: "error", error: "The model kept returning empty replies." };
          this.memory.add({ role: "user", content: "[Your last reply was empty. Continue the task: make your next tool call, or give your final answer.]" });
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
              turnMode = baseMode === "plan" ? "ask" : baseMode;
              yield { type: "mode", mode: turnMode, reason: "plan approved" };
            }
            continue;
          }
          // Small models: changed files that nothing has run since get one reminder (done means seen working).
          if (plan.requireProof && plan.changedSinceRun.length && !remindedUnchecked) {
            remindedUnchecked = true;
            this.memory.add({
              role: "user",
              content: `[You changed ${plan.changedSinceRun.join(", ")} and nothing has run successfully since. Run the tests or the program and check the output before you finish, or say why it can't be run.]`,
            });
            yield { type: "notice", text: `Athena was reminded to run what it changed (${plan.changedSinceRun.join(", ")}) before finishing.` };
            continue;
          }
          // One reminder when an approved plan still has open steps; after that the model's answer stands.
          const open = plan.unfinished();
          if (open.length && !remindedUnfinished) {
            remindedUnfinished = true;
            this.memory.add({
              role: "user",
              content: `[These plan steps are not marked done: ${open.map((s) => `"${s.text}"`).join(", ")}. Continue with them, or if you stopped on purpose, say why in your answer.]`,
            });
            yield { type: "notice", text: `Athena was reminded that ${open.length === 1 ? "a plan step wasn't" : `${open.length} plan steps weren't`} marked done.` };
            continue;
          }
          if (hooks?.has("turn_end")) {
            const h = await hooks.run("turn_end", { ...sessionInfo, continued: hookContinued, answer: text });
            for (const p of h.problems) yield { type: "notice", text: p };
            if (h.act) {
              hookContinued = true;
              yield { type: "notice", text: `A hook asked to continue: ${h.message}` };
              this.memory.add({ role: "user", content: `[A hook asked you to continue:]\n${h.message}` });
              continue;
            }
          }
          if (this.opts.autoPage && !madePage && text.trim()) {
            const page = await this.opts.autoPage(userText, text).catch(() => undefined);
            if (page) {
              // Recorded like a page Athena made, so the conversation (and its history) knows about it.
              const id = `auto-page-${this.memory.currentTurn}`;
              this.memory.add({ role: "assistant", content: "", toolCalls: [{ id, name: "page", args: { ...page.args, auto: true } }] });
              this.memory.add({ role: "tool", toolCallId: id, toolName: "page", content: `Made the page ${page.path} ("${page.title}") from the answer above; the person sees it now.` });
              yield { type: "page", path: page.path, title: page.title, fromAnswer: true };
            }
          }
          if (changedSomething) {
            const files = await findMadeFiles(this.opts.cwd, turnStarted).catch(() => []);
            if (files.length) yield { type: "files", files };
          }
          if (this.opts.remember) {
            const saved = await this.opts.remember(userText, savedMemory).catch(() => []);
            for (const text of saved) yield { type: "remembered", text };
          }
          return yield { type: "turn_end", reason: "done" };
        }

        for (const call of calls) {
          if (signal?.aborted) {
            this.memory.add({ role: "tool", toolCallId: call.id, toolName: call.name, content: "Stopped by the person before this ran.", isError: true });
            continue;
          }
          yield { type: "tool_start", call };
          const started = Date.now();
          const tool = this.toolsByName.get(call.name);
          const changes = !!tool && !tool.readOnly && !(call.name === "bash" && isReadOnlyCommand(String(call.args.command ?? "")));
          if (changes) changedSomething = true;
          if (call.name === "memory") savedMemory = true;
          if (call.name === "page" || call.name === "research") madePage = true;
          if (changes && !snapshotTaken && this.opts.snapshot) {
            snapshotTaken = true;
            await this.opts.snapshot(this.memory.currentTurn).catch(() => undefined); // undo is a convenience; never block work on it
          }
          let raw: ToolResult | undefined;
          if (hooks?.has("before_tool")) {
            const h = await hooks.run("before_tool", { ...sessionInfo, tool: call.name, args: call.args }, call.name);
            for (const p of h.problems) yield { type: "notice", text: p };
            if (h.act) raw = { content: `Blocked by a hook: ${h.message}`, isError: true };
          }
          ctx.progress = this.opts.onToolProgress ? (text) => this.opts.onToolProgress!(call, text) : undefined;
          raw ??= await this.runTool(call, ctx, turnMode);
          ctx.progress = undefined;
          if (hooks?.has("after_tool") && !raw.content.startsWith("Blocked by a hook")) {
            const h = await hooks.run("after_tool", { ...sessionInfo, tool: call.name, args: call.args, result: raw.content, is_error: !!raw.isError }, call.name);
            for (const p of h.problems) yield { type: "notice", text: p };
            if (h.act) raw = { ...raw, content: `${raw.content}\n\n[A hook says:] ${h.message}` };
          }
          const note = this.monitor.observe(call, raw, tool, !!tool && !tool.readOnly && !raw.isError);
          const result = note ? { ...raw, content: raw.content + note } : raw;
          yield { type: "tool_end", call, result, ms: Date.now() - started };
          if (result.page && !result.isError) yield { type: "page", ...result.page };
          this.memory.add({ role: "tool", toolCallId: call.id, toolName: call.name, content: result.content, isError: result.isError });

          // Track work for the plan's done-means-checked rule.
          if (!raw.isError && CHANGE_TOOLS.has(call.name)) plan.record("change", String(call.args.path ?? ""));
          // A successful make_file built the file from its content: that is the check.
          else if (!raw.isError && ((call.name === "bash" && !isReadOnlyCommand(String(call.args.command ?? ""))) || call.name === "make_file")) plan.record("run");
          else plan.record("other");

          if (call.name === "todo" || call.name === "propose_plan") yield { type: "plan", steps: plan.steps.map((s) => ({ ...s })) };
          if (call.name === "propose_plan" && !raw.isError && turnMode === "plan") {
            turnMode = baseMode === "plan" ? "ask" : baseMode;
            yield { type: "mode", mode: turnMode, reason: "plan approved" };
          }
        }
      }
    } catch (err) {
      if (signal?.aborted) return yield { type: "turn_end", reason: "aborted" };
      return yield { type: "turn_end", reason: "error", error: (err as Error).message };
    }
  }

  /** Plan mode offers only what can look around, plus propose_plan. Other modes offer everything else. */
  private toolsFor(mode: PermissionMode): Tool[] {
    const only = this.runOpts.only;
    const tools = only ? this.opts.tools.filter(only) : this.opts.tools;
    const looking = tools.filter((t) => t.readOnly || t.name === "bash");
    if (this.opts.readOnly) return looking;
    if (mode === "plan") return [...looking, proposePlanTool];
    return tools;
  }

  private async runTool(call: ToolCall, ctx: ToolContext, mode: PermissionMode): Promise<ToolResult> {
    const tool = this.toolsByName.get(call.name);
    if (!tool || (this.runOpts.only && !this.runOpts.only(tool) && tool !== proposePlanTool)) {
      return { content: `There is no tool named "${call.name}" here. Available tools: ${this.toolsFor(mode).map((t) => t.name).join(", ")}.`, isError: true };
    }
    if (call.parseError) return { content: `The arguments for ${call.name} could not be read: ${call.parseError}. Send them again as a JSON object.`, isError: true };
    const checked = validateArgs(tool.parameters, call.args);
    if (checked.error) return { content: checked.error, isError: true };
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
      if (!(await ctx.ask({ tool: tool.name, summary, reason }))) {
        return { content: "The person declined this. Ask them how they'd like to proceed, or find another way.", isError: true };
      }
    }
    try {
      return await tool.run(checked.args, ctx);
    } catch (err) {
      return { content: `${call.name} failed: ${(err as Error).message}`, isError: true };
    }
  }
}
