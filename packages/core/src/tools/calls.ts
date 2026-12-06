// What a script does when it is loaded, how it calls other files' functions, and which values its own can't do without.

import type { AnyNode } from "./js.ts";

export interface Call {
  /** name(...), or on.name(...). */
  on?: string;
  name: string;
  args: number;
  line: number;
}

export interface Needs {
  params: string[];
  needed: boolean[];
}

const isNode = (v: unknown): v is AnyNode => !!v && typeof v === "object" && typeof (v as AnyNode).type === "string";
function* children(n: AnyNode): Generator<AnyNode> {
  for (const v of Object.values(n)) for (const c of Array.isArray(v) ? v : [v]) if (isNode(c)) yield c;
}
const isFunction = (n: AnyNode) => /^(Arrow)?Function(Expression|Declaration)$/.test(n.type);

/** Making a value to hold, and looking something up, starts nothing. */
const IDLE_NEW = /^(Map|Set|WeakMap|WeakSet|Array|Object|Date|RegExp|Error|AbortController|TextEncoder|TextDecoder|URL|URLSearchParams|(Float|Int|Uint|BigInt|BigUint)\w*Array|ArrayBuffer|DataView)$/;
const IDLE_CALL = /^(Math|Object|Array|Number|String|JSON|Symbol|Boolean|BigInt|parseInt|parseFloat|document\.(getElementById|querySelector(All)?|createElement))(\.|$)/;

function calleePath(n: AnyNode): string {
  if (n.type === "Identifier") return n.name as string;
  if (n.type === "MemberExpression" && !n.computed) return `${calleePath(n.object as AnyNode)}.${(n.property as AnyNode).name as string}`;
  return "?";
}

function acts(n: AnyNode): boolean {
  if (isFunction(n)) return false;
  if (n.type === "ClassDeclaration" || n.type === "ClassExpression") return ((n.body as AnyNode).body as AnyNode[]).some((m) => m.type === "StaticBlock" || (m.static && m.type === "PropertyDefinition" && isNode(m.value) && acts(m.value)));
  if (n.type === "CallExpression" && !IDLE_CALL.test(calleePath(n.callee as AnyNode)) && !/\.getContext$/.test(calleePath(n.callee as AnyNode))) return true;
  if (n.type === "NewExpression" && !IDLE_NEW.test(calleePath(n.callee as AnyNode))) return true;
  if (/^(AwaitExpression|TaggedTemplateExpression|AssignmentExpression|UpdateExpression|ImportExpression)$/.test(n.type)) return true;
  for (const c of children(n)) if (acts(c)) return true;
  return false;
}

export function startsSomething(program: AnyNode): boolean {
  return (program.body as AnyNode[]).some((n) => {
    if (n.type === "ImportDeclaration" || n.type === "ExportAllDeclaration") return false;
    if (n.type === "ExportNamedDeclaration" || n.type === "ExportDefaultDeclaration") return isNode(n.declaration) && acts(n.declaration);
    return acts(n);
  });
}

export function calledWith(program: AnyNode, code: string): Call[] {
  const out: Call[] = [];
  const visit = (n: AnyNode) => {
    if (n.type === "CallExpression" && !n.optional && !(n.arguments as AnyNode[]).some((a) => a.type === "SpreadElement")) {
      const c = n.callee as AnyNode;
      const at = { args: (n.arguments as AnyNode[]).length, line: 0 };
      if (c.type === "Identifier") out.push({ name: c.name as string, ...at, line: code.slice(0, n.start).split("\n").length });
      else if (c.type === "MemberExpression" && !c.computed && !c.optional && (c.object as AnyNode).type === "Identifier") out.push({ on: (c.object as AnyNode).name as string, name: (c.property as AnyNode).name as string, ...at, line: code.slice(0, n.start).split("\n").length });
    }
    for (const k of children(n)) visit(k);
  };
  visit(program);
  return out;
}

