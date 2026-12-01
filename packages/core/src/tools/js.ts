// Reading JavaScript without running it: whether it parses, and what a file offers the others.

import { parse } from "acorn";

export interface AnyNode {
  type: string;
  start: number;
  end: number;
  [key: string]: unknown;
}

/** Whether code is an ES module, by what it uses (a package.json nearby may say nothing about it). */
export const usesModules = (code: string) => /^\s*(?:import\s*["'{*]|import\s+\w|export\s+(?:default\b|[{*]|(?:async\s+)?function\b|class\b|const\b|let\b|var\b))/m.test(code);

/** The program, or why it doesn't parse. Neither for what isn't plain JavaScript (JSX, decorators, types). */
export function parseModule(code: string, sourceType: "module" | "script" = "module"): { program?: AnyNode; error?: string } {
  try {
    return { program: parse(code, { ecmaVersion: "latest", sourceType, allowHashBang: true, allowAwaitOutsideFunction: true }) as unknown as AnyNode };
  } catch (e) {
    const { loc, pos, message } = e as Error & { loc?: { line: number }; pos?: number };
    const near = code.slice(Math.max(0, (pos ?? 0) - 1), (pos ?? 0) + 1);
    const jsx = /[<@]/.test(near) || /\bfrom\s*["'](?:react|preact|solid-js|vue)\b|@jsx|@flow|^\s*import\s+type\b/m.test(code);
    if (jsx) return {};
    const line = loc ? (code.split("\n")[loc.line - 1] ?? "").trim().slice(0, 160) : "";
    return { error: `${loc ? `line ${loc.line}: ` : ""}${message.replace(/\s*\(\d+:\d+\)$/, "")}${line ? ` — ${line}` : ""}` };
  }
}

/** The scripts written in a page, with the line of the page each starts on. */
export function inlineScripts(html: string): { code: string; module: boolean; line: number }[] {
  const out: { code: string; module: boolean; line: number }[] = [];
  // (Comments keep their line breaks, so lines stay what they are.)
  const body = html.replace(/<!--[\s\S]*?-->/g, (c) => c.replace(/[^\n]/g, " "));
  for (const m of body.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)) {
    if (/\bsrc\s*=/i.test(m[1]!)) continue;
    const type = m[1]!.match(/\btype\s*=\s*["']?([^"'\s>]+)/i)?.[1] ?? "";
    if (!/^(module|text\/javascript|application\/javascript)?$/i.test(type)) continue;
    out.push({ code: m[2]!, module: /^module$/i.test(type), line: body.slice(0, m.index + m[0].indexOf(">") + 1).split("\n").length });
  }
  return out;
}

/** Why a script in a page doesn't parse, with the page's line; "" when all do (or can't be judged). */
export function inlineError(html: string): string {
  for (const s of inlineScripts(html)) {
    const { error } = parseModule(s.code, s.module ? "module" : "script");
    if (error) return error.replace(/^line (\d+)/, (_, n: string) => `line ${Number(n) + s.line - 1}`);
  }
  return "";
}

/** What a script offers, one line each: exports with parameters, and the members of the objects they are or return. */
export function scriptOutline(code: string): string[] {
  const { program } = parseModule(code);
  if (!program) return [];
  const functions = new Map<string, AnyNode>();
  const values = new Map<string, AnyNode>();
  const classes = new Map<string, AnyNode>();
  const exported: [name: string, local: string][] = [];
  let defaultNode: AnyNode | undefined;
  const note = (d: AnyNode): string[] => {
    const id = (d.id as AnyNode | undefined)?.name as string | undefined;
    if (d.type === "FunctionDeclaration" && id) functions.set(id, d);
    else if (d.type === "ClassDeclaration" && id) classes.set(id, d);
    else if (d.type === "VariableDeclaration") {
      return (d.declarations as AnyNode[]).flatMap((v) => {
        const name = (v.id as AnyNode).name as string | undefined;
        if (!name) return [];
        const init = unwrap(v.init as AnyNode | null);
        if (init && /^(Arrow)?Function/.test(init.type)) functions.set(name, init);
        else if (init) values.set(name, init);
        return [name];
      });
    }
    return id ? [id] : [];
  };
  for (const n of program.body as AnyNode[]) {
    if (n.type === "ExportNamedDeclaration") {
      if (n.declaration) for (const name of note(n.declaration as AnyNode)) exported.push([name, name]);
      for (const s of n.specifiers as AnyNode[]) exported.push([nameOf(s.exported as AnyNode), nameOf(s.local as AnyNode)]);
    } else if (n.type === "ExportDefaultDeclaration") {
      const d = n.declaration as AnyNode;
      defaultNode = d;
      if (d.type === "Identifier") exported.push(["default", d.name as string]);
      else note(d);
    } else if (n.type === "ExpressionStatement") {
      const x = n.expression as AnyNode;
      if (x.type === "AssignmentExpression" && code.slice((x.left as AnyNode).start, (x.left as AnyNode).end) === "module.exports") {
        const r = x.right as AnyNode;
        if (r.type === "ObjectExpression") for (const p of r.properties as AnyNode[]) if (p.type === "Property") exported.push([nameOf(p.key as AnyNode), code.slice((p.value as AnyNode).start, (p.value as AnyNode).end)]);
        if (r.type === "Identifier") exported.push(["module.exports", r.name as string]);
      }
    } else note(n);
  }
  const text = (n: AnyNode) => code.slice(n.start, n.end).replace(/\s+/g, " ");
  const params = (f: AnyNode) => `(${(f.params as AnyNode[]).map(text).join(", ")})`;
  const memberText = (p: AnyNode) => {
    if (p.type !== "Property") return text(p);
    const v = p.value as AnyNode;
    return nameOf(p.key as AnyNode) + (/Function/.test(v.type) && p.kind === "init" ? params(v) : "");
  };
  const members = (o: AnyNode) => `{ ${(o.properties as AnyNode[]).map(memberText).join(", ")} }`;
  const describe = (name: string, local: string): string => {
    const f = functions.get(local);
    if (f) {
      const body = f.body as AnyNode;
      const all = body.type === "BlockStatement" ? ownReturns(body) : [unwrap(body)];
      const objects = all.filter((x): x is AnyNode => x?.type === "ObjectExpression");
      // All its returns together; "some" when not every one is an object, or they differ.
      const each = objects.map((o) => new Map((o.properties as AnyNode[]).map((p) => [p.type === "Property" ? nameOf(p.key as AnyNode) : text(p), memberText(p)])));
      const union = new Map(each.flatMap((m) => [...m]));
      const same = objects.length === all.length && each.every((m) => m.size === union.size);
      return `${name}${params(f)}${union.size ? ` returns ${same ? "" : "some of "}{ ${[...union.values()].join(", ")} }${objects.length < all.length ? ", or something else" : ""}` : ""}`;
    }
    const c = classes.get(local);
    if (c) return `class ${name} { ${((c.body as AnyNode).body as AnyNode[]).map((m) => (m.type === "MethodDefinition" ? nameOf(m.key as AnyNode) + params(m.value as AnyNode) : m.key ? nameOf(m.key as AnyNode) : "")).filter(Boolean).join(", ")} }`;
    const v = values.get(local);
    if (v?.type === "ObjectExpression") return `${name} ${members(v)}`;
    if (v?.type === "Literal") return `${name} = ${text(v).slice(0, 40)}`;
    return name;
  };
  const out = exported.map(([name, local]) => describe(name, local));
  if (defaultNode && defaultNode.type !== "Identifier") {
    const d = unwrap(defaultNode)!;
    out.push(d.type === "ObjectExpression" ? `default ${members(d)}` : /Function/.test(d.type) ? `default${params(d)}` : "default");
  }
  return out;
}

/** Object.freeze({...}) is the object. */
function unwrap(n: AnyNode | null): AnyNode | null {
  if (n?.type === "CallExpression") {
    const c = n.callee as AnyNode;
    if (c.type === "MemberExpression" && (c.object as AnyNode).name === "Object" && ["freeze", "seal"].includes(String((c.property as AnyNode).name))) return ((n.arguments as AnyNode[])[0] ?? n) as AnyNode;
  }
  return n;
}

/** Every return of a function that is its own (not of functions inside it). */
function ownReturns(n: AnyNode, out: (AnyNode | null)[] = [], top = true): (AnyNode | null)[] {
  if (n.type === "ReturnStatement") out.push(unwrap(n.argument as AnyNode | null));
  if (!top && /Function|Class/.test(n.type)) return out;
  for (const v of Object.values(n)) for (const c of Array.isArray(v) ? v : [v]) if (c && typeof c === "object" && typeof (c as AnyNode).type === "string") ownReturns(c as AnyNode, out, false);
  return out;
}

const nameOf = (n: AnyNode) => String(n.type === "Identifier" || n.type === "PrivateIdentifier" ? n.name : n.value);
