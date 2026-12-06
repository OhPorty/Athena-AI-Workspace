// Do the files of a JavaScript project fit together? A model that writes many
// files misremembers what the earlier ones contain: it imports names that
// aren't exported, calls methods that don't exist, looks up page elements by
// the wrong id. Each file is fine on its own, so a syntax check sees nothing.
//
// Only clear mismatches are reported, each with what is really there. Anything
// that can't be known (other languages, parse errors, names made at run time)
// is left alone.

import { existsSync, promises as fs } from "node:fs";
import path from "node:path";
import { inlineError, parseModule, type AnyNode, usesModules } from "./js.ts";
import { undeclared } from "./names.ts";
import { calledWith, needs, startsSomething, type Call, type Needs } from "./calls.ts";

const SKIP = new Set(["node_modules", ".git", "dist", "build", "out", "coverage", "vendor", ".next", ".cache"]);
const MAX_FILES = 400;
const MAX_BYTES = 300_000;
const MAX_SHOWN = 8;

/** The members an object is known to have; undefined when that can't be known. */
type Members = Set<string> | undefined;

interface Import {
  from: string;
  /** "default", "*" or the exported name. */
  name: string;
  local: string;
}

interface Script {
  imports: Import[];
  /** Exported names; undefined when they can't be known (CommonJS, a file that doesn't parse). */
  exports?: Set<string>;
  /** `export * from` targets. */
  reexports: string[];
  /** What calling an exported function returns, and what an exported object holds, by exported name. */
  returns: Map<string, Members>;
  holds: Map<string, Members>;
  /** const x = imported(...) : x -> the local name called. */
  made: Map<string, string>;
  /** Members read on a name: name -> members. */
  reads: Map<string, Set<string>>;
  /** Names declared more than once, or assigned again: what they hold can't be known. */
  unsure: Set<string>;
  /** Ids looked up on the page. */
  ids: Set<string>;
  /** It uses import or export, which only a module may. */
  esm: boolean;
  /** Names declared at its top (a plain script shares them with every file), or that it couldn't be read. */
  top: Set<string>;
  unread?: boolean;
  /** Names it uses that nothing defines there, and the line of the first use. */
  undefinedNames: Map<string, number>;
  /** Calls of plain names and of name.member, and what its exported functions can't do without. */
  calls: Call[];
  needs: Map<string, Needs>;
  /** Loading it does something. */
  starts: boolean;
  /** Functions and classes at its top. */
  defines: string[];
  /** Why it doesn't parse as the module it is: then nothing else is known about it. */
  broken?: string;
}

interface Page {
  scripts: { src?: string; code?: Script; module: boolean }[];
  ids: Set<string>;
  /** Its markup has handlers of its own (onclick=...). */
  handlers: boolean;
  /** Why a script written in it doesn't parse. */
  broken?: string;
}

interface Project {
  root: string;
  scripts: Map<string, Script>;
  pages: Map<string, Page>;
  /** Every member some file assigns (x.foo = ...), so reading it may be fine anywhere. */
  assigned: Set<string>;
  /** Ids given in code, and whether some are only known at run time. */
  madeIds: Set<string>;
  /** Names put on window, or declared by scripts that aren't modules: there for every file. */
  shared: Set<string>;
  /** Scripts from elsewhere, or plain ones that don't parse: any name may be theirs. */
  anyShared: boolean;
  dynamicIds: boolean;
}

const cache = new Map<string, { mtimeMs: number; size: number; text: string; script?: Script }>();

/**
 * Mismatches between files, as lines. With `only` (absolute path), just those that involve that file, and imports of
 * files that don't exist yet are not counted (they may be written next).
 */
