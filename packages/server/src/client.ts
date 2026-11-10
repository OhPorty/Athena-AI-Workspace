// A small Node client for the Athena server (the terminal app uses it).
// The web app talks to the same endpoints with the browser's fetch/WebSocket.

import { promises as fs } from "node:fs";
import WebSocket from "ws";
import type { ClientMessage, CreateSessionBody, ServerMessage, SessionDetail, SessionSummary, SettingsUpdate } from "./protocol.ts";
import { DEFAULT_PORT, TOKEN_PATH } from "./server.ts";
import type { PermissionMode } from "@athena/core";

export class AthenaClient {
  constructor(
    readonly url: string,
    private token: string,
  ) {}

  /** Connect to the local server using the saved token. */
  static async local(port = DEFAULT_PORT): Promise<AthenaClient> {
    const token = (await fs.readFile(TOKEN_PATH, "utf8")).trim();
    return new AthenaClient(`http://127.0.0.1:${port}`, token);
  }

  private async call<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await fetch(`${this.url}${path}`, {
      method,
      headers: { authorization: `Bearer ${this.token}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = (await res.json()) as T & { error?: string };
    if (!res.ok) throw new Error(data.error ?? `${res.status} ${res.statusText}`);
    return data;
  }

  async health(): Promise<boolean> {
    try {
      const res = await fetch(`${this.url}/api/health`, { signal: AbortSignal.timeout(1500) });
      return res.ok;
    } catch {
      return false;
    }
  }

  listSessions(workspace?: string) {
    return this.call<{ sessions: SessionSummary[] }>("GET", `/api/sessions${workspace ? `?workspace=${encodeURIComponent(workspace)}` : ""}`);
  }
  openSession(body: CreateSessionBody) {
    return this.call<SessionDetail>("POST", "/api/sessions", body);
  }
  getSession(id: string) {
    return this.call<SessionDetail>("GET", `/api/sessions/${id}`);
  }
  setMode(id: string, mode: PermissionMode) {
    return this.call<SessionSummary>("PATCH", `/api/sessions/${id}`, { mode });
  }
  setSettings(id: string, update: SettingsUpdate) {
    return this.call<SessionDetail & { applied: boolean }>("PATCH", `/api/sessions/${id}`, update);
  }
  settings() {
    return this.call<any>("GET", "/api/settings");
  }
  setServerSettings(patch: Record<string, unknown>) {
    return this.call<{ note?: string }>("PATCH", "/api/settings/server", patch);
  }
  setPersonalSettings(patch: Record<string, unknown>) {
    return this.call<{ personal: Record<string, unknown> }>("PATCH", "/api/settings/personal", patch);
  }
  get baseUrl() {
    return this.url;
  }
  models() {
    return this.call<{ defaultModel?: string; models: string[] }>("GET", "/api/models");
  }
  undo(id: string) {
    return this.call<{ undone: boolean; turn?: number; restored?: string[]; removed?: string[] }>("POST", `/api/sessions/${id}/undo`);
  }

  /** Open the session's live stream. */
  connect(id: string, onMessage: (msg: ServerMessage) => void): Promise<SessionStream> {
    const ws = new WebSocket(`${this.url.replace(/^http/, "ws")}/api/sessions/${id}/stream?token=${this.token}`);
    return new Promise((resolve, reject) => {
      ws.once("open", () => resolve(new SessionStream(ws)));
      ws.once("error", reject);
      ws.on("message", (raw) => onMessage(JSON.parse(String(raw)) as ServerMessage));
    });
  }
}

export class SessionStream {
  constructor(private ws: WebSocket) {}
  send(msg: ClientMessage) {
    this.ws.send(JSON.stringify(msg));
  }
  onClose(fn: () => void) {
    this.ws.on("close", fn);
  }
  close() {
    this.ws.close();
  }
}
