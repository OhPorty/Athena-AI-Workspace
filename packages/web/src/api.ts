// Talking to the Athena server from the browser. Logins use an HttpOnly
// cookie; every change carries x-athena-csrf, which other sites can't send.

import type { ClientMessage, CreateSessionBody, ServerMessage, SessionDetail, SessionMonitor, SessionSummary, SettingsUpdate, TaskInput, TaskView } from "@athena/server";
import type { Fact, Note, NoteSummary, PermissionMode, ResearchRun } from "@athena/core";

export interface ResearchThread {
  id: string;
  question: string;
  runs: number;
  status: ResearchRun["status"];
  detail: string;
  stage: string;
  createdAt: number;
  updatedAt: number;
}

type NoteView = Note & { access: NoteSummary["access"]; owner?: string; updatedByName?: string };

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly body: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method,
    credentials: "same-origin",
    headers: { "content-type": "application/json", ...(method !== "GET" ? { "x-athena-csrf": "1" } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) throw new ApiError(data.error ?? `${res.status} ${res.statusText}`, res.status, data as Record<string, unknown>);
  return data;
}

export interface Me {
  account: { username: string; role: string };
  via: "cookie" | "token";
  /** The address Athena is reached at from other devices (remote access), when set. */
  publicOrigin?: string;
}

export interface Folder {
  path: string;
  parent: string | null;
  home: string;
  dirs: { name: string; path: string }[];
}

