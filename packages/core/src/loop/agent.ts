// The agent turn: send the conversation to the model, run the tools it calls,
// feed the results back, repeat until it answers without calling a tool.
// There is deliberately no cap on rounds or tool calls (a turn ends when the
// model is done, or when the person stops it).

import { SessionMonitor } from "../adapt/monitor.ts";
import { THRESHOLDS, type ModelProfile } from "../adapt/profile.ts";
import { describeToolsForText, parseTextToolCalls, toTextTranscript } from "../adapt/textcalls.ts";
import { ConversationMemory, POLICIES } from "../memory/memory.ts";
import type { Summarizer } from "../memory/summarize.ts";
import type { Message, Provider, StopReason, ToolCall, Usage } from "../providers/types.ts";
import { toSchemas, validateArgs, type PermissionRequest, type Tool, type ToolContext, type ToolResult } from "../tools/index.ts";

export type AgentEvent =
  | { type: "text"; text: string }
  | { type: "thinking"; text: string }
  | { type: "tool_start"; call: ToolCall }
  | { type: "tool_end"; call: ToolCall; result: ToolResult; ms: number }
  | { type: "round_end"; usage?: Usage; stopReason: StopReason }
  | { type: "turn_end"; reason: "done" | "aborted" | "error"; error?: string };

export interface AgentOptions {
  provider: Provider;
  model: string;
  tools: Tool[];
  cwd: string;
  systemPrompt: string;
  ask: (req: PermissionRequest) => Promise<boolean>;
  /** Tier and help level; defaults to a standard model with native tools. */
  profile?: ModelProfile;
  /** Per-session folder for throwaway scripts; writable without asking. */
  scratchDir?: string;
  contextWindow?: number;
  temperature?: number;
  /** Wraps every shell command (eval runs use this for a sandbox). */
  wrapShell?: (argv: string[]) => string[];
  /** Conversation memory (LCM). Defaults to an unsaved one sized for the profile's tier. */
  memory?: ConversationMemory;
  /** Writes summaries of old turns. Without one, code writes short fallback summaries. */
  summarizer?: Summarizer;
}

const DEFAULT_PROFILE: ModelProfile = { tier: "standard", textTools: false, thresholds: THRESHOLDS.standard, why: "default" };

export class Agent {
  readonly memory: ConversationMemory;
  readonly profile: ModelProfile;
  private readFiles = new Map<string, number>();
  private allowedRoots: string[] = [];
  private toolsByName: Map<string, Tool>;
  private monitor: SessionMonitor;

  constructor(private opts: AgentOptions) {
    this.profile = opts.profile ?? DEFAULT_PROFILE;
    const system = this.profile.textTools ? `${opts.systemPrompt}\n\n${describeToolsForText(opts.tools)}` : opts.systemPrompt;
    this.memory =
      opts.memory ?? new ConversationMemory({ systemPrompt: system, policy: POLICIES[this.profile.tier], contextWindow: opts.contextWindow ?? 32768 });
    this.memory.setSystemPrompt(system);
    this.toolsByName = new Map(opts.tools.map((t) => [t.name, t]));
    this.monitor = new SessionMonitor(this.profile.thresholds);
  }

  /** The whole conversation, nothing shortened. */
  get messages(): Message[] {
    return this.memory.messages;
  }

  async *run(userText: string, signal?: AbortSignal): AsyncGenerator<AgentEvent> {
    await this.memory.summarizeOld(this.opts.summarizer);
    this.memory.beginTurn(userText);
    const ctx: ToolContext = {
      cwd: this.opts.cwd,
      readFiles: this.readFiles,
      allowedRoots: this.allowedRoots,
      scratchDir: this.opts.scratchDir,
      wrapShell: this.opts.wrapShell,
      ask: this.opts.ask,
      memory: this.memory,
      signal,
    };
    const textMode = this.profile.textTools;
    let emptyInARow = 0;
    try {
      while (true) {
        if (signal?.aborted) return yield { type: "turn_end", reason: "aborted" };
        let text = "";
        let thinking = "";
        let calls: ToolCall[] = [];
        let stopReason: StopReason = "end";
        let usage: Usage | undefined;
        const context = this.memory.context();
        for await (const ev of this.opts.provider.chat({
          model: this.opts.model,
          messages: textMode ? toTextTranscript(context) : context,
          tools: textMode ? undefined : toSchemas(this.opts.tools),
          contextWindow: this.opts.contextWindow,
          temperature: this.opts.temperature,
          signal,
        })) {
          if (ev.type === "text") {
            text += ev.text;
            yield ev;
          } else if (ev.type === "thinking") {
            thinking += ev.text;
            yield ev;
          } else if (ev.type === "tool_call") calls.push(ev.call);
          else if (ev.type === "done") {
            stopReason = ev.stopReason;
            usage = ev.usage;
          }
        }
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
          continue;
        }
        emptyInARow = 0;
        if (!calls.length) return yield { type: "turn_end", reason: "done" };

        for (const call of calls) {
          if (signal?.aborted) {
            this.memory.add({ role: "tool", toolCallId: call.id, toolName: call.name, content: "Stopped by the person before this ran.", isError: true });
            continue;
          }
          yield { type: "tool_start", call };
          const started = Date.now();
          const raw = await this.runTool(call, ctx);
          const tool = this.toolsByName.get(call.name);
          const note = this.monitor.observe(call, raw, tool, !!tool && !tool.readOnly && !raw.isError);
          const result = note ? { ...raw, content: raw.content + note } : raw;
          yield { type: "tool_end", call, result, ms: Date.now() - started };
          this.memory.add({ role: "tool", toolCallId: call.id, toolName: call.name, content: result.content, isError: result.isError });
        }
      }
    } catch (err) {
      if (signal?.aborted) return yield { type: "turn_end", reason: "aborted" };
      return yield { type: "turn_end", reason: "error", error: (err as Error).message };
    }
  }

  private async runTool(call: ToolCall, ctx: ToolContext): Promise<ToolResult> {
    const tool = this.toolsByName.get(call.name);
    if (!tool) {
      return { content: `There is no tool named "${call.name}". Available tools: ${[...this.toolsByName.keys()].join(", ")}.`, isError: true };
    }
    if (call.parseError) return { content: `The arguments for ${call.name} could not be read: ${call.parseError}. Send them again as a JSON object.`, isError: true };
    const checked = validateArgs(tool.parameters, call.args);
    if (checked.error) return { content: checked.error, isError: true };
    try {
      return await tool.run(checked.args, ctx);
    } catch (err) {
      return { content: `${call.name} failed: ${(err as Error).message}`, isError: true };
    }
  }
}