export async function misfits(root: string, only?: string): Promise<string[]> {
  const project = await load(root).catch(() => undefined);
  if (!project) return [];
  const found: string[] = [];
  const rel = (f: string) => path.relative(root, f).split(path.sep).join("/");
  const involved = (...files: string[]) => !only || files.includes(only);

  for (const [file, script] of [...project.scripts, ...inline(project)]) {
    // (After a write, the syntax check has said it about the file itself.)
    if (script.broken && !only) found.push(`${rel(file)} doesn't parse (${script.broken}), so what it uses and offers couldn't be checked.`);
    if (involved(file) && !project.anyShared) {
      // (__NAMES__ like this are put in by build tools.)
      const byHome = new Map<string, string[]>();
      for (const [n, line] of script.undefinedNames) {
        if (project.shared.has(n) || n.startsWith("__")) continue;
        const home = [...project.scripts].find(([f, o]) => f !== file && o.exports?.has(n))?.[0] ?? "";
        byHome.set(home, [...(byHome.get(home) ?? []), `${n} (line ${line})`]);
      }
      for (const [home, names] of byHome) found.push(`${rel(file)} uses ${names.slice(0, 10).join(", ")}, not defined or imported there${home ? `; ${rel(home)} exports ${names.length > 1 ? "them" : "it"}` : ""}.`);
    }
    const bad = new Map<string, string[]>();
    for (const imp of script.imports) {
      const target = resolveImport(project, file, imp.from);
      if (target === undefined) continue;
      if (target === null) {
        if (!only) found.push(`${rel(file)} imports ${imp.from}, which doesn't exist.`);
        continue;
      }
      if (!involved(file, target) || imp.name === "*") continue;
      if (only === file && project.scripts.get(target)?.broken && !bad.has(target)) found.push(`${rel(file)} imports from ${rel(target)}, which doesn't parse: ${project.scripts.get(target)!.broken}.`);
      const names = exportsOf(project, target);
      if (names && !names.has(imp.name)) bad.set(target, [...(bad.get(target) ?? []), imp.name === "default" ? "a default export" : imp.name]);
    }
    for (const [target, names] of bad) found.push(`${rel(file)} imports ${names.join(", ")} from ${rel(target)}, which exports: ${list(exportsOf(project, target)!)}.`);

    for (const [name, members] of script.reads) {
      if (script.unsure.has(name)) continue;
      const called = script.made.get(name);
      const imp = script.imports.find((i) => i.local === (called ?? name));
      const target = imp && resolveImport(project, file, imp.from);
      if (!imp || !target || !involved(file, target)) continue;
      const source = project.scripts.get(target);
      const known = called ? source?.returns.get(imp.name) : source?.holds.get(imp.name);
      if (!known) continue;
      const missing = [...members].filter((m) => !known.has(m) && !project.assigned.has(m) && !BUILTIN.has(m));
      if (missing.length) found.push(`${rel(file)} uses ${missing.map((m) => `${name}.${m}`).join(", ")}, but ${called ? `${imp.name}() in ${rel(target)} returns` : `${imp.name} in ${rel(target)} has`}: ${list(known)}.`);
    }
  }

  for (const [file, script] of [...project.scripts, ...inline(project)]) {
    for (const call of script.calls) {
      if (script.unsure.has(call.on ?? call.name)) continue;
      const imp = script.imports.find((i) => i.local === (call.on ?? call.name) && (call.on ? i.name === "*" : i.name !== "*"));
      const target = imp && resolveImport(project, file, imp.from);
      const need = target ? project.scripts.get(target)?.needs.get(call.on ? call.name : imp.name) : undefined;
      if (!target || !need || !involved(file, target)) continue;
      const missing = need.params.filter((p, i) => i >= call.args && need.needed[i]);
      if (missing.length) found.push(`${rel(file)} line ${call.line} calls ${call.on ? `${call.on}.` : ""}${call.name} with ${call.args} value${call.args === 1 ? "" : "s"}, but ${rel(target)} has ${call.on ? call.name : imp.name}(${need.params.join(", ")}) and uses ${missing.join(", ")} without checking whether ${missing.length > 1 ? "they were" : "it was"} given.`);
    }
  }

  if (!only) {
    for (const [pageFile, page] of project.pages) {
      if (page.handlers || !page.scripts.length) continue;
      const reach = reachable(project, pageFile, page);
      const all = page.scripts.every((s) => s.code || (s.src && resolveImport(project, pageFile, /^[./]/.test(s.src) ? s.src : `./${s.src}`)));
      const known = all && reach.length > 0 && reach.every(([f, s]) => !s.unread && s.imports.every((i) => resolveImport(project, f, i.from)) && !s.reexports.length);
      const entry = reach.find(([, s]) => s.defines.length);
      if (known && entry && reach.every(([, s]) => !s.starts)) found.push(`Nothing happens when ${rel(pageFile)} is opened: ${rel(entry[0])} only defines ${entry[1].defines.slice(0, 5).join(", ")}, and no script it loads calls anything.`);
    }
  }

  for (const [pageFile, page] of project.pages) {
    if (page.broken && !only) found.push(`A script in ${rel(pageFile)} doesn't parse (${page.broken}), so none of it runs.`);
    for (const s of page.scripts) {
      if (s.module) continue;
      const target = s.src ? resolveImport(project, pageFile, /^[./]/.test(s.src) ? s.src : `./${s.src}`) : undefined;
      const script = s.code ?? (target ? project.scripts.get(target) : undefined);
      if (script?.esm && involved(pageFile, ...(target ? [target] : []))) {
        found.push(`${rel(pageFile)} ${s.src ? `loads ${s.src} as a plain script, but it` : "has a plain script that"} uses import or export: the script tag needs type="module".`);
      }
    }
  }

  if (!project.dynamicIds) {
    for (const [pageFile, page] of project.pages) {
      const reach = reachable(project, pageFile, page);
      for (const [file, script] of reach) {
        if (!involved(file, pageFile)) continue;
        const missing = [...script.ids].filter((id) => !page.ids.has(id) && !project.madeIds.has(id));
        if (missing.length) found.push(`${rel(file)} looks up the element${missing.length > 1 ? "s" : ""} ${missing.map((i) => `"${i}"`).join(", ")}, but ${rel(pageFile)} has the ids: ${list(page.ids)}.`);
      }
    }
  }
  return [...new Set(found)];
}

