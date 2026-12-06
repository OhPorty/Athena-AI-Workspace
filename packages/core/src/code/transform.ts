// Code mode: turn a script as the model writes it into one the sandbox can run.
// The model writes top-level `await` and expects (1) the last expression to be
// what it sees and (2) its variables and functions to still be there next call.
// So: top-level declarations become globals (functions still hoist as usual),
// the last expression is returned, and the whole body runs inside an async
// function. Everything is edited in place, so lines stay where they were.

import { parse, type Node, type Pattern, type Program, type Statement } from "acorn";

export interface Prepared {
  /** Code for a global eval; its value is a promise for the script's result. */
  code: string;
  /** Names the script declares at top level (they persist as globals). */
  declared: string[];
}

export class ScriptError extends Error {}

function names(p: Pattern | null | undefined, out: string[]) {
  if (!p) return;
  switch (p.type) {
    case "Identifier":
      out.push(p.name);
      break;
    case "ObjectPattern":
      for (const prop of p.properties) names(prop.type === "RestElement" ? prop.argument : (prop.value as Pattern), out);
      break;
    case "ArrayPattern":
      for (const el of p.elements) names(el, out);
      break;
    case "RestElement":
      names(p.argument, out);
      break;
    case "AssignmentPattern":
      names(p.left, out);
      break;
  }
}

/**
 * Prepare a script. `reserved` are globals the script must not replace (the tools and helpers):
 * declaring one at top level would break every later script, so it's refused before anything runs.
 */
export function prepare(source: string, reserved: Set<string>): Prepared {
  let program: Program;
  try {
    program = parse(source, { ecmaVersion: "latest", sourceType: "script", allowAwaitOutsideFunction: true, allowReturnOutsideFunction: true, locations: true });
  } catch (e) {
    const err = e as SyntaxError & { loc?: { line: number; column: number } };
    const where = err.loc ? ` (line ${err.loc.line}, column ${err.loc.column + 1})` : "";
    throw new ScriptError(`The script didn't run: it has a syntax error${where}: ${err.message.replace(/\s*\(\d+:\d+\)$/, "")}. Nothing in it was executed.`);
  }
  const src = (n: Node) => source.slice(n.start, n.end);
  const declared: string[] = [];
  const functions: string[] = [];
  // Edits in place, so every statement stays on its own line (error lines match what the model wrote).
  const edits: { start: number; end: number; text: string }[] = [];
  const statements = program.body as Statement[];
  statements.forEach((s, i) => {
    if (s.type === "VariableDeclaration") {
      for (const d of s.declarations) names(d.id, declared);
      edits.push({ start: s.start, end: s.end, text: `;(${s.declarations.map((d) => `${src(d.id)} = ${d.init ? src(d.init) : "undefined"}`).join(", ")});` });
    } else if (s.type === "FunctionDeclaration" && s.id) {
      // Left as it is, so it hoists as usual; copied to a global as the script starts.
      functions.push(s.id.name);
    } else if (s.type === "ClassDeclaration" && s.id) {
      declared.push(s.id.name);
      edits.push({ start: s.start, end: s.end, text: `${s.id.name} = ${src(s)};` });
    } else if (i === statements.length - 1 && s.type === "ExpressionStatement") {
      edits.push({ start: s.start, end: s.end, text: `return (${src(s.expression)});` });
    }
  });
  let body = source;
  for (const e of edits.sort((a, b) => b.start - a.start)) body = body.slice(0, e.start) + e.text + body.slice(e.end);
  declared.push(...functions);
  const clash = declared.filter((n) => reserved.has(n));
  if (clash.length) {
    throw new ScriptError(
      `The script didn't run: it declares ${clash.map((n) => `\`${n}\``).join(", ")} at the top level, which would replace ${clash.length === 1 ? "a tool or helper" : "tools or helpers"} for every later script. Use another name, or declare it inside a function.`,
    );
  }
  // All on the script's first line, so line numbers stay the script's own.
  const vars = declared.length ? `var ${[...new Set(declared)].join(", ")}; ` : "";
  const exported = functions.map((f) => `globalThis.${f} = ${f}; `).join("");
  return { code: `${vars}(async () => { ${exported}${body}\n})()`, declared };
}
