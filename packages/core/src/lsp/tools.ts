// Code tools backed by language servers: one `code` tool for looking around
// (definition, references, hover, outline, symbol search) and `rename` for
// changing a name everywhere. Models never count columns: they give the file,
// the symbol's text and (optionally) its line, and Athena finds the position.
// Errors after an edit come from here too (editDiagnostics), so a broken
// change is seen at once rather than at the next build.

import { promises as fs, readFileSync } from "node:fs";
import path from "node:path";
import { allowWrite } from "../tools/files.ts";
import { displayPath, isInside, resolvePath } from "../tools/paths.ts";
import { fail, ok, type Tool, type ToolContext } from "../tools/types.ts";
import { fromUri, toUri, type LspClient, type Location, type Position, type Range } from "./client.ts";
import { editDiagnostics } from "./diagnostics.ts";
import type { LanguageServers } from "./manager.ts";

const MAX_RESULTS = 60;

function lineText(file: string, line: number): string {
  try {
    return (readFileSync(file, "utf8").split("\n")[line] ?? "").trim().slice(0, 160);
  } catch {
    return "";
  }
}

/** Where a symbol is: on the given line (1-based) if any, else its first whole-word use in the file. */
export function findSymbol(text: string, symbol: string, line?: number): Position | undefined {
  const re = new RegExp(`(?<![\\w$])${symbol.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w$])`);
  const lines = text.split("\n");
  const at = (i: number) => {
    const m = re.exec(lines[i] ?? "");
    return m ? { line: i, character: m.index } : undefined;
  };
  if (line !== undefined) {
    // Small models are often a line or two off: look nearby too.
    for (const d of [0, -1, 1, -2, 2, -3, 3]) {
      const p = at(line - 1 + d);
      if (p) return p;
    }
  }
  for (let i = 0; i < lines.length; i++) {
    const p = at(i);
    if (p) return p;
  }
  return undefined;
}

function where(cwd: string, loc: Location): string {
  const file = fromUri(loc.uri);
  const shown = isInside(cwd, file) ? displayPath(cwd, file) : file;
  return `${shown}:${loc.range.start.line + 1}: ${lineText(file, loc.range.start.line)}`;
}

const toLocations = (r: unknown): Location[] =>
  (Array.isArray(r) ? r : r ? [r] : []).map((x: any) => (x.targetUri ? { uri: x.targetUri, range: x.targetSelectionRange ?? x.targetRange } : x)).filter((x: any) => x?.uri && x?.range);

const KIND: Record<number, string> = { 1: "file", 2: "module", 3: "namespace", 4: "package", 5: "class", 6: "method", 7: "property", 8: "field", 9: "constructor", 10: "enum", 11: "interface", 12: "function", 13: "variable", 14: "constant", 15: "string", 16: "number", 17: "boolean", 18: "array", 19: "object", 20: "key", 21: "null", 22: "enum member", 23: "struct", 24: "event", 25: "operator", 26: "type parameter" };

function hoverText(h: any): string {
  const c = h?.contents;
  const parts = Array.isArray(c) ? c : c ? [c] : [];
  return parts
    .map((p: any) => (typeof p === "string" ? p : (p.value ?? "")))
    .join("\n")
    .trim();
}

async function serverFor(ctx: ToolContext, file: string): Promise<LspClient | string> {
  if (!ctx.lsp) return "Code navigation isn't available here.";
  try {
    const r = await ctx.lsp.forFile(file, ctx.ask);
    if ("client" in r) {
      await r.client.ready(120_000, r.spec.reportsStatus);
      return r.client;
    }
    return "missing" in r ? r.note : `There's no language server for ${path.extname(file) || "these"} files. Use grep and read.`;
  } catch (e) {
    return (e as Error).message;
  }
}

/** A project file for a language's server to load, so symbol search sees the project. */
async function anyFileOf(cwd: string, extensions: string[]): Promise<string | undefined> {
  const SKIP = new Set(["node_modules", ".git", "target", "dist", "build", ".venv", "venv", "__pycache__"]);
  const queue = [cwd];
  let seen = 0;
  while (queue.length && seen < 3000) {
    const dir = queue.shift()!;
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const e of entries) {
      seen++;
      if (e.isDirectory()) {
        if (!SKIP.has(e.name) && !e.name.startsWith(".")) queue.push(path.join(dir, e.name));
      } else if (extensions.includes(path.extname(e.name).toLowerCase())) return path.join(dir, e.name);
    }
  }
  return undefined;
}

