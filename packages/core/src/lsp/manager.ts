// Language servers for a workspace: started on first use, one per (server,
// project root), shared by every conversation in that project and stopped
// after half an hour unused. A missing server is offered for install once per
// conversation; if the person says no, code tools simply aren't available for
// that language and Athena carries on with search and reading.

import { execFile } from "node:child_process";
import { mkdirSync } from "node:fs";
import { promisify } from "node:util";
import type { PermissionRequest } from "../tools/types.ts";
import { LspClient } from "./client.ts";
import { allServers, findCommand, lspDir, onPath, rootFor, serverFor, type ConfiguredServer, type ServerSpec } from "./servers.ts";

const run = promisify(execFile);
const IDLE_MS = 30 * 60_000;

const clients = new Map<string, Promise<LspClient>>();
let sweeper: NodeJS.Timeout | undefined;

function sweep() {
  for (const [key, p] of clients) {
    void p.then(
      (c) => {
        if (!c.alive || Date.now() - c.lastUsed > IDLE_MS) {
          clients.delete(key);
          void c.shutdown();
        }
      },
      () => clients.delete(key),
    );
  }
}

/** Stop every language server (server shutdown, tests). */
export async function shutdownLanguageServers() {
  const all = [...clients.values()];
  clients.clear();
  await Promise.all(all.map((p) => p.then((c) => c.shutdown()).catch(() => undefined)));
}

export type ServerResult = { client: LspClient; spec: ServerSpec } | { missing: ServerSpec; note: string } | { none: true };

export class LanguageServers {
  private declined = new Set<string>();
  private installing = new Map<string, Promise<boolean>>();
  readonly specs: ServerSpec[];

  constructor(
    readonly workspace: string,
    configured?: Record<string, ConfiguredServer & { disabled?: boolean }>,
  ) {
    this.specs = allServers(configured);
    sweeper ??= setInterval(sweep, 60_000);
    sweeper.unref();
  }

  /**
   * The server for a file, started if needed. `ask` (when given) offers to
   * install a missing one; without it, a missing server is just reported.
   */
  async forFile(file: string, ask?: (req: PermissionRequest) => Promise<boolean>): Promise<ServerResult> {
    const spec = serverFor(file, this.specs);
    if (!spec) return { none: true };
    let command = findCommand(spec);
    if (!command) {
      if (!spec.install || this.declined.has(spec.id) || !ask || process.env.ATHENA_LSP_NO_INSTALL) return { missing: spec, note: this.missingNote(spec) };
      const ok = await this.install(spec, ask);
      if (!ok) return { missing: spec, note: this.missingNote(spec) };
      command = findCommand(spec);
      if (!command) return { missing: spec, note: `${spec.label} language server still can't be found after installing.` };
    }
    const root = rootFor(file, this.workspace, spec.rootMarkers);
    const key = `${spec.id}\0${root}`;
    let p = clients.get(key);
    if (p) {
      const c = await p.catch(() => undefined);
      if (!c?.alive) {
        clients.delete(key);
        p = undefined;
      }
    }
    if (!p) {
      p = (async () => {
        const c = new LspClient(spec.id, command!, root, spec.languageId);
        await c.initialize(spec.initializationOptions);
        return c;
      })();
      clients.set(key, p);
    }
    try {
      return { client: await p, spec };
    } catch (e) {
      clients.delete(key);
      return { missing: spec, note: `The ${spec.label} language server didn't start: ${(e as Error).message}` };
    }
  }

  /** Servers already running for this workspace (for searching symbols across a project). */
  async running(): Promise<LspClient[]> {
    const out: LspClient[] = [];
    for (const p of clients.values()) {
      const c = await p.catch(() => undefined);
      if (c?.alive && (c.root === this.workspace || c.root.startsWith(`${this.workspace}/`))) out.push(c);
    }
    return out;
  }

  private missingNote(spec: ServerSpec): string {
    if (this.declined.has(spec.id)) return `There's no ${spec.label} language server (the person chose not to install it), so code navigation isn't available for these files. Use grep and read.`;
    if (spec.install?.needs && !onPath(spec.install.needs) && spec.install.needs === "rustup")
      return `There's no ${spec.label} language server, and Rust isn't installed (rustup isn't found). Code navigation isn't available for these files; use grep and read.`;
    return `There's no ${spec.label} language server installed, so code navigation isn't available for these files. Use grep and read.`;
  }

  private install(spec: ServerSpec, ask: (req: PermissionRequest) => Promise<boolean>): Promise<boolean> {
    let p = this.installing.get(spec.id);
    if (p) return p;
    p = (async () => {
      const inst = spec.install!;
      if (inst.needs && !onPath(inst.needs)) {
        this.declined.add(spec.id);
        return false;
      }
      const yes = await ask({
        tool: "code",
        summary: `Install the ${spec.label} language server: ${inst.description}`,
        reason: `It lets Athena jump to definitions, find references and see ${spec.label} errors right after editing. Once installed it's used for every project.`,
      });
      if (!yes) {
        this.declined.add(spec.id);
        return false;
      }
      try {
        mkdirSync(lspDir(), { recursive: true });
        for (const step of inst.steps) await run(step[0]!, step.slice(1), { timeout: 600_000, maxBuffer: 16 * 1024 * 1024 });
        return true;
      } catch (e) {
        this.declined.add(spec.id);
        throw new Error(`Installing the ${spec.label} language server failed: ${(e as Error).message.split("\n")[0]}`);
      }
    })().finally(() => this.installing.delete(spec.id));
    this.installing.set(spec.id, p);
    return p;
  }
}