/** For each function at the top: which of its parameters it takes apart without ever asking whether they are there. */
export function needs(program: AnyNode): Map<string, Needs> {
  const functions = new Map<string, AnyNode>();
  for (const s of program.body as AnyNode[]) {
    const d = /^Export(Named|Default)Declaration$/.test(s.type) && isNode(s.declaration) ? s.declaration : s;
    if (d.type === "FunctionDeclaration" && d.id) functions.set((d.id as AnyNode).name as string, d);
    if (d.type === "VariableDeclaration") for (const v of d.declarations as AnyNode[]) if ((v.id as AnyNode).type === "Identifier" && isNode(v.init) && isFunction(v.init)) functions.set((v.id as AnyNode).name as string, v.init);
  }
  const known = new Map<string, Needs | undefined>();
  const of = (name: string): Needs | undefined => {
    if (known.has(name)) return known.get(name);
    known.set(name, undefined); // (one that comes back to itself: not known)
    const fn = functions.get(name);
    if (!fn || usesArguments(fn.body as AnyNode)) return undefined;
    const ps = fn.params as AnyNode[];
    const params = ps.map((p) => (p.type === "Identifier" ? (p.name as string) : p.type === "AssignmentPattern" && (p.left as AnyNode).type === "Identifier" ? `${(p.left as AnyNode).name as string}?` : "…"));
    const r = { params, needed: ps.map((p) => p.type === "Identifier" && takenApart(fn, p.name as string, of)) };
    known.set(name, r);
    return r;
  };
  const out = new Map<string, Needs>();
  for (const name of functions.keys()) {
    const r = of(name);
    if (r?.needed.some(Boolean)) out.set(name, r);
  }
  return out;
}

function usesArguments(n: AnyNode): boolean {
  if (n.type === "Identifier" && n.name === "arguments") return true;
  for (const c of children(n)) if (usesArguments(c)) return true;
  return false;
}

function takenApart(fn: AnyNode, name: string, of: (f: string) => Needs | undefined): boolean {
  let taken = false;
  let asked = false;
  const is = (n: unknown): n is AnyNode => isNode(n) && n.type === "Identifier" && n.name === name;
  const visit = (n: AnyNode, own: boolean) => {
    // Asked about, or given another value: it may be left out.
    if (n.type === "LogicalExpression" && (is(n.left) || is(n.right))) asked = true;
    if (n.type === "UnaryExpression" && (n.operator === "!" || n.operator === "typeof") && is(n.argument)) asked = true;
    if (n.type === "BinaryExpression" && /^([!=]==?|instanceof|in)$/.test(n.operator as string) && (is(n.left) || is(n.right))) asked = true;
    if ((n.type === "ConditionalExpression" || n.type === "IfStatement" || n.type === "WhileStatement") && is(n.test)) asked = true;
    if (n.type === "AssignmentExpression" && is(n.left)) asked = true;
    if (n.type === "MemberExpression" && is(n.object)) {
      if (n.optional) asked = true;
      else if (own) taken = true;
    }
    if (n.type === "VariableDeclarator" && is(n.id)) asked = true; // another one of that name
    if (n.type === "TryStatement") asked ||= mentions(n.block as AnyNode, name);
    if (own && n.type === "ForOfStatement" && is(n.right)) taken = true;
    if (own && n.type === "CallExpression") {
      if (is(n.callee)) taken = true;
      const f = n.callee as AnyNode;
      const inner = f.type === "Identifier" ? of(f.name as string) : undefined;
      if (inner && !(n.arguments as AnyNode[]).some((a) => a.type === "SpreadElement")) (n.arguments as AnyNode[]).forEach((a, i) => is(a) && inner.needed[i] && (taken = true));
    }
    for (const c of children(n)) visit(c, own && !isFunction(c) && !/^Class/.test(c.type));
  };
  visit(fn.body as AnyNode, true);
  return taken && !asked;
}

function mentions(n: AnyNode, name: string): boolean {
  if (n.type === "Identifier" && n.name === name) return true;
  for (const c of children(n)) if (mentions(c, name)) return true;
  return false;
}
