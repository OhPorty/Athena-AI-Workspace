// Names a module uses but nobody defines there: it fails when that line runs,
// maybe minutes into a game. Real scopes, so a variable of one function isn't
// mistaken for another's.

import type { AnyNode } from "./js.ts";
import { GLOBALS } from "./globals.ts";

class Scope {
  names = new Set<string>();
  constructor(readonly up?: Scope) {}
  has(n: string): boolean {
    return this.names.has(n) || !!this.up?.has(n);
  }
}

/** name -> the place (offset) it is first used. Names only asked about with typeof don't count. */
export function undeclared(program: AnyNode): Map<string, number> {
  const found = new Map<string, number>();
  const asked = new Set<string>();
  const use = (n: AnyNode, scope: Scope) => {
    const name = n.name as string;
    if (!scope.has(name) && !GLOBALS.has(name) && !found.has(name)) found.set(name, n.start);
  };

  const kids = (n: AnyNode, scope: Scope, skip: string[] = []) => {
    for (const [k, v] of Object.entries(n)) {
      if (skip.includes(k)) continue;
      for (const c of Array.isArray(v) ? v : [v]) if (c && typeof c === "object" && typeof (c as AnyNode).type === "string") visit(c as AnyNode, scope);
    }
  };
  const bind = (p: AnyNode | null, into: Scope) => {
    switch (p?.type) {
      case "Identifier":
        into.names.add(p.name as string);
        break;
      case "ObjectPattern":
        for (const x of p.properties as AnyNode[]) bind((x.type === "RestElement" ? x.argument : x.value) as AnyNode, into);
        break;
      case "ArrayPattern":
        for (const x of p.elements as (AnyNode | null)[]) bind(x, into);
        break;
      case "RestElement":
        bind(p.argument as AnyNode, into);
        break;
      case "AssignmentPattern":
        bind(p.left as AnyNode, into);
        break;
    }
  };
  /** Defaults and computed keys inside a pattern are expressions; its names are not uses. */
  const pattern = (p: AnyNode | null, scope: Scope) => {
    switch (p?.type) {
      case "ObjectPattern":
        for (const x of p.properties as AnyNode[]) {
          if (x.type === "RestElement") pattern(x.argument as AnyNode, scope);
          else {
            if (x.computed) visit(x.key as AnyNode, scope);
            pattern(x.value as AnyNode, scope);
          }
        }
        break;
      case "ArrayPattern":
        for (const x of p.elements as (AnyNode | null)[]) pattern(x, scope);
        break;
      case "RestElement":
        pattern(p.argument as AnyNode, scope);
        break;
      case "AssignmentPattern":
        pattern(p.left as AnyNode, scope);
        visit(p.right as AnyNode, scope);
        break;
    }
  };
  /** var and function declarations belong to the whole function, wherever they are in it. */
  const hoist = (n: AnyNode, into: Scope, top = true) => {
    if (n.type === "VariableDeclaration" && n.kind === "var") for (const d of n.declarations as AnyNode[]) bind(d.id as AnyNode, into);
    if (n.type === "FunctionDeclaration" && n.id) into.names.add((n.id as AnyNode).name as string);
    if (!top && /Function|Class/.test(n.type)) return;
    for (const v of Object.values(n)) for (const c of Array.isArray(v) ? v : [v]) if (c && typeof c === "object" && typeof (c as AnyNode).type === "string") hoist(c as AnyNode, into, false);
  };
  const lexical = (body: AnyNode[], into: Scope) => {
    for (const raw of body) {
      const s = ((raw.type === "ExportNamedDeclaration" || raw.type === "ExportDefaultDeclaration") && raw.declaration ? raw.declaration : raw) as AnyNode;
      if (s.type === "VariableDeclaration" && s.kind !== "var") for (const d of s.declarations as AnyNode[]) bind(d.id as AnyNode, into);
      else if ((s.type === "ClassDeclaration" || s.type === "FunctionDeclaration") && s.id) into.names.add((s.id as AnyNode).name as string);
      else if (s.type === "ImportDeclaration") for (const sp of s.specifiers as AnyNode[]) into.names.add((sp.local as AnyNode).name as string);
    }
  };
  const fn = (n: AnyNode, outer: Scope) => {
    const scope = new Scope(outer);
    if (n.type === "FunctionExpression" && n.id) scope.names.add((n.id as AnyNode).name as string);
    for (const p of n.params as AnyNode[]) bind(p, scope);
    const body = n.body as AnyNode;
    if (body.type === "BlockStatement") {
      hoist(body, scope);
      lexical(body.body as AnyNode[], scope);
    }
    for (const p of n.params as AnyNode[]) pattern(p, scope);
    if (body.type === "BlockStatement") for (const s of body.body as AnyNode[]) visit(s, scope);
    else visit(body, scope);
  };

  const visit = (n: AnyNode, scope: Scope): void => {
    switch (n.type) {
      case "Program": {
        hoist(n, scope);
        lexical(n.body as AnyNode[], scope);
        return kids(n, scope);
      }
      case "FunctionDeclaration":
      case "FunctionExpression":
      case "ArrowFunctionExpression":
        return fn(n, scope);
      case "ClassDeclaration":
      case "ClassExpression": {
        const inner = new Scope(scope);
        if (n.id) inner.names.add((n.id as AnyNode).name as string);
        return kids(n, inner, ["id"]);
      }
      case "MethodDefinition":
      case "PropertyDefinition":
        if (n.computed) visit(n.key as AnyNode, scope);
        if (n.value) visit(n.value as AnyNode, scope);
        return;
      case "BlockStatement":
      case "StaticBlock": {
        const inner = new Scope(scope);
        lexical(n.body as AnyNode[], inner);
        return kids(n, inner);
      }
      case "SwitchStatement": {
        visit(n.discriminant as AnyNode, scope);
        const inner = new Scope(scope);
        for (const c of n.cases as AnyNode[]) lexical(c.consequent as AnyNode[], inner);
        for (const c of n.cases as AnyNode[]) kids(c, inner);
        return;
      }
      case "ForStatement":
      case "ForInStatement":
      case "ForOfStatement": {
        const inner = new Scope(scope);
        const first = (n.init ?? n.left) as AnyNode | null;
        if (first?.type === "VariableDeclaration") lexical([first], inner);
        return kids(n, inner);
      }
      case "CatchClause": {
        const inner = new Scope(scope);
        if (n.param) {
          bind(n.param as AnyNode, inner);
          pattern(n.param as AnyNode, inner);
        }
        return visit(n.body as AnyNode, inner);
      }
      case "VariableDeclarator":
        pattern(n.id as AnyNode, scope);
        if (n.init) visit(n.init as AnyNode, scope);
        return;
      case "MemberExpression":
        visit(n.object as AnyNode, scope);
        if (n.computed) visit(n.property as AnyNode, scope);
        return;
      case "Property":
        if (n.computed) visit(n.key as AnyNode, scope);
        visit(n.value as AnyNode, scope);
        return;
      case "UnaryExpression":
        if (n.operator === "typeof" && (n.argument as AnyNode).type === "Identifier") {
          asked.add((n.argument as AnyNode).name as string);
          return;
        }
        return kids(n, scope);
      case "ImportDeclaration":
      case "ExportAllDeclaration":
      case "MetaProperty":
      case "BreakStatement":
      case "ContinueStatement":
        return;
      case "LabeledStatement":
        return visit(n.body as AnyNode, scope);
      case "ExportNamedDeclaration":
        if (n.declaration) visit(n.declaration as AnyNode, scope);
        else if (!n.source) for (const s of n.specifiers as AnyNode[]) if ((s.local as AnyNode).type === "Identifier") use(s.local as AnyNode, scope);
        return;
      case "Identifier":
        return use(n, scope);
      default:
        return kids(n, scope);
    }
  };
  visit(program, new Scope());
  for (const a of asked) found.delete(a);
  return found;
}
