// What files offer, in a few lines each, as they are on disk now. Stands in
// for their text when that has been cleared from view: code writes it, so it
// is never out of date and never made up.

import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import { scriptOutline } from "./js.ts";

const MAX_BYTES = 300_000;
const PER_FILE = 900;
const LINE = 160;

/** Lines worth keeping in other languages. */
const DECLARATIONS: Record<string, RegExp> = {
  py: /^(?:class|def|async def)\s.*?:\s*$|^ {4}(?:def|async def)\s.*?:\s*$|^[A-Z][A-Z0-9_]*\s*=/,
  ts: /^export\s.+/,
  rs: /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:fn|struct|enum|trait|impl|const|type|mod)\s.+/,
  go: /^(?:func|type|const|var)\s.+/,
  java: /^\s*(?:public|protected)\s.+[({]\s*$/,
  css: /^(?::root|@media|@keyframes|--)\b.*/,
};
const KIND: Record<string, string> = { py: "py", ts: "ts", tsx: "ts", mts: "ts", rs: "rs", go: "go", java: "java", kt: "java", cs: "java" };

export function outlineOf(file: string, text: string): string[] {
  const ext = path.extname(file).slice(1).toLowerCase();
  if (/^(m|c)?jsx?$/.test(ext)) return scriptOutline(text);
  if (/^html?$/.test(ext)) {
    const ids = [...text.matchAll(/\sid\s*=\s*["']?([\w:.-]+)/gi)].map((m) => m[1]!);
    const scripts = [...text.matchAll(/<script\b([^>]*)>/gi)].map((m) => `${m[1]!.match(/src\s*=\s*["']?([^"'\s>]+)/i)?.[1] ?? "inline"}${/type\s*=\s*["']?module/i.test(m[1]!) ? " (module)" : ""}`);
    return [...(ids.length ? [`ids: ${ids.join(", ")}`] : []), ...(scripts.length ? [`scripts: ${scripts.join(", ")}`] : [])];
  }
  const re = DECLARATIONS[KIND[ext] ?? ""];
  return re ? text.split("\n").filter((l) => re.test(l)).map((l) => l.trimEnd().replace(/\s*\{\s*$/, "")) : [];
}

/** What separates words in a shell command, quotes and brackets included: a file named inside a script is found too. */
const SHELL_WORDS = /[\s;|&()<>"'`=,[\]{}$]+/;

/**
 * The workspace files a shell command names (cat, sed -n, head, a for loop over files, a script opening one...):
 * words that look like paths and are files in the workspace, after a leading `cd dir &&`. Reading files with the
 * shell leaves the same outlines as reading them with the read tool when the output is cleared.
 */
export function shellPaths(cwd: string, command: string): string[] {
  const cd = command.match(/^\s*cd\s+(?:"([^"]+)"|'([^']+)'|(\S+))\s*(?:&&|;)/);
  const base = cd ? path.resolve(cwd, cd[1] ?? cd[2] ?? cd[3]!) : cwd;
  const found = new Set<string>();
  for (const word of command.split(SHELL_WORDS)) {
    if (word.length > 300 || word.startsWith("-") || !/^[\w./@+-]+$/.test(word) || !/[./]/.test(word)) continue;
    const abs = path.resolve(base, word);
    const rel = path.relative(cwd, abs);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) continue;
    try {
      if (statSync(abs).isFile()) found.add(abs);
    } catch {
      /* not a file here */
    }
    if (found.size >= 40) break;
  }
  return [...found];
}

/** Newest work first; what doesn't fit is named with its size. "" when none of the files is there. */
export function outlineFiles(cwd: string, paths: string[], maxChars: number): string {
  const parts: string[] = [];
  const named: string[] = [];
  let used = 0;
  for (const abs of new Set(paths.map((p) => path.resolve(cwd, p)))) {
    let text: string;
    try {
      if (statSync(abs).size > MAX_BYTES) continue;
      text = readFileSync(abs, "utf8");
    } catch {
      continue; // deleted since, or not a file
    }
    if (text.includes("\0")) continue;
    const rel = path.relative(cwd, abs);
    const shown = rel.startsWith("..") ? abs : rel;
    const head = `${shown} (${text.split("\n").length} lines)`;
    const lines: string[] = [];
    let size = head.length;
    for (const l of outlineOf(abs, text)) {
      const cut = l.length > LINE * 2 ? `${l.slice(0, LINE * 2)}…` : l;
      if (size + cut.length > PER_FILE) {
        lines.push("  …");
        break;
      }
      size += cut.length + 3;
      lines.push(`  ${cut}`);
    }
    if (used + size > maxChars) {
      named.push(head);
      continue;
    }
    used += size;
    parts.push([head, ...lines].join("\n"));
  }
  if (named.length) parts.push(`Also: ${named.slice(0, 30).join(", ")}`);
  return parts.join("\n");
}