export function makeCodeTool(): Tool {
  return {
    name: "code",
    readOnly: true,
    description:
      "Navigate code with the language's own analyzer (follows imports and scopes; unlike grep, no false matches). " +
      "action definition (where a symbol is defined), references (everywhere it's used), hover (its type and docs), outline (a file's functions, classes and types), symbols (find a function or type by name across the project). " +
      "Give path and symbol (its exact text); line is where it appears, if you know it.",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["definition", "references", "hover", "outline", "symbols"] },
        path: { type: "string", description: "The file (outline, and where the symbol appears for the others)" },
        symbol: { type: "string", description: "The symbol's exact text, e.g. parseConfig; for symbols, the name to search for" },
        line: { type: "integer", description: "Line where the symbol appears (1-based), if known" },
      },
      required: ["action"],
    },
    async run(args, ctx) {
      const action = String(args.action);
      const symbol = args.symbol === undefined ? "" : String(args.symbol).trim();

      if (action === "symbols") {
        if (!symbol) return fail("Give the name to search for as symbol.");
        if (!ctx.lsp) return fail("Code navigation isn't available here.");
        let running = await ctx.lsp.running();
        if (!running.length) {
          // Start the server for the project's main language by opening one of its files.
          for (const spec of ctx.lsp.specs) {
            const file = await anyFileOf(ctx.cwd, spec.extensions);
            if (!file) continue;
            const c = await serverFor(ctx, file);
            if (typeof c !== "string") {
              c.sync(file);
              running = [c];
              break;
            }
          }
        }
        if (!running.length) return fail("No language server is running for this project. Use grep to find it.");
        const found: string[] = [];
        for (const c of running) {
          const r = await c.request<any[]>("workspace/symbol", { query: symbol }, 30_000).catch(() => []);
          for (const s of r ?? []) {
            if (!s.location?.uri) continue;
            const file = fromUri(s.location.uri);
            if (!isInside(ctx.cwd, file)) continue;
            found.push(`${KIND[s.kind] ?? "symbol"} ${s.name}${s.containerName ? ` (in ${s.containerName})` : ""}: ${displayPath(ctx.cwd, file)}:${(s.location.range?.start?.line ?? 0) + 1}`);
          }
        }
        if (!found.length) return ok(`No symbols named like "${symbol}" in this project.`);
        return ok(`${found.slice(0, MAX_RESULTS).join("\n")}${found.length > MAX_RESULTS ? `\n(${found.length - MAX_RESULTS} more; be more specific)` : ""}`);
      }

      if (!args.path) return fail("Give the path of the file.");
      const file = resolvePath(ctx.cwd, String(args.path));
      let text: string;
      try {
        text = await fs.readFile(file, "utf8");
      } catch {
        return fail(`No file at ${displayPath(ctx.cwd, file)}.`);
      }
      const client = await serverFor(ctx, file);
      if (typeof client === "string") return fail(client);
      client.sync(file, text);
      const uri = toUri(file);

      if (action === "outline") {
        const r = await client.request<any[]>("textDocument/documentSymbol", { textDocument: { uri } }).catch((e: Error) => e);
        if (r instanceof Error) return fail(r.message);
        const lines: string[] = [];
        const walk = (items: any[], depth: number) => {
          for (const s of items ?? []) {
            const range: Range | undefined = s.selectionRange ?? s.range ?? s.location?.range;
            if ([13, 14, 7, 8].includes(s.kind) && depth > 1) continue; // locals and fields deep inside are noise
            lines.push(`${"  ".repeat(depth)}${KIND[s.kind] ?? "symbol"} ${s.name}${s.detail ? ` ${String(s.detail).slice(0, 80)}` : ""}${range ? ` (line ${range.start.line + 1})` : ""}`);
            if (s.children) walk(s.children, depth + 1);
          }
        };
        walk(r ?? [], 0);
        return ok(lines.length ? `${displayPath(ctx.cwd, file)}:\n${lines.slice(0, 200).join("\n")}` : `${displayPath(ctx.cwd, file)} has no symbols.`);
      }

      if (!symbol) return fail("Give the symbol's exact text.");
      const pos = findSymbol(text, symbol, args.line === undefined ? undefined : Number(args.line));
      if (!pos) return fail(`"${symbol}" doesn't appear in ${displayPath(ctx.cwd, file)}${args.line !== undefined ? ` near line ${args.line}` : ""}.`);
      const params = { textDocument: { uri }, position: pos };

      if (action === "definition") {
        const r = await client.request("textDocument/definition", params).catch((e: Error) => e);
        if (r instanceof Error) return fail(r.message);
        const locs = toLocations(r);
        if (!locs.length) return ok(`No definition found for ${symbol} (it may be built in or from a library without sources).`);
        return ok(`${symbol} is defined at:\n${locs.slice(0, 10).map((l) => where(ctx.cwd, l)).join("\n")}`);
      }
      if (action === "references") {
        const r = await client.request("textDocument/references", { ...params, context: { includeDeclaration: true } }, 60_000).catch((e: Error) => e);
        if (r instanceof Error) return fail(r.message);
        const locs = toLocations(r);
        if (!locs.length) return ok(`No uses of ${symbol} found.`);
        const files = new Set(locs.map((l) => l.uri)).size;
        return ok(`${locs.length} use${locs.length === 1 ? "" : "s"} of ${symbol} in ${files} file${files === 1 ? "" : "s"}:\n${locs.slice(0, MAX_RESULTS).map((l) => where(ctx.cwd, l)).join("\n")}${locs.length > MAX_RESULTS ? `\n(${locs.length - MAX_RESULTS} more)` : ""}`);
      }
      if (action === "hover") {
        const r = await client.request("textDocument/hover", params).catch((e: Error) => e);
        if (r instanceof Error) return fail(r.message);
        const t = hoverText(r);
        return ok(t ? `${symbol} (line ${pos.line + 1}):\n${t.slice(0, 3000)}` : `No type information for ${symbol}.`);
      }
      return fail("action must be definition, references, hover, outline or symbols.");
    },
  };
}