/** For the result of a write or edit. "" when everything fits or there's nothing to check. */
export async function fitNote(root: string, file: string): Promise<string> {
  if (!/\.(m?js|html?)$/i.test(file) || path.relative(root, file).startsWith("..")) return "";
  const found = await misfits(root, file);
  return found.length ? `\nDoesn't fit the other files:\n${shown(found)}` : "";
}

export function shown(found: string[]): string {
  return found.slice(0, MAX_SHOWN).map((f) => `- ${f}`).join("\n") + (found.length > MAX_SHOWN ? `\n(and ${found.length - MAX_SHOWN} more)` : "");
}

// ---- the project ----

async function load(root: string): Promise<Project> {
  const project: Project = { root, scripts: new Map(), pages: new Map(), assigned: new Set(), shared: new Set(), anyShared: false, madeIds: new Set(), dynamicIds: false };
  const files: string[] = [];
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > 8 || files.length > MAX_FILES) return;
    for (const e of await fs.readdir(dir, { withFileTypes: true }).catch(() => [])) {
      if (e.isDirectory() && !SKIP.has(e.name) && !e.name.startsWith(".")) await walk(path.join(dir, e.name), depth + 1);
      else if (e.isFile() && /\.(m?js|html?)$/i.test(e.name)) files.push(path.join(dir, e.name));
    }
  };
  await walk(root, 0);
  if (files.length > MAX_FILES) throw new Error("too many files to compare");
  for (const file of files) {
    const st = await fs.stat(file).catch(() => undefined);
    if (!st || st.size > MAX_BYTES) continue;
    let c = cache.get(file);
    if (!c || c.mtimeMs !== st.mtimeMs || c.size !== st.size) {
      c = { mtimeMs: st.mtimeMs, size: st.size, text: await fs.readFile(file, "utf8") };
      if (/js$/i.test(file)) c.script = readScript(c.text);
      if (cache.size > 2000) cache.clear();
      cache.set(file, c);
    }
    if (/js$/i.test(file)) project.scripts.set(file, c.script!);
    else project.pages.set(file, readPage(c.text));
    for (const m of c.text.matchAll(/\b(?:window|globalThis|self|global)(?:\.([A-Za-z_$][\w$]*)|\[["'`]([\w$]+)["'`]\])\s*(?:\?\?|\|\|)?=(?!=)/g)) project.shared.add(m[1] ?? m[2]!);
    if (/(?:Object\.assign|defineProperty|defineProperties)\(\s*(?:window|globalThis|self|global)\b|\beval\(|\bwith\s*\(/.test(c.text)) project.anyShared = true;
    if (/<script\b[^>]*\bsrc\s*=\s*["']?(?:https?:)?\/\//i.test(c.text) || /\bimportScripts\(/.test(c.text)) project.anyShared = true;
    for (const m of c.text.matchAll(/\.([A-Za-z_$][\w$]*)\s*(?:=(?!=)|\+\+|--|[-+*/%|&^]=)/g)) project.assigned.add(m[1]!);
    if (/js$/i.test(file) || /<script/i.test(c.text)) {
      for (const m of c.text.matchAll(/\bid\s*[=:]\s*\\?["'`]([\w-]+)/g)) project.madeIds.add(m[1]!);
      for (const m of c.text.matchAll(/setAttribute\(\s*["']id["']\s*,\s*["']([\w-]+)["']/g)) project.madeIds.add(m[1]!);
      if (/\.id\s*=\s*(?!["'=])|setAttribute\(\s*["']id["']\s*,\s*(?!["'])|\bid=\\?["']?\$\{/.test(c.text)) project.dynamicIds = true;
    }
  }
  // What plain scripts declare at their top is there for all.
  for (const [pageFile, page] of project.pages) {
    for (const sc of page.scripts) {
      if (sc.module) continue;
      const target = sc.src ? resolveImport(project, pageFile, /^[./]/.test(sc.src) ? sc.src : `./${sc.src}`) : undefined;
      if (sc.src && !target) project.anyShared = true;
      const script = sc.code ?? (target ? project.scripts.get(target) : undefined);
      if (script?.unread) project.anyShared = true;
      for (const n of script?.top ?? []) project.shared.add(n);
    }
    for (const id of page.ids) if (/^[A-Za-z_$][\w$]*$/.test(id)) project.shared.add(id); // an element's id is a name on window
  }
  // An id in one page's markup isn't an id in another's.
  for (const page of project.pages.values()) for (const id of page.ids) project.madeIds.delete(id);
  return project;
}

/** Scripts written inside pages take part like files of their own. */
function inline(project: Project): [string, Script][] {
  return [...project.pages].flatMap(([file, page]) => page.scripts.flatMap((s) => (s.code ? [[file, s.code] as [string, Script]] : [])));
}

/** The file an import means; null when it doesn't exist, undefined when it isn't a local file (or not one we read). */
function resolveImport(project: Project, from: string, spec: string): string | null | undefined {
  if (!/^\.{0,2}\//.test(spec)) return undefined;
  const clean = spec.replace(/[?#].*$/, "");
  const base = clean.startsWith("/") ? path.join(project.root, clean) : path.resolve(path.dirname(from), clean);
  for (const f of [base, `${base}.js`, `${base}.mjs`, path.join(base, "index.js")]) if (project.scripts.has(f)) return f;
  // Other kinds of file (TypeScript, JSON, styles), and paths only a server or bundler knows, aren't judged.
  return !clean.startsWith("/") && /\.m?js$/i.test(clean) && !existsSync(base) ? null : undefined;
}

function exportsOf(project: Project, file: string, seen = new Set<string>()): Set<string> | undefined {
  const s = project.scripts.get(file);
  if (!s?.exports || seen.has(file)) return seen.has(file) ? new Set() : undefined;
  seen.add(file);
  const out = new Set(s.exports);
  for (const r of s.reexports) {
    const target = resolveImport(project, file, r);
    const more = target ? exportsOf(project, target, seen) : undefined;
    if (!more) return undefined;
    for (const n of more) if (n !== "default") out.add(n);
  }
  return out;
}

/** The scripts a page runs: its own, the ones it names, and what those import. */
function reachable(project: Project, file: string, page: Page): [string, Script][] {
  const out: [string, Script][] = [];
  const seen = new Set<string>();
  const follow = (from: string, s: Script) => {
    for (const i of s.imports) {
      const t = resolveImport(project, from, i.from);
      if (t) visit(t);
    }
  };
  const visit = (f: string) => {
    const s = project.scripts.get(f);
    if (!s || seen.has(f)) return;
    seen.add(f);
    out.push([f, s]);
    follow(f, s);
  };
  for (const s of page.scripts) {
    if (s.code) {
      out.push([file, s.code]);
      follow(file, s.code);
    } else if (s.src) {
      const t = resolveImport(project, file, /^[./]/.test(s.src) ? s.src : `./${s.src}`);
      if (t) visit(t);
    }
  }
  return out;
}

// ---- reading files ----

function readPage(html: string): Page {
  const page: Page = { scripts: [], ids: new Set(), handlers: false };
  const body = html.replace(/<!--[\s\S]*?-->/g, "");
  const markup = body.replace(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi, (_, attrs: string, code: string) => {
    const src = attrs.match(/\bsrc\s*=\s*["']?([^"'\s>]+)/i)?.[1];
    const type = attrs.match(/\btype\s*=\s*["']?([^"'\s>]+)/i)?.[1] ?? "";
    const module = /^module$/i.test(type);
    if (src) page.scripts.push({ src, module });
    else if (/^(module|text\/javascript|application\/javascript)?$/i.test(type)) page.scripts.push({ code: readScript(code), module });
    return "";
  });
  for (const m of markup.matchAll(/\sid\s*=\s*["']?([\w:.-]+)/gi)) page.ids.add(m[1]!);
  page.broken = inlineError(html) || undefined;
  page.handlers = /\son[a-z]+\s*=|javascript:/i.test(markup);
  return page;
}

function readScript(code: string): Script {
  const s: Script = { imports: [], reexports: [], returns: new Map(), holds: new Map(), made: new Map(), reads: new Map(), unsure: new Set(), ids: new Set(), esm: false, undefinedNames: new Map(), top: new Set(), calls: [], needs: new Map(), starts: true, defines: [] };
  const { program, error } = parseModule(code);
  if (!program) {
    s.unread = true;
    if (error && usesModules(code)) s.broken = error;
    return s; // nothing else is known about it
  }
  if (usesModules(code)) for (const [name, at] of undeclared(program)) s.undefinedNames.set(name, code.slice(0, at).split("\n").length);
  const exported = new Set<string>();
  const returns = new Map<string, Members>();
  const holds = new Map<string, Members>();
  /** Local name -> the names it is exported under. */
  const under = new Map<string, string[]>();
  const exportAs = (local: string, name: string) => {
    exported.add(name);
    under.set(local, [...(under.get(local) ?? []), name]);
  };

  const declare = (d: AnyNode): string[] => {
    if (d.type === "FunctionDeclaration" || d.type === "ClassDeclaration") return d.id ? [(d.id as AnyNode).name as string] : [];
    if (d.type === "VariableDeclaration") return (d.declarations as AnyNode[]).flatMap((v) => patternNames(v.id as AnyNode));
    return [];
  };
  const body = program.body as AnyNode[];
  s.starts = startsSomething(program);
  s.calls = calledWith(program, code);
  const required = needs(program);
  for (const n of body) {
    const d = n.type === "ExportNamedDeclaration" || n.type === "ExportDefaultDeclaration" ? (n.declaration as AnyNode | null) : n;
    if (d && /^(Function|Class)Declaration$/.test(d.type) && d.id) s.defines.push((d.id as AnyNode).name as string);
  }
  for (const n of body) for (const name of declare(n)) s.top.add(name);
  visit(program, (n) => {
    if (n.type === "VariableDeclaration" && n.kind === "var") for (const name of declare(n)) s.top.add(name);
  }, true);
  for (const n of body) {
    if (n.type === "ImportDeclaration") {
      const from = (n.source as AnyNode).value as string;
      const specs = n.specifiers as AnyNode[];
      if (!specs.length) s.imports.push({ from, name: "*", local: "" });
      for (const sp of specs) {
        const local = (sp.local as AnyNode).name as string;
        if (sp.type === "ImportDefaultSpecifier") s.imports.push({ from, name: "default", local });
        else if (sp.type === "ImportNamespaceSpecifier") s.imports.push({ from, name: "*", local });
        else s.imports.push({ from, name: nameOf(sp.imported as AnyNode), local });
      }
    } else if (n.type === "ExportNamedDeclaration") {
      const from = n.source ? ((n.source as AnyNode).value as string) : undefined;
      if (n.declaration) for (const name of declare(n.declaration as AnyNode)) exportAs(name, name);
      for (const sp of n.specifiers as AnyNode[]) {
        const local = nameOf(sp.local as AnyNode);
        if (from) {
          s.imports.push({ from, name: local, local: "" });
          exported.add(nameOf(sp.exported as AnyNode));
        } else exportAs(local, nameOf(sp.exported as AnyNode));
      }
    } else if (n.type === "ExportDefaultDeclaration") {
      exported.add("default");
      const d = n.declaration as AnyNode;
      if (d.type === "Identifier") under.set(d.name as string, [...(under.get(d.name as string) ?? []), "default"]);
      else if (d.type === "FunctionDeclaration" || d.type === "FunctionExpression" || d.type === "ArrowFunctionExpression") s.returns.set("default", returnedMembers(d));
      else s.holds.set("default", objectMembers(d));
      const r = d.id ? required.get((d.id as AnyNode).name as string) : undefined;
      if (r) s.needs.set("default", r);
    } else if (n.type === "ExportAllDeclaration") {
      if (n.exported) exported.add(nameOf(n.exported as AnyNode));
      else s.reexports.push((n.source as AnyNode).value as string);
    }
  }

  const declaredAt = new Map<string, number>();
  visit(program, (n, parent) => {
    switch (n.type) {
      case "FunctionDeclaration":
        if (n.id) returns.set((n.id as AnyNode).name as string, returnedMembers(n));
        break;
      case "VariableDeclarator": {
        for (const name of patternNames(n.id as AnyNode)) declaredAt.set(name, (declaredAt.get(name) ?? 0) + 1);
        const id = n.id as AnyNode;
        let init = n.init as AnyNode | null;
        if (id.type !== "Identifier" || !init) break;
        const name = id.name as string;
        if (init.type === "AwaitExpression") break;
        if (init.type === "ArrowFunctionExpression" || init.type === "FunctionExpression") returns.set(name, returnedMembers(init));
        else holds.set(name, objectMembers(init));
        if (init.type === "CallExpression" && (init.callee as AnyNode).type === "Identifier") s.made.set(name, (init.callee as AnyNode).name as string);
        break;
      }
      case "AssignmentExpression":
        for (const name of patternNames(n.left as AnyNode)) s.unsure.add(name);
        // x[key] = ...: it may hold anything.
        if ((n.left as AnyNode).type === "MemberExpression" && (n.left as AnyNode).computed && ((n.left as AnyNode).object as AnyNode).type === "Identifier") s.unsure.add(((n.left as AnyNode).object as AnyNode).name as string);
        break;
      case "MemberExpression": {
        const o = n.object as AnyNode;
        const p = n.property as AnyNode;
        const target = parent?.type === "AssignmentExpression" && parent.left === n;
        if (o.type === "Identifier" && !n.computed && !n.optional && !target) {
          const set = s.reads.get(o.name as string) ?? new Set<string>();
          set.add(p.name as string);
          s.reads.set(o.name as string, set);
        }
        break;
      }
      case "CallExpression": {
        const callee = memberPath(n.callee as AnyNode);
        const arg = (n.arguments as AnyNode[])[0];
        if (/^Object\.(assign|defineProperty|defineProperties|setPrototypeOf)$/.test(callee ?? "") && arg?.type === "Identifier") s.unsure.add(arg.name as string);
        if (arg?.type !== "Literal" || typeof arg.value !== "string" || n.optional || parent?.type === "ChainExpression") break;
        if (callee === "document.getElementById") s.ids.add(arg.value);
        else if (callee === "document.querySelector" && /^#[\w-]+$/.test(arg.value)) s.ids.add(arg.value.slice(1));
        break;
      }
      default:
        // Parameters and the like hide names from outside; what they hold isn't known.
        if (/Function|ArrowFunction/.test(n.type)) for (const prm of (n.params as AnyNode[]) ?? []) for (const name of patternNames(prm)) s.unsure.add(name);
    }
    if (n.type === "FunctionDeclaration") for (const prm of n.params as AnyNode[]) for (const name of patternNames(prm)) s.unsure.add(name);
    if (n.type === "CatchClause" && n.param) for (const name of patternNames(n.param as AnyNode)) s.unsure.add(name);
  });
  for (const [name, count] of declaredAt) if (count > 1 || s.imports.some((i) => i.local === name)) s.unsure.add(name);

  for (const [local, names] of under) {
    for (const name of names) {
      if (s.unsure.has(local)) continue;
      if (returns.has(local)) s.returns.set(name, returns.get(local));
      if (holds.has(local)) s.holds.set(name, holds.get(local));
      const r = required.get(local);
      if (r) s.needs.set(name, r);
    }
  }
  const esm = (s.esm = exported.size > 0 || s.reexports.length > 0 || s.imports.length > 0);
  if (esm || !/\bexports\b/.test(code)) s.exports = exported; // otherwise CommonJS, whose exports aren't read here
  return s;
}

/** Members every object has, and those of arrays, functions and promises (a name may hold one of those after all). */
const BUILTIN = new Set(["constructor", "toString", "valueOf", "hasOwnProperty", "isPrototypeOf", "propertyIsEnumerable", "toLocaleString", "__proto__", "then", "catch", "finally", "length", "name", "call", "apply", "bind"]);

/** The members of an object literal (also frozen), or undefined when it holds more than can be read off it. */
function objectMembers(n: AnyNode): Members {
  if (n.type === "CallExpression" && /^Object\.(freeze|seal)$/.test(memberPath(n.callee as AnyNode) ?? "")) {
    const arg = (n.arguments as AnyNode[])[0];
    return arg ? objectMembers(arg) : undefined;
  }
  if (n.type !== "ObjectExpression") return undefined;
  const out = new Set<string>();
  for (const p of n.properties as AnyNode[]) {
    if (p.type !== "Property" || p.computed) return undefined;
    out.add(nameOf(p.key as AnyNode));
  }
  return out.size ? out : undefined; // an empty one is there to be filled
}

/** What calling a function gives, when every return is an object literal (all of them together). */
function returnedMembers(fn: AnyNode): Members {
  if (fn.async || fn.generator) return undefined;
  const b = fn.body as AnyNode;
  if (b.type !== "BlockStatement") return objectMembers(b);
  const all = new Set<string>();
  let known = true;
  let any = false;
  visit(b, (n) => {
    if (n.type !== "ReturnStatement") return;
    any = true;
    const m = n.argument ? objectMembers(n.argument as AnyNode) : undefined;
    if (!m) known = false;
    else for (const k of m) all.add(k);
  }, true);
  return known && any ? all : undefined;
}

function visit(node: AnyNode, see: (n: AnyNode, parent?: AnyNode) => void, ownOnly = false, parent?: AnyNode, top = true) {
  see(node, parent);
  if (ownOnly && !top && /Function|Class/.test(node.type)) return;
  for (const v of Object.values(node)) {
    for (const child of Array.isArray(v) ? v : [v]) {
      if (child && typeof child === "object" && typeof (child as AnyNode).type === "string") visit(child as AnyNode, see, ownOnly, node, false);
    }
  }
}

function memberPath(n: AnyNode): string | undefined {
  if (n.type === "Identifier") return n.name as string;
  if (n.type === "MemberExpression" && !n.computed) {
    const o = memberPath(n.object as AnyNode);
    return o && `${o}.${(n.property as AnyNode).name as string}`;
  }
  return undefined;
}

function patternNames(p: AnyNode | null): string[] {
  switch (p?.type) {
    case "Identifier":
      return [p.name as string];
    case "ObjectPattern":
      return (p.properties as AnyNode[]).flatMap((x) => patternNames((x.type === "RestElement" ? x.argument : x.value) as AnyNode));
    case "ArrayPattern":
      return (p.elements as (AnyNode | null)[]).flatMap((x) => patternNames(x));
    case "RestElement":
      return patternNames(p.argument as AnyNode);
    case "AssignmentPattern":
      return patternNames(p.left as AnyNode);
    default:
      return [];
  }
}

const nameOf = (n: AnyNode) => String(n.type === "Identifier" ? n.name : n.value);
const list = (names: Set<string>) => (names.size ? [...names].slice(0, 25).join(", ") + (names.size > 25 ? ", …" : "") : "(none)");