export const api = {
  me: () => call<Me>("GET", "/api/me"),
  login: (username: string, password: string, code: string) => call<Me>("POST", "/api/login", { username, password, code }),
  logout: () => call<{ ok: boolean }>("POST", "/api/logout"),
  sessions: () => call<{ sessions: SessionSummary[] }>("GET", "/api/sessions"),
  session: (id: string) => call<SessionDetail>("GET", `/api/sessions/${id}`),
  monitor: (id: string) => call<SessionMonitor>("GET", `/api/sessions/${id}/monitor`),
  open: (body: CreateSessionBody) => call<SessionDetail>("POST", "/api/sessions", body),
  setMode: (id: string, mode: PermissionMode) => call<SessionSummary>("PATCH", `/api/sessions/${id}`, { mode }),
  setSettings: (id: string, update: SettingsUpdate) => call<SessionDetail & { applied: boolean }>("PATCH", `/api/sessions/${id}`, update),
  deleteSession: (id: string) => call<{ deleted: boolean }>("DELETE", `/api/sessions/${id}`),
  undo: (id: string) => call<{ undone: boolean; turn?: number; restored?: string[]; removed?: string[] }>("POST", `/api/sessions/${id}/undo`),
  models: () => call<{ defaultModel?: string; subagentModel?: string; models: string[]; embedModels?: string[]; thinkingLevels?: Record<string, string[]> }>("GET", "/api/models"),
  memories: () => call<{ memories: Fact[] }>("GET", "/api/memories"),
  addMemory: (m: { scope: "user" | "project"; text: string; workspace?: string }) => call<Fact>("POST", "/api/memories", m),
  updateMemory: (id: string, text: string) => call<Fact>("PATCH", `/api/memories/${id}`, { text }),
  deleteMemory: (id: string) => call<{ deleted: boolean }>("DELETE", `/api/memories/${id}`),
  notes: () => call<{ notes: (NoteSummary & { owner?: string })[] }>("GET", "/api/notes"),
  note: (id: string) => call<NoteView>("GET", `/api/notes/${id}`),
  createNote: (n: { title: string; html: string }) => call<Note>("POST", "/api/notes", n),
  saveNote: (id: string, n: { title?: string; html?: string; baseVersion: number; force?: boolean }) => call<NoteView>("PATCH", `/api/notes/${id}`, n),
  deleteNote: (id: string) => call<{ deleted: boolean }>("DELETE", `/api/notes/${id}`),
  noteShares: (id: string) => call<{ shares: { accountId: string; canEdit: boolean; username?: string }[] }>("GET", `/api/notes/${id}/shares`),
  setNoteShares: (id: string, shares: { accountId: string; canEdit: boolean }[]) => call<unknown>("PUT", `/api/notes/${id}/shares`, { shares }),
  accounts: () => call<{ accounts: { id: string; username: string }[] }>("GET", "/api/accounts"),
  researchThreads: () => call<{ threads: ResearchThread[] }>("GET", "/api/research"),
  startResearch: (r: { question: string; depth: string; model?: string; parentId?: string }) => call<ResearchRun>("POST", "/api/research", r),
  researchThread: (id: string) => call<{ runs: ResearchRun[] }>("GET", `/api/research/${id}/thread`),
  cancelResearch: (id: string) => call<{ cancelled: boolean }>("POST", `/api/research/${id}/cancel`),
  deleteResearch: (id: string) => call<{ deleted: boolean }>("DELETE", `/api/research/${id}`),
  settings: () => call<any>("GET", "/api/settings"),
  setPersonal: (p: Record<string, unknown>) => call<any>("PATCH", "/api/settings/personal", p),
  setServer: (patch: Record<string, unknown>) => call<any>("PATCH", "/api/settings/server", patch),
  confirmPassword: (password: string) => call<{ elevated: boolean }>("POST", "/api/settings/confirm", { password }),
  changePassword: (current: string, next: string) => call<{ ok: boolean }>("POST", "/api/settings/password", { current, next }),
  start2fa: (password: string) => call<{ secret: string; uri: string; qr: string }>("POST", "/api/settings/2fa/start", { password }),
  confirm2fa: (code: string) => call<{ ok: boolean }>("POST", "/api/settings/2fa/confirm", { code }),
  devices: () => call<{ devices: PairedComputer[] }>("GET", "/api/settings/devices"),
  removeDevice: (id: string) => call<{ removed: boolean }>("DELETE", `/api/settings/devices/${id}`),
  signOutOthers: () => call<{ ok: boolean }>("POST", "/api/settings/signout-others"),
  restartServer: () => call<{ restarting: boolean }>("POST", "/api/settings/restart"),
  testMcp: (name: string) => call<{ name: string; ok: boolean; tools: number; error?: string }>("POST", "/api/settings/mcp-test", { name }),
  readExtension: (kind: "skills" | "commands", name: string) => call<{ name: string; text: string; builtin: boolean }>("GET", `/api/settings/${kind}/${name}`),
  saveExtension: (kind: "skills" | "commands", name: string, text: string) => call<{ ok: boolean }>("PUT", `/api/settings/${kind}/${name}`, { text }),
  deleteExtension: (kind: "skills" | "commands", name: string) => call<{ ok: boolean }>("DELETE", `/api/settings/${kind}/${name}`),
  findSkills: (source: string) =>
    call<{ repo: string; ref: string; skills: { name: string; path: string; description: string; files: number; bytes: number; installed?: "same" | "other" }[] }>("POST", "/api/settings/skills-find", { source }),
  importSkills: (source: string, names?: string[], replace?: boolean) =>
    call<{ repo: string; imported: { name: string; files: number; updated: boolean }[]; skipped: { name: string; reason: string }[] }>("POST", "/api/settings/skills-import", { source, names, replace }),
  addAccount: (username: string, password: string) => call<{ account: { id: string; username: string }; secret: string; uri: string; qr: string }>("POST", "/api/settings/accounts", { username, password }),
  deleteAccount: (id: string) => call<{ deleted: boolean }>("DELETE", `/api/settings/accounts/${id}`),
  tasks: () => call<{ tasks: TaskView[] }>("GET", "/api/tasks"),
  createTask: (t: TaskInput) => call<TaskView>("POST", "/api/tasks", t),
  updateTask: (id: string, t: TaskInput) => call<TaskView>("PATCH", `/api/tasks/${id}`, t),
  deleteTask: (id: string) => call<{ deleted: boolean }>("DELETE", `/api/tasks/${id}`),
  runTask: (id: string) => call<TaskView>("POST", `/api/tasks/${id}/run`),
  folders: (path?: string) => call<Folder>("GET", `/api/fs${path ? `?path=${encodeURIComponent(path)}` : ""}`),
};

/** The session's live stream, reconnecting if the connection drops. */
export function connect(id: string, onMessage: (m: ServerMessage) => void, onState: (open: boolean) => void): { send: (m: ClientMessage) => void; close: () => void } {
  let ws: WebSocket | undefined;
  let closed = false;
  let retry = 500;
  const queue: ClientMessage[] = [];
  const open = () => {
    const proto = location.protocol === "https:" ? "wss" : "ws";
    ws = new WebSocket(`${proto}://${location.host}/api/sessions/${id}/stream`);
    ws.onopen = () => {
      retry = 500;
      onState(true);
      for (const m of queue.splice(0)) ws!.send(JSON.stringify(m));
    };
    ws.onmessage = (e) => onMessage(JSON.parse(String(e.data)) as ServerMessage);
    ws.onclose = () => {
      onState(false);
      if (!closed) setTimeout(open, (retry = Math.min(retry * 2, 8000)));
    };
  };
  open();
  return {
    send: (m) => (ws?.readyState === WebSocket.OPEN ? ws.send(JSON.stringify(m)) : queue.push(m)),
    close: () => {
      closed = true;
      ws?.close();
    },
  };
}

/** A computer paired with athena-connect, and the folders it's connected with right now. */
export interface PairedComputer {
  id: string;
  name: string;
  createdAt: number;
  lastSeen?: number;
  connected: { folder: string; session: string }[];
}