/** Apply a language server's text edits to a file's text. Edits don't overlap; applying from the end keeps positions valid. */
export function applyEdits(text: string, edits: { range: Range; newText: string }[]): string {
  const starts = [0];
  for (let i = 0; i < text.length; i++) if (text[i] === "\n") starts.push(i + 1);
  const offset = (p: Position) => Math.min(text.length, (starts[p.line] ?? text.length) + p.character);
  const sorted = [...edits].sort((a, b) => offset(b.range.start) - offset(a.range.start));
  let out = text;
  for (const e of sorted) out = out.slice(0, offset(e.range.start)) + e.newText + out.slice(offset(e.range.end));
  return out;
}

export function makeRenameTool(): Tool {
  return {
    name: "rename",
    readOnly: false,
    description: "Rename a symbol (variable, function, type, field...) everywhere it's used, safely, with the language's own analyzer. Give the file, the symbol's exact text, its line if you know it, and the new name.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "A file where the symbol appears" },
        symbol: { type: "string", description: "The current name" },
        line: { type: "integer", description: "Line where it appears (1-based), if known" },
        new_name: { type: "string", description: "The new name" },
      },
      required: ["path", "symbol", "new_name"],
    },
    async run(args, ctx) {
      const file = resolvePath(ctx.cwd, String(args.path));
      const symbol = String(args.symbol ?? "").trim();
      const newName = String(args.new_name ?? "").trim();
      if (!symbol || !newName) return fail("Give symbol and new_name.");
      let text: string;
      try {
        text = await fs.readFile(file, "utf8");
      } catch {
        return fail(`No file at ${displayPath(ctx.cwd, file)}.`);
      }
      const client = await serverFor(ctx, file);
      if (typeof client === "string") return fail(client);
      client.sync(file, text);
      const pos = findSymbol(text, symbol, args.line === undefined ? undefined : Number(args.line));
      if (!pos) return fail(`"${symbol}" doesn't appear in ${displayPath(ctx.cwd, file)}.`);
      const edit = await client.request<any>("textDocument/rename", { textDocument: { uri: toUri(file) }, position: pos, newName }, 60_000).catch((e: Error) => e);
      if (edit instanceof Error) return fail(`The language server couldn't rename it: ${edit.message}`);
      const byFile = new Map<string, { range: Range; newText: string }[]>();
      for (const [uri, edits] of Object.entries((edit?.changes ?? {}) as Record<string, any[]>)) byFile.set(fromUri(uri), edits);
      for (const dc of edit?.documentChanges ?? []) if (dc.textDocument?.uri && dc.edits) byFile.set(fromUri(dc.textDocument.uri), [...(byFile.get(fromUri(dc.textDocument.uri)) ?? []), ...dc.edits]);
      if (!byFile.size) return fail(`Nothing to rename for ${symbol} there.`);
      for (const f of byFile.keys()) {
        if (!isInside(ctx.cwd, f) && !(await allowWrite(ctx, "rename", f, "Rename in"))) return fail(`The person declined changing ${f}, so nothing was renamed.`);
      }
      let count = 0;
      const changed: string[] = [];
      for (const [f, edits] of byFile) {
        const before = await fs.readFile(f, "utf8");
        const after = applyEdits(before, edits);
        await fs.writeFile(f, after);
        ctx.readFiles.set(f, (await fs.stat(f)).mtimeMs);
        client.sync(f, after);
        client.saved(f);
        count += edits.length;
        changed.push(isInside(ctx.cwd, f) ? displayPath(ctx.cwd, f) : f);
      }
      const check = await editDiagnostics(ctx, file, await fs.readFile(file, "utf8"));
      return ok(`Renamed ${symbol} to ${newName}: ${count} change${count === 1 ? "" : "s"} in ${changed.length} file${changed.length === 1 ? "" : "s"} (${changed.join(", ")}).${check}`);
    },
  };
}

export type { LanguageServers };
