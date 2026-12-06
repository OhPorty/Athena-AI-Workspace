// Watches a session's tool calls and, when the model starts repeating itself,
// appends a short note to the tool result it just got. Notes are reactive:
// each one is triggered by something that actually happened, and none of them
// blocks or stops anything (old Athena showed hard stops make small models
// spiral). Smaller models get the notes sooner.

import type { JSONSchema, ToolCall } from "../providers/types.ts";
import type { Tool, ToolResult } from "../tools/types.ts";

export interface MonitorThresholds {
  /** Same command failing with the same output this many times. */
  sameFailure: number;
  /** Malformed calls in a row before showing an example of a correct one. */
  malformed: number;
  /** Edits on one file whose old_text wasn't found. */
  editMiss: number;
}

function stableKey(call: ToolCall): string {
  const sorted = Object.keys(call.args)
    .sort()
    .map((k) => [k, call.args[k]]);
  return `${call.name}:${JSON.stringify(sorted)}`;
}

function failureSignature(content: string): string {
  // The tail of the output is where the error is; drop numbers that vary (timings, addresses).
  return content.trim().split("\n").slice(-4).join("\n").replace(/0x[0-9a-f]+|\d+(\.\d+)?ms|\d+\.\d+s/gi, "#");
}

export class SessionMonitor {
  private seen = new Map<string, string>();
  private failures = new Map<string, number>();
  private malformedRun = 0;
  private editMisses = new Map<string, number>();

  constructor(private t: MonitorThresholds) {}

  /** Call after every tool result. Returns text to append to it ("" for none). */
  observe(call: ToolCall, result: ToolResult, tool: Tool | undefined, stateChanged: boolean): string {
    const notes: string[] = [];
    const malformed = result.isError && /^(Invalid arguments|The arguments for|There is no tool named)/.test(result.content);

    // A write or successful command can change what reads return, so earlier results no longer count as repeats.
    if (stateChanged) this.seen.clear();

    if (malformed) {
      this.malformedRun++;
      if (this.malformedRun >= this.t.malformed && tool) notes.push(`Example of a correct ${tool.name} call: ${exampleCall(tool)}`);
    } else this.malformedRun = 0;

    const key = stableKey(call);
    if (!malformed && this.seen.get(key) === result.content && tool?.readOnly) {
      notes.push("This is the same call as before, with the same result. Use what you already have.");
    }
    this.seen.set(key, result.content);

    if (call.name === "bash" && result.isError && !malformed) {
      const sig = `${String(call.args.command ?? "").replace(/\s+/g, " ")}\n${failureSignature(result.content)}`;
      const n = (this.failures.get(sig) ?? 0) + 1;
      this.failures.set(sig, n);
      if (n >= this.t.sameFailure) {
        notes.push(`This command has now failed the same way ${n} times. Before running it again, find the exact line the error points to and work out why it fails there.`);
      }
    }

    if (call.name === "edit" && result.isError && /old_text was not found/.test(result.content)) {
      const file = String(call.args.path ?? "");
      const n = (this.editMisses.get(file) ?? 0) + 1;
      this.editMisses.set(file, n);
      if (n >= this.t.editMiss) notes.push(`Edits to ${file} have missed ${n} times. Read the file again and copy old_text exactly from it.`);
    } else if (call.name === "edit" && !result.isError) this.editMisses.delete(String(call.args.path ?? ""));

    return notes.length ? `\n\n[Note: ${notes.join(" ")}]` : "";
  }
}

function placeholder(s: JSONSchema | undefined): unknown {
  const type = Array.isArray(s?.type) ? s?.type[0] : s?.type;
  if (s?.enum?.length) return s.enum[0];
  if (type === "integer" || type === "number") return 1;
  if (type === "boolean") return true;
  if (type === "array") return [];
  return "...";
}

export function exampleCall(tool: Tool): string {
  const args: Record<string, unknown> = {};
  for (const key of tool.parameters.required ?? []) args[key] = placeholder(tool.parameters.properties?.[key]);
  return `${tool.name} with arguments ${JSON.stringify(args)}`;
}
