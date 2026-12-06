// A small Language Server Protocol client: JSON-RPC over a server's stdin and
// stdout, with Content-Length framing. Just what Athena's code tools need:
// opening and changing documents, diagnostics, definition, references,
// hover, symbols and rename.

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";

export interface Position {
  line: number;
  character: number;
}
export interface Range {
  start: Position;
  end: Position;
}
export interface Location {
  uri: string;
  range: Range;
}
export interface Diagnostic {
  range: Range;
  severity?: 1 | 2 | 3 | 4;
  message: string;
  source?: string;
  code?: string | number;
}

export const toUri = (file: string) => pathToFileURL(file).href;
export const fromUri = (uri: string) => (uri.startsWith("file:") ? fileURLToPath(uri) : uri);

type Pending = { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout };

export class LspClient {
  private proc: ChildProcessWithoutNullStreams;
  private buffer = Buffer.alloc(0);
  private nextId = 1;
  private pending = new Map<number, Pending>();
  private open = new Map<string, { version: number; text: string }>();
  private diagnostics = new Map<string, { at: number; items: Diagnostic[] }>();
  private waiters = new Set<() => void>();
  /** Work the server has said it's doing and hasn't finished (progress tokens). */
  private busy = new Set<string>();
  /** rust-analyzer says when it has loaded and indexed the project ("quiescent"); undefined for servers that don't. */
  private quiescent?: boolean;
  private dead?: string;
  capabilities: Record<string, unknown> = {};
  lastUsed = Date.now();

  constructor(
    readonly name: string,
    command: string[],
    readonly root: string,
    private languageId: (file: string) => string,
    env: NodeJS.ProcessEnv = process.env,
  ) {
    this.proc = spawn(command[0]!, command.slice(1), { cwd: root, env, stdio: ["pipe", "pipe", "pipe"] });
    this.proc.stdout.on("data", (chunk: Buffer) => this.onData(chunk));
    this.proc.stderr.on("data", () => {}); // servers log here; not ours to show
    this.proc.on("error", (e) => this.fail(e.message));
    this.proc.on("exit", (code) => this.fail(`${name} exited (${code ?? "signal"})`));
    this.proc.stdin.on("error", () => {});
  }

  get alive() {
    return !this.dead;
  }

