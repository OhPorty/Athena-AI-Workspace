// The agent turn: send the conversation to the model, run the tools it calls,
// feed the results back, repeat until it answers without calling a tool.
// There is deliberately no cap on rounds or tool calls (a turn ends when the
// model is done, or when the person stops it).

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
  contextWindow?: number;
  temperature?: number;
  /** Wraps every shell command (eval runs use this for a sandbox). */
  wrapShell?: (argv: string[]) => string[];
}

export class Agent {
  readonly messages: Message[];
  private readFiles = new Map<string, number>();
  private allowedRoots: string[] = [];
  private toolsByName: Map<string, Tool>;

  constructor(private opts: AgentOptions) {
    this.messages = [{ role: "system", content: opts.systemPrompt }];
    this.toolsByName = new Map(opts.tools.map((t) => [t.name, t]));
  }

  async *run(userText: string, signal?: AbortSignal): AsyncGenerator<AgentEvent> {
    this.messages.push({ role: "user", content: userText });
    const ctx: ToolContext = {
      cwd: this.opts.cwd,
      readFiles: this.readFiles,
      allowedRoots: this.allowedRoots,
      wrapShell: this.opts.wrapShell,
      ask: this.opts.ask,
      signal,
    };
    try {
      while (true) {
        if (signal?.aborted) return yield { type: "turn_end", reason: "aborted" };
        let text = "";
        let thinking = "";
        const calls: ToolCall[] = [];
        let stopReason: StopReason = "end";
        let usage: Usage | undefined;
        for await (const ev of this.opts.provider.chat({
          model: this.opts.model,
          messages: this.messages,
          tools: toSchemas(this.opts.tools),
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
        this.messages.push({ role: "assistant", content: text, toolCalls: calls.length ? calls : undefined, thinking: thinking || undefined });
        yield { type: "round_end", usage, stopReason };
        if (!calls.length) return yield { type: "turn_end", reason: "done" };

        for (const call of calls) {
          if (signal?.aborted) {
            this.messages.push({ role: "tool", toolCallId: call.id, toolName: call.name, content: "Stopped by the person before this ran.", isError: true });
            continue;
          }
          yield { type: "tool_start", call };
          const started = Date.now();
          const result = await this.runTool(call, ctx);
          yield { type: "tool_end", call, result, ms: Date.now() - started };
          this.messages.push({ role: "tool", toolCallId: call.id, toolName: call.name, content: result.content, isError: result.isError });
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
