// Tool calls written as text. Two uses:
//  1. Models with no native tool support: tools are described in the prompt
//     and calls are read back out of the reply.
//  2. Recovery: a model with native tools sometimes writes the call as text
//     instead (leaked template markup). If it names a real tool, run it.
// Only calls that name an existing tool are accepted, so ordinary prose or
// code examples aren't mistaken for calls.

import type { Message, ToolCall } from "../providers/types.ts";
import { newCallId } from "../providers/types.ts";
import type { Tool } from "../tools/types.ts";

interface Parsed {
  calls: ToolCall[];
  /** The reply with the call blocks removed. */
  text: string;
}

function fromObject(obj: unknown, names: Set<string>): ToolCall | undefined {
  if (!obj || typeof obj !== "object") return undefined;
  const o = obj as Record<string, unknown>;
  const fn = (o.function && typeof o.function === "object" ? o.function : o) as Record<string, unknown>;
  const name = fn.name ?? fn.tool;
  if (typeof name !== "string" || !names.has(name)) return undefined;
  let args = fn.arguments ?? fn.args ?? fn.parameters ?? fn.input ?? {};
  if (typeof args === "string") {
    try {
      args = JSON.parse(args);
    } catch {
      return { id: newCallId(), name, args: {}, parseError: "arguments were not valid JSON" };
    }
  }
  if (!args || typeof args !== "object" || Array.isArray(args)) return { id: newCallId(), name, args: {}, parseError: "arguments must be a JSON object" };
  return { id: newCallId(), name, args: args as Record<string, unknown> };
}

function tryJson(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return undefined;
  }
}

export function parseTextToolCalls(text: string, toolNames: Iterable<string>): Parsed {
  const names = new Set(toolNames);
  const calls: ToolCall[] = [];
  let rest = text;

  // <tool_call>{...}</tool_call>  (Hermes / Qwen style; the closing tag is sometimes missing)
  rest = rest.replace(/<tool_call>\s*([\s\S]*?)\s*(<\/tool_call>|$)/g, (whole, body: string) => {
    const call = fromObject(tryJson(body.trim()), names);
    if (!call) return whole;
    calls.push(call);
    return "";
  });

  // <function=name><parameter=key>value</parameter>...</function>  (Qwen coder style)
  rest = rest.replace(/<function=([\w.-]+)>([\s\S]*?)<\/function>/g, (whole, name: string, body: string) => {
    if (!names.has(name)) return whole;
    const args: Record<string, unknown> = {};
    for (const m of body.matchAll(/<parameter=([\w.-]+)>\n?([\s\S]*?)\n?<\/parameter>/g)) {
      const raw = m[2]!;
      const asJson = tryJson(raw);
      args[m[1]!] = typeof asJson === "number" || typeof asJson === "boolean" ? asJson : raw;
    }
    calls.push({ id: newCallId(), name, args });
    return "";
  });

  // ```json {"name": ..., "arguments": ...} ```  (fenced; only when nothing above matched)
  if (!calls.length) {
    rest = rest.replace(/```(?:json|tool_call|tool)?\s*\n([\s\S]*?)\n```/g, (whole, body: string) => {
      const parsed = tryJson(body.trim());
      const list = Array.isArray(parsed) ? parsed : [parsed];
      const found = list.map((o) => fromObject(o, names)).filter((c): c is ToolCall => !!c);
      if (!found.length || found.length !== list.length) return whole;
      calls.push(...found);
      return "";
    });
  }

  // A reply that is nothing but one JSON object naming a tool.
  if (!calls.length) {
    const call = fromObject(tryJson(rest.trim()), names);
    if (call) {
      calls.push(call);
      rest = "";
    }
  }
  return { calls, text: calls.length ? rest.trim() : text };
}

/** The tool section of the system prompt for models without native tool support. */
export function describeToolsForText(tools: Tool[]): string {
  const lines = tools.map((t) => {
    const props = t.parameters.properties ?? {};
    const req = new Set(t.parameters.required ?? []);
    const params = Object.entries(props)
      .map(([k, s]) => `${k}${req.has(k) ? "" : "?"}: ${s.type}${s.description ? ` (${s.description})` : ""}`)
      .join("; ");
    return `- ${t.name}: ${t.description}\n  Arguments: ${params || "none"}`;
  });
  return `Tools:
To use a tool, write a block like this, then stop and wait for the result:
<tool_call>
{"name": "read", "arguments": {"path": "main.py"}}
</tool_call>
You can write several blocks in one reply. When you need no tool, just answer.

${lines.join("\n")}`;
}

/**
 * For text-mode models: rewrite native tool messages as plain text turns, since
 * their chat templates may drop the tool role.
 */
export function toTextTranscript(messages: Message[]): Message[] {
  return messages.map((m) => {
    if (m.role === "assistant" && m.toolCalls?.length) {
      const blocks = m.toolCalls.map((c) => `<tool_call>\n${JSON.stringify({ name: c.name, arguments: c.args })}\n</tool_call>`);
      return { role: "assistant", content: [m.content, ...blocks].filter(Boolean).join("\n") };
    }
    if (m.role === "tool") {
      return { role: "user", content: `<tool_result name="${m.toolName}"${m.isError ? ' error="true"' : ""}>\n${m.content}\n</tool_result>` };
    }
    return m;
  });
}
