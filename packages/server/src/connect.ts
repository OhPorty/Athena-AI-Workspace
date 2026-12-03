// athena-connect: computers that give Athena access to one of their folders.
//
// Pairing (once per computer): POST /api/connect/pair with the account's
// username, password and authenticator code returns a key for that computer.
// Connecting: a WebSocket to /api/connect with "Authorization: Bearer <key>".
//
// Messages, as JSON:
//   connector -> server  { type: "hello", info: MachineInfo }
//   server -> connector  { type: "ready", session: { id, url } }   (or { type: "refused", message })
//   server -> connector  { type: "request", id, op, args }         (read, write, stat, glob, grep, exec, exec_start, exec_output, exec_kill)
//   connector -> server  { type: "response", id, ok, result?, error? }
//   server -> connector  { type: "session", msg }                  (the conversation's updates, for the terminal)
//   connector -> server  { type: "client", msg }                   (typed messages, answers, stop: like any client)
// The connector enforces the folder: it resolves every path and runs commands
// in its sandbox. The server only passes requests along.

import type http from "node:http";
import { RemoteError, type MachineInfo, type RemoteHost } from "@athena/core";
import type { WebSocket } from "ws";
import type { ClientMessage, ServerMessage } from "./protocol.ts";

type Pending = { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout };

/** The server's end of one connector's connection. */
export class ConnectorLink implements RemoteHost {
  private pending = new Map<number, Pending>();
  private nextId = 1;
  private open = true;
  info: MachineInfo;
  onClient?: (msg: ClientMessage) => void;
  private closeHandlers: (() => void)[] = [];

  constructor(
    private ws: WebSocket,
    info: MachineInfo,
    readonly deviceName: string,
  ) {
    this.info = info;
    ws.on("message", (raw) => this.onMessage(String(raw)));
    ws.on("close", () => this.closed());
    ws.on("error", () => this.closed());
    // Keep the connection alive through proxies, and notice a computer that vanished.
    const ping = setInterval(() => (this.open ? ws.ping() : clearInterval(ping)), 30_000);
    ping.unref();
  }

  get connected() {
    return this.open;
  }

  onClose(fn: () => void) {
    this.closeHandlers.push(fn);
  }

  send(msg: Record<string, unknown>) {
    if (this.open) this.ws.send(JSON.stringify(msg));
  }

  request<T>(op: string, args: Record<string, unknown>, timeoutMs = 60_000): Promise<T> {
    if (!this.open) return Promise.reject(new RemoteError(`The connection to ${this.info.machine} is closed.`));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new RemoteError(`${this.info.machine} didn't answer in time.`));
      }, timeoutMs);
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
      this.send({ type: "request", id, op, args });
    });
  }

  private onMessage(raw: string) {
    let msg: { type?: string; id?: number; ok?: boolean; result?: unknown; error?: string; msg?: ClientMessage };
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    if (msg.type === "response" && typeof msg.id === "number") {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.ok) p.resolve(msg.result);
      else p.reject(new RemoteError(msg.error || "The request failed."));
    } else if (msg.type === "client" && msg.msg) this.onClient?.(msg.msg);
  }

  private closed() {
    if (!this.open) return;
    this.open = false;
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new RemoteError(`The connection to ${this.info.machine} closed.`));
    }
    this.pending.clear();
    for (const fn of this.closeHandlers) fn();
  }

  /** End the connection from this side, telling the terminal why. */
  end(message: string) {
    if (!this.open) return;
    this.send({ type: "refused", message });
    this.ws.close(4001, "ended");
  }

  /** As a listener of the conversation: its updates go to the terminal. */
  readonly listener = { send: (m: ServerMessage) => this.send({ type: "session", msg: m }) };
}

/** A remote folder whose computer isn't connected (a conversation reopened later): every request says so. */
export function disconnectedHost(workspace: string): RemoteHost {
  const [, machine = "the other computer", ...rest] = workspace.split(":");
  return {
    connected: false,
    info: { machine, os: "unknown", shell: "unknown", folder: rest.join(":"), commands: false, commandsOff: "the computer isn't connected", version: "" },
    request: () => Promise.reject(new RemoteError(`${machine} isn't connected. Run athena-connect in that folder to give Athena access again.`)),
  };
}

/** Toolchains a connector found installed, and where: short ids, a folder each (shown to the model, so kept short). */
function installedFrom(v: unknown, names = /^[a-z]{1,20}$/): Record<string, string> | undefined {
  if (!v || typeof v !== "object" || Array.isArray(v)) return undefined;
  const out: Record<string, string> = {};
  for (const [id, dir] of Object.entries(v).slice(0, 20)) {
    if (names.test(id) && typeof dir === "string" && dir.trim()) out[id] = dir.trim().replace(/[\r\n\]\[]/g, " ").slice(0, 300);
  }
  return Object.keys(out).length ? out : undefined;
}

/** Plain checks on what a connector says about itself. */
export function readHello(raw: unknown): MachineInfo | undefined {
  const h = raw as { type?: string; info?: Partial<MachineInfo> };
  const i = h?.info;
  if (h?.type !== "hello" || !i || typeof i.folder !== "string" || !i.folder) return undefined;
  const text = (v: unknown, d: string, n = 120) => (typeof v === "string" && v.trim() ? v.trim().slice(0, n) : d);
  return {
    machine: text(i.machine, "computer", 60).replace(/:/g, "-"),
    os: text(i.os, "unknown", 20),
    shell: text(i.shell, "sh", 30),
    folder: text(i.folder, "", 1000),
    commands: i.commands === true,
    commandsOff: i.commands === true ? undefined : text(i.commandsOff, "commands can't be confined to the folder there", 300),
    installable: Array.isArray(i.installable) ? i.installable.filter((t): t is string => typeof t === "string" && /^[a-z]{1,20}$/.test(t)).slice(0, 20) : undefined,
    installed: installedFrom(i.installed),
    nullDevice: typeof i.nullDevice === "boolean" ? i.nullDevice : undefined,
    pathNames: typeof i.pathNames === "boolean" ? i.pathNames : undefined,
    ownProc: typeof i.ownProc === "boolean" ? i.ownProc : undefined,
    unreachable: installedFrom(i.unreachable, /^[a-z0-9][a-z0-9.+-]{0,29}$/),
    canAllow: i.canAllow === true,
    cache: typeof i.cache === "string" && i.cache.trim() ? i.cache.trim().replace(/[\r\n\][]/g, " ").slice(0, 500) : undefined,
    version: text(i.version, "", 20),
  };
}

export const bearer = (req: http.IncomingMessage) => req.headers.authorization?.replace(/^Bearer\s+/i, "") || undefined;
