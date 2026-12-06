// Which language server handles which files, how to find it, and how to
// install it when it's missing. Built in: TypeScript/JavaScript (TypeScript
// 7's own server), Python (pyright) and Rust (rust-analyzer). Others come from
// config: { "lsp": { "servers": { "go": { "command": ["gopls"], "extensions": [".go"] } } } }.

import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { CONFIG_DIR } from "../config.ts";

/** Where Athena installs the servers it offers to install. */
export const lspDir = () => process.env.ATHENA_LSP_DIR ?? path.join(CONFIG_DIR, "lsp");

export interface ServerSpec {
  id: string;
  label: string;
  extensions: string[];
  /** Files that mark a project's root, nearest first. */
  rootMarkers: string[];
  /** Candidate commands; the first whose program exists is used. */
  commands: string[][];
  languageId: (file: string) => string;
  initializationOptions?: unknown;
  /** How to install it: steps run in order (each an argv, no shell). */
  install?: { description: string; steps: string[][]; needs?: string };
  /** How long to wait for diagnostics after an edit. */
  diagnosticsMs?: number;
  /** How long diagnostics must stay quiet before they count as final. */
  settleMs?: number;
  /** The server reports when it has loaded the project; wait for that before queries. */
  reportsStatus?: boolean;
  /** It answers diagnostic requests and also pushes more of its own (rust-analyzer: cargo check's). Use both. */
  pushesToo?: boolean;
}

const ext = (f: string) => path.extname(f).toLowerCase();

const TS_LANG: Record<string, string> = { ".ts": "typescript", ".mts": "typescript", ".cts": "typescript", ".tsx": "typescriptreact", ".js": "javascript", ".mjs": "javascript", ".cjs": "javascript", ".jsx": "javascriptreact" };

export const TYPESCRIPT_VERSION = "7.0.2";
export const PYRIGHT_VERSION = "1.1.414";

export function builtinServers(): ServerSpec[] {
  const bin = (name: string) => path.join(lspDir(), "node_modules", ".bin", name);
  const npmInstall = (pkg: string) => ["npm", "install", "--prefix", lspDir(), "--no-audit", "--no-fund", "--save-exact", pkg];
  const cargoBin = path.join(os.homedir(), ".cargo", "bin");
  return [
    {
      id: "typescript",
      label: "TypeScript/JavaScript",
      extensions: Object.keys(TS_LANG),
      rootMarkers: ["tsconfig.json", "jsconfig.json", "package.json"],
      // TypeScript 7 ships a language server in its compiler.
      commands: [[bin("tsc"), "--lsp", "--stdio"]],
      languageId: (f) => TS_LANG[ext(f)] ?? "typescript",
      install: { description: `TypeScript ${TYPESCRIPT_VERSION} (npm, into ${lspDir()})`, steps: [npmInstall(`typescript@${TYPESCRIPT_VERSION}`)], needs: "npm" },
      diagnosticsMs: 6000,
    },
    {
      id: "python",
      label: "Python",
      extensions: [".py", ".pyi"],
      rootMarkers: ["pyproject.toml", "setup.py", "setup.cfg", "requirements.txt", "pyrightconfig.json"],
      commands: [[bin("pyright-langserver"), "--stdio"], ["pyright-langserver", "--stdio"], ["basedpyright-langserver", "--stdio"]],
      languageId: () => "python",
      install: { description: `pyright ${PYRIGHT_VERSION} (npm, into ${lspDir()})`, steps: [npmInstall(`pyright@${PYRIGHT_VERSION}`)], needs: "npm" },
      diagnosticsMs: 6000,
    },
    {
      id: "rust",
      label: "Rust",
      extensions: [".rs"],
      rootMarkers: ["Cargo.toml"],
      commands: [[path.join(cargoBin, "rust-analyzer")], ["rust-analyzer"]],
      languageId: () => "rust",
      // rust-analyzer comes with the Rust toolchain; rustup adds it.
      install: { description: "rust-analyzer (rustup component add rust-analyzer)", steps: [[existsSync(path.join(cargoBin, "rustup")) ? path.join(cargoBin, "rustup") : "rustup", "component", "add", "rust-analyzer"]], needs: "rustup" },
      // rust-analyzer's quick diagnostics come first; cargo check's (types, borrows) follow once it finishes.
      // The first check of a project compiles its dependencies, so allow time; later ones are quick.
      diagnosticsMs: 45_000,
      // Its quick diagnostics can arrive just before it reports starting cargo check.
      settleMs: 1500,
      reportsStatus: true,
      pushesToo: true,
    },
  ];
}

export interface ConfiguredServer {
  command: string[];
  extensions: string[];
  rootMarkers?: string[];
  languageId?: string;
  initializationOptions?: unknown;
}

/** Built-in servers plus the ones in config (a configured one with a built-in's name replaces it). */
export function allServers(configured: Record<string, ConfiguredServer & { disabled?: boolean }> = {}): ServerSpec[] {
  const out = builtinServers().filter((s) => !configured[s.id]);
  for (const [id, c] of Object.entries(configured)) {
    if (c.disabled || !c.command?.length) continue;
    out.push({
      id,
      label: id,
      extensions: (c.extensions ?? []).map((e) => (e.startsWith(".") ? e : `.${e}`).toLowerCase()),
      rootMarkers: c.rootMarkers ?? [],
      commands: [c.command],
      languageId: () => c.languageId ?? id,
      initializationOptions: c.initializationOptions,
    });
  }
  return out;
}

export function serverFor(file: string, servers: ServerSpec[]): ServerSpec | undefined {
  const e = ext(file);
  return servers.find((s) => s.extensions.includes(e));
}

/** Whether a program can be run: an absolute path that exists, or a name on PATH. */
export function onPath(program: string): string | undefined {
  if (path.isAbsolute(program)) return existsSync(program) ? program : undefined;
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    const p = path.join(dir, program);
    if (dir && existsSync(p)) return p;
  }
  return undefined;
}

export function findCommand(spec: ServerSpec): string[] | undefined {
  for (const c of spec.commands) {
    const program = onPath(c[0]!);
    if (program) return [program, ...c.slice(1)];
  }
  return undefined;
}

/** The project root for a file: the nearest folder with one of the markers, inside the workspace; else the workspace. */
export function rootFor(file: string, workspace: string, markers: string[]): string {
  let dir = path.dirname(file);
  const top = path.resolve(workspace);
  while (dir.startsWith(top)) {
    if (markers.some((m) => existsSync(path.join(dir, m)))) return dir;
    if (dir === top) break;
    dir = path.dirname(dir);
  }
  return top;
}
