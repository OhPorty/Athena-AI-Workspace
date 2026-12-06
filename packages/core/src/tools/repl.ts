// Code mode's one tool: run a JavaScript script in which every other tool is an
// async function. The model does a step's looking, reading and changing in one
// script instead of one round trip per call, and keeps big results in variables
// instead of in its context. Each call the script makes is still checked like a
// direct one (see the agent's callTool).

import type { JSONSchema } from "../providers/types.ts";
import type { Tool } from "./types.ts";

export const REPL_TOOL = "repl";

const IDENT = /^[A-Za-z_$][\w$]*$/;

function typeOf(s: JSONSchema | undefined): string {
  if (!s || typeof s !== "object") return "any";
  const t = (s as { type?: unknown }).type;
  const e = (s as { enum?: unknown[] }).enum;
  if (Array.isArray(e)) return e.map((v) => JSON.stringify(v)).join(" | ");
  if (t === "array") return `${typeOf((s as { items?: JSONSchema }).items)}[]`;
  if (t === "integer") return "number";
  return typeof t === "string" ? t : Array.isArray(t) ? t.join(" | ") : "any";
}

/** `read({ path: string, offset?: number })`: a tool as the script calls it. */
export function signature(tool: Tool): string {
  const props = ((tool.parameters as { properties?: Record<string, JSONSchema> }).properties ?? {}) as Record<string, JSONSchema>;
  const required = new Set(((tool.parameters as { required?: string[] }).required ?? []) as string[]);
  const args = Object.entries(props).map(([k, v]) => `${k}${required.has(k) ? "" : "?"}: ${typeOf(v)}`);
  const call = IDENT.test(tool.name) ? tool.name : `tools[${JSON.stringify(tool.name)}]`;
  return `${call}({ ${args.join(", ")} })`;
}

const firstSentence = (d: string) => (d.match(/^[\s\S]*?[.!?](\s|$)/)?.[0] ?? d).replace(/\s+/g, " ").trim().slice(0, 200);

/** The repl tool for this round, describing the tools its scripts can call. */
export function makeReplTool(callable: Tool[]): Tool {
  const list = callable.map((t) => `- ${signature(t)}: ${firstSentence(t.description)}`).join("\n");
  return {
    name: REPL_TOOL,
    readOnly: true, // the script itself changes nothing; each of its tool calls is checked on its own
    description: `Run JavaScript in a persistent sandbox where every tool is an async function. Do a step's work in one script: read and search widely, then make the changes, in as few calls as the dependencies between steps allow.

How scripts work:
- Call tools with await: \`const text = await read({ path: "src/app.ts" })\`. Every tool returns its result as text. A tool that fails throws an Error with its message, so use try/catch where a failure is expected.
- Run independent calls together: \`const [a, b] = await Promise.all([read({ path: "a.ts" }), read({ path: "b.ts" })])\`.
- The value of the script's last expression is what you see, after anything passed to log(...). Return what you need to read now; keep the rest in variables.
- Top-level variables and functions stay defined for later scripts.
- help("name") returns a tool's full description and input schema.
- Plain JavaScript only: files, commands and the web are reached through the tools.

Tools:
${list}`,
    parameters: {
      type: "object",
      properties: { code: { type: "string", description: "The JavaScript to run. Top-level await works." } },
      required: ["code"],
    },
    async run(args, ctx) {
      if (!ctx.runScript) return { content: "Scripts can't run here; call the tools directly.", isError: true };
      return ctx.runScript(String(args.code));
    },
  };
}