  private fail(why: string) {
    if (this.dead) return;
    this.dead = why;
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new Error(why));
    }
    this.pending.clear();
    for (const w of this.waiters) w();
  }

  private send(msg: Record<string, unknown>) {
    if (this.dead) throw new Error(this.dead);
    const body = Buffer.from(JSON.stringify({ jsonrpc: "2.0", ...msg }), "utf8");
    this.proc.stdin.write(Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, "ascii"), body]));
  }

  private onData(chunk: Buffer) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (true) {
      const headerEnd = this.buffer.indexOf("\r\n\r\n");
      if (headerEnd < 0) return;
      const header = this.buffer.subarray(0, headerEnd).toString("ascii");
      const length = Number(header.match(/content-length:\s*(\d+)/i)?.[1]);
      if (!Number.isFinite(length)) {
        this.buffer = this.buffer.subarray(headerEnd + 4);
        continue;
      }
      if (this.buffer.length < headerEnd + 4 + length) return;
      const body = this.buffer.subarray(headerEnd + 4, headerEnd + 4 + length).toString("utf8");
      this.buffer = this.buffer.subarray(headerEnd + 4 + length);
      let msg: Record<string, any>;
      try {
        msg = JSON.parse(body);
      } catch {
        continue;
      }
      this.onMessage(msg);
    }
  }

  private onMessage(msg: Record<string, any>) {
    // A reply to one of ours.
    if (msg.id !== undefined && msg.method === undefined) {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.error) p.reject(new Error(msg.error.message ?? "request failed"));
      else p.resolve(msg.result);
      return;
    }
    // A request from the server: answer what it asks for configuration and progress; anything else gets null.
    if (msg.id !== undefined) {
      let result: unknown = null;
      if (msg.method === "workspace/configuration") result = (msg.params?.items ?? []).map(() => null);
      if (msg.method === "workspace/workspaceFolders") result = [{ uri: toUri(this.root), name: path.basename(this.root) }];
      this.send({ id: msg.id, result });
      return;
    }
    if (msg.method === "experimental/serverStatus") {
      this.quiescent = !!msg.params?.quiescent;
      for (const w of this.waiters) w();
      return;
    }
    if (msg.method === "$/progress") {
      const token = String(msg.params?.token);
      const kind = msg.params?.value?.kind;
      if (kind === "begin") this.busy.add(token);
      if (kind === "end") this.busy.delete(token);
      for (const w of this.waiters) w();
      return;
    }
    if (msg.method === "textDocument/publishDiagnostics") {
      const file = fromUri(msg.params.uri);
      this.diagnostics.set(file, { at: Date.now(), items: msg.params.diagnostics ?? [] });
      for (const w of this.waiters) w();
    }
  }

  request<T>(method: string, params: unknown, timeoutMs = 30_000): Promise<T> {
    this.lastUsed = Date.now();
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${this.name} didn't answer ${method} in time`));
      }, timeoutMs);
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
      try {
        this.send({ id, method, params });
      } catch (e) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(e as Error);
      }
    });
  }

  notify(method: string, params: unknown) {
    this.send({ method, params });
  }

  async initialize(initializationOptions?: unknown): Promise<void> {
    const result = await this.request<{ capabilities: Record<string, unknown> }>(
      "initialize",
      {
        processId: process.pid,
        rootUri: toUri(this.root),
        rootPath: this.root,
        workspaceFolders: [{ uri: toUri(this.root), name: path.basename(this.root) }],
        initializationOptions,
        capabilities: {
          general: { positionEncodings: ["utf-16"] },
          workspace: { configuration: true, workspaceFolders: true, symbol: {}, workspaceEdit: { documentChanges: true } },
          textDocument: {
            synchronization: { didSave: true, dynamicRegistration: false },
            publishDiagnostics: { relatedInformation: false, versionSupport: true },
            diagnostic: { dynamicRegistration: false, relatedDocumentSupport: false },
            definition: { linkSupport: true },
            references: {},
            hover: { contentFormat: ["markdown", "plaintext"] },
            documentSymbol: { hierarchicalDocumentSymbolSupport: true },
            rename: { prepareSupport: false },
          },
          // Progress lets Athena tell when a server is still checking (rust-analyzer's cargo check).
          window: { workDoneProgress: true },
          // rust-analyzer: report when the project is loaded, so queries don't come back empty while it indexes.
          experimental: { serverStatusNotification: true },
        },
      },
      120_000,
    );
    this.capabilities = result?.capabilities ?? {};
    this.notify("initialized", {});
  }

  /** Make sure the server has the file's current text (from disk unless given). Returns whether it changed. */
  sync(file: string, text?: string): boolean {
    const content = text ?? readFileSync(file, "utf8");
    const uri = toUri(file);
    const open = this.open.get(file);
    if (!open) {
      this.open.set(file, { version: 1, text: content });
      this.notify("textDocument/didOpen", { textDocument: { uri, languageId: this.languageId(file), version: 1, text: content } });
      return true;
    }
    if (open.text === content) return false;
    open.version++;
    open.text = content;
    this.notify("textDocument/didChange", { textDocument: { uri, version: open.version }, contentChanges: [{ text: content }] });
    return true;
  }

  saved(file: string) {
    this.notify("textDocument/didSave", { textDocument: { uri: toUri(file) }, text: this.open.get(file)?.text });
  }

  isOpen(file: string) {
    return this.open.has(file);
  }

  /**
   * Diagnostics for a file after a change: waits for the server to publish
   * them, then a moment longer in case it sends a second, fuller set (syntax
   * first, types after). Gives up after `timeoutMs` with what it has.
   */
  async diagnosticsAfter(file: string, since: number, timeoutMs = 6000, settleMs = 400): Promise<Diagnostic[] | undefined> {
    const deadline = Date.now() + timeoutMs;
    let settleUntil = 0;
    while (!this.dead) {
      const d = this.diagnostics.get(file);
      const now = Date.now();
      // While the server reports work in progress (a cargo check, an index), later diagnostics are still coming.
      if (d && d.at >= since && !this.busy.size) {
        if (!settleUntil) settleUntil = now + settleMs;
        if (now >= settleUntil) return d.items;
      } else if (this.busy.size) settleUntil = 0;
      if (now >= deadline) return d && d.at >= since ? d.items : undefined;
      await new Promise<void>((resolve) => {
        const done = () => {
          this.waiters.delete(done);
          clearTimeout(t);
          resolve();
        };
        const t = setTimeout(done, Math.min(100, Math.max(5, deadline - now)));
        this.waiters.add(done);
      });
    }
    return undefined;
  }

  /**
   * Wait until the server has loaded the project, for servers that say so
   * (rust-analyzer). Others are taken as ready. Gives up after `timeoutMs`.
   */
  async ready(timeoutMs = 120_000, expectStatus = false): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    // A server that will report its status may not have sent the first report yet.
    while (!this.dead && Date.now() < deadline && (this.quiescent === false || (expectStatus && this.quiescent === undefined))) {
      await new Promise<void>((resolve) => {
        const done = () => {
          this.waiters.delete(done);
          clearTimeout(t);
          resolve();
        };
        const t = setTimeout(done, 200);
        this.waiters.add(done);
      });
    }
  }

  /** Whether the server answers diagnostic requests (LSP 3.17 "pull"), rather than only pushing them. */
  get pullsDiagnostics(): boolean {
    return !!this.capabilities.diagnosticProvider;
  }

  /** Ask the server for a file's diagnostics now (pull model). */
  async pullDiagnostics(file: string, timeoutMs = 15_000): Promise<Diagnostic[] | undefined> {
    const r = await this.request<{ kind: string; items?: Diagnostic[] }>("textDocument/diagnostic", { textDocument: { uri: toUri(file) } }, timeoutMs).catch(() => undefined);
    return r?.kind === "full" ? (r.items ?? []) : r ? (this.latestDiagnostics(file) ?? []) : undefined;
  }

  latestDiagnostics(file: string): Diagnostic[] | undefined {
    return this.diagnostics.get(file)?.items;
  }

  async shutdown() {
    if (this.dead) return;
    try {
      await this.request("shutdown", null, 3000);
      this.notify("exit", null);
    } catch {
      /* it's going anyway */
    }
    setTimeout(() => this.proc.kill(), 1000).unref();
  }
}
