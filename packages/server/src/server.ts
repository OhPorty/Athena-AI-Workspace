// The Athena server: one engine that the terminal app and the web app both
// talk to. Listens on loopback by default; a reverse proxy with HTTPS puts it
// on the internet.
//
// Two ways in:
//  - the server token (~/.athena/server-token, readable only by its owner):
//    local clients like the terminal app, acting as the owner
//  - a browser login (account + password + authenticator code): an HttpOnly,
//    SameSite=Strict cookie. Changes from a browser must also carry the
//    x-athena-csrf header, which other sites can't send, and live connections
//    must come from Athena's own address.

import { randomBytes, timingSafeEqual } from "node:crypto";
import { promises as fs } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { closeMcp, codeVersion, CONFIG_DIR, CONFIG_PATH, extendPath, shutdownLanguageServers, createProvider, openBlobs, openMemories, openNotes, SHOWN_TYPES, PERMISSION_MODES, storePath, openStore, type AthenaConfig, type PermissionMode, type ThinkingLevel } from "@athena/core";
import { WebSocketServer, type WebSocket } from "ws";
import { Accounts, LOGIN_DAYS, type Account } from "./accounts.ts";
import type { ClientMessage, CreateSessionBody, ServerMessage } from "./protocol.ts";
import { makeScheduleTool, Scheduler, TaskStore, type TaskInput } from "./tasks.ts";
import { NoteFiles, notesRoute } from "./notes.ts";
import { ResearchRunner, researchResult, researchRoute } from "./research.ts";
import { localAddress, SettingsService } from "./settings.ts";
import { bearer, ConnectorLink, readHello } from "./connect.ts";
import { Hardware } from "./hardware.ts";
import { HttpError, LiveSession, LOCAL_OWNER, SessionManager, type AgentFactory, type Viewer } from "./sessions.ts";

export const TOKEN_PATH = path.join(CONFIG_DIR, "server-token");
/** The same port the old Athena used, so bookmarks and proxies keep working. */
export const DEFAULT_PORT = 9500;
const COOKIE = "athena_login";
const DEFAULT_WEB_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../web/dist");

export interface ServerOptions {
  config: AthenaConfig;
  host?: string;
  port?: number;
  token?: string;
  factory?: AgentFactory;
  dbPath?: string;
  /** The config file the settings page edits. Default ~/.athena/config.json. */
  configPath?: string;
  /** Where the person's skills and commands live. Default ~/.athena. */
  userDir?: string;
  /** How often the scheduler looks for due tasks (tests use a short one). */
  schedulerIntervalMs?: number;
  /** Called on POST /api/shutdown; without it the route is unavailable. */
  onShutdown?: () => void;
  /** Folder with the built web app. Default: packages/web/dist. */
  webDir?: string;
}

/** The server's access token, created on first use. */
export async function loadOrCreateToken(file = TOKEN_PATH): Promise<string> {
  try {
    const t = (await fs.readFile(file, "utf8")).trim();
    if (t) return t;
  } catch {
    /* create it below */
  }
  const token = randomBytes(32).toString("hex");
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, token + "\n", { mode: 0o600 });
  return token;
}

function sameToken(a: string | undefined, b: string): boolean {
  if (!a) return false;
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

function cookies(req: http.IncomingMessage): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (req.headers.cookie ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml",
  ".png": "image/png", ".ico": "image/x-icon", ".woff2": "font/woff2", ".json": "application/json", ".webmanifest": "application/manifest+json",
};

export async function startServer(opts: ServerOptions): Promise<{ url: string; port: number; close: () => Promise<void>; manager: SessionManager; accounts: Accounts }> {
  // Per-user tool folders (~/.cargo/bin for Rust) even when started by systemd.
  extendPath();
  const token = opts.token ?? (await loadOrCreateToken());
  // eslint-disable-next-line prefer-const -- the manager's tools need the scheduler, which needs the manager
  let scheduler: Scheduler;
  const manager = new SessionManager({
    config: opts.config,
    factory: opts.factory,
    dbPath: opts.dbPath,
    extraTools: (who) => [makeScheduleTool(scheduler, who)],
    ownerAccountId: () => accounts.owner()?.id,
    personal: (accountId) => settings.personalFor(accountId),
    startResearch: (input, done) =>
      research.start({ question: input.question, depth: input.depth, workspace: input.workspace, sessionId: input.sessionId, model: input.model }, input.owner, (run) => done(researchResult(run, run.reportFile))).id,
  });
  const research = new ResearchRunner(storePath(opts.config, opts.dbPath), opts.config);
  const memories = openMemories(storePath(opts.config, opts.dbPath));
  const notes = openNotes(storePath(opts.config, opts.dbPath));
  const noteFiles = new NoteFiles(path.join(path.dirname(storePath(opts.config, opts.dbPath)), "note-files"));
  scheduler = new Scheduler(new TaskStore(storePath(opts.config, opts.dbPath)), manager, () => opts.config.defaultModel, opts.schedulerIntervalMs);
  scheduler.start();
  const accounts = new Accounts(storePath(opts.config, opts.dbPath));
  const settings = new SettingsService(
    accounts,
    opts.config,
    opts.configPath ?? CONFIG_PATH,
    opts.userDir,
    // Under systemd (which sets INVOCATION_ID), exiting with an error code makes the service start it again.
    process.env.INVOCATION_ID && opts.onShutdown ? () => process.exit(75) : undefined,
  );
  const blobs = openBlobs(storePath(opts.config, opts.dbPath));
  const hardware = new Hardware();
  const trustProxy = !!opts.config.server?.trustProxy;
  const webDir = opts.webDir ?? DEFAULT_WEB_DIR;
  const version = codeVersion();
  const startedAt = Date.now();

  const clientIp = (req: http.IncomingMessage) =>
    (trustProxy ? String(req.headers["x-forwarded-for"] ?? "").split(",")[0]!.trim() : "") || req.socket.remoteAddress || "?";
  const isHttps = (req: http.IncomingMessage) => trustProxy && req.headers["x-forwarded-proto"] === "https";

  /** Who is making this request, if anyone. */
  const identify = (req: http.IncomingMessage, url: URL): { viewer: Viewer; account?: Account; via: "token" | "cookie" } | undefined => {
    if (sameToken(req.headers.authorization?.replace(/^Bearer /, ""), token) || sameToken(url.searchParams.get("token") ?? undefined, token)) {
      return { viewer: LOCAL_OWNER, via: "token" };
    }
    const account = accounts.check(cookies(req)[COOKIE]);
    if (account) return { viewer: { accountId: account.id, owner: account.role === "owner" }, account, via: "cookie" };
    return undefined;
  };

  /** Browser connections must come from Athena's own address. */
  const sameOrigin = (req: http.IncomingMessage) => {
    const origin = req.headers.origin;
    if (!origin) return true;
    const allowed = opts.config.server?.publicOrigin;
    if (allowed && origin === allowed.replace(/\/$/, "")) return true;
    try {
      return new URL(origin).host === req.headers.host;
    } catch {
      return false;
    }
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const send = (status: number, body: unknown, headers: Record<string, string | string[]> = {}) => {
      res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", ...headers });
      res.end(JSON.stringify(body));
    };
    try {
      if (!url.pathname.startsWith("/api/")) return serveStatic(webDir, url.pathname, res);
      if (url.pathname === "/api/health") return send(200, { ok: true, name: "athena", version, startedAt, busy: manager.list().some((s) => s.busy) });

      // Pairing a computer with athena-connect: the account's username, password and code, once.
      if (url.pathname === "/api/connect/pair" && req.method === "POST") {
        const body = (await readJson(req)) as { username?: string; password?: string; code?: string; machine?: string };
        if (!accounts.owner()) return send(409, { error: "This Athena server has no accounts yet." });
        const r = await accounts.verify(String(body.username ?? ""), String(body.password ?? ""), String(body.code ?? ""), clientIp(req));
        if ("error" in r) return send(r.retryAfter ? 429 : 401, { error: r.error }, r.retryAfter ? { "retry-after": String(r.retryAfter) } : {});
        const device = accounts.addDevice(r.account.id, String(body.machine ?? "computer"));
        return send(200, { key: device.token, device: { id: device.id, name: String(body.machine ?? "computer") }, account: r.account.username });
      }

      // Logging in and out.
      if (url.pathname === "/api/login" && req.method === "POST") {
        if (!sameOrigin(req)) return send(403, { error: "Not allowed from another site." });
        const body = (await readJson(req)) as { username?: string; password?: string; code?: string };
        if (!accounts.owner()) return send(409, { error: "No account yet. Create one on the server computer with: athena account setup" });
        const r = await accounts.login(String(body.username ?? ""), String(body.password ?? ""), String(body.code ?? ""), clientIp(req), req.headers["user-agent"]);
        if ("error" in r) return send(r.retryAfter ? 429 : 401, { error: r.error }, r.retryAfter ? { "retry-after": String(r.retryAfter) } : {});
        const cookie = `${COOKIE}=${r.token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${LOGIN_DAYS * 86400}${isHttps(req) ? "; Secure" : ""}`;
        return send(200, { account: r.account }, { "set-cookie": cookie });
      }
      if (url.pathname === "/api/logout" && req.method === "POST") {
        const t = cookies(req)[COOKIE];
        if (t) accounts.logout(t);
        return send(200, { ok: true }, { "set-cookie": `${COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0` });
      }

      const who = identify(req, url);
      if (url.pathname === "/api/me") {
        if (!who) return send(401, { error: "Not logged in.", setupNeeded: !accounts.owner() });
        return send(200, { account: who.account ?? { username: os.userInfo().username, role: "owner" }, via: who.via, publicOrigin: opts.config.server?.publicOrigin });
      }
      if (!who) return send(401, { error: "Log in first (or use the token in ~/.athena/server-token)." });
      if (who.via === "cookie" && req.method !== "GET" && req.headers["x-athena-csrf"] !== "1") {
        return send(403, { error: "Missing the x-athena-csrf header." });
      }

      if (url.pathname === "/api/shutdown" && req.method === "POST" && opts.onShutdown && who.via === "token") {
        send(200, { ok: true });
        setImmediate(opts.onShutdown);
        return;
      }
      if (url.pathname === "/api/models" && req.method === "GET") return send(200, await listModels(opts.config, storePath(opts.config, opts.dbPath)));
      // Attached images, by content hash (unguessable; still only for logged-in viewers).
      const blob = url.pathname.match(/^\/api\/blobs\/([\w.]+)$/);
      if (blob && req.method === "GET") {
        const file = blobs.file(blob[1]!);
        if (!file) return send(404, { error: "Not found." });
        const ext = path.extname(file).slice(1);
        res.writeHead(200, {
          "content-type": { png: "image/png", jpg: "image/jpeg", webp: "image/webp", gif: "image/gif" }[ext] ?? "application/octet-stream",
          "cache-control": "private, max-age=31536000, immutable",
          "x-content-type-options": "nosniff",
        });
        res.end(await fs.readFile(file));
        return;
      }
      if (url.pathname === "/api/fs" && req.method === "GET") {
        if (!who.viewer.owner) return send(403, { error: "Only the owner can browse this computer's folders." });
        return send(200, await listFolders(url.searchParams.get("path") || os.homedir()));
      }

      // Files for notes arrive as raw bytes, not JSON.
      if (url.pathname === "/api/note-files" && req.method === "POST") return send(...(await noteFiles.upload(req, who.viewer.accountId ?? accounts.owner()?.id)));
      const nf = url.pathname.match(/^\/api\/note-files\/([0-9a-f]{64})$/);
      if (nf && req.method === "GET") return noteFiles.serve(nf[1]!, res, send);

      const body = req.method === "POST" || req.method === "PATCH" || req.method === "PUT" ? await readJson(req, url.pathname.startsWith("/api/notes") ? 6_000_000 : 1_000_000) : undefined;

      // Accounts to share notes with (names only).
      if (url.pathname === "/api/accounts" && req.method === "GET") {
        const self = who.viewer.accountId ?? accounts.owner()?.id;
        return send(200, { accounts: accounts.list().filter((a) => a.id !== self).map((a) => ({ id: a.id, username: a.username })) });
      }

      // Settings.
      const sm = url.pathname.match(/^\/api\/settings((?:\/[\w.-]+)*)$/);
      if (sm) {
        const loopback = /^(::1|127\.\d+\.\d+\.\d+|::ffff:127\.\d+\.\d+\.\d+)$/.test(clientIp(req)) && !req.headers["x-forwarded-for"];
        return settings.handle(
          { viewer: who.viewer, accountId: who.viewer.accountId, via: who.via, loginToken: who.via === "cookie" ? cookies(req)[COOKIE] : undefined, secure: who.via === "token" || isHttps(req) || loopback },
          req.method ?? "GET",
          sm[1]!.split("/").filter(Boolean),
          body,
          send,
        );
      }

      // Research.
      const rm = url.pathname.match(/^\/api\/research(?:\/([\w-]+))?(?:\/(thread|cancel|report))?$/);
      if (rm) return researchRoute(research, who.viewer.accountId ?? accounts.owner()?.id, req.method ?? "GET", rm[1], rm[2], body, res, send);

      // Notes.
      const nm = url.pathname.match(/^\/api\/notes(?:\/([\w-]+))?(?:\/(shares))?$/);
      if (nm) return notesRoute(notes, accounts, who.viewer.accountId ?? accounts.owner()?.id, req.method ?? "GET", nm[1], nm[2], body, send);

      // Long-term memory. This computer's own clients (the token) share the owner's.
      const mm = url.pathname.match(/^\/api\/memories(?:\/([\w-]+))?$/);
      if (mm) {
        const memId = mm[1];
        const owner = who.viewer.accountId ?? accounts.owner()?.id;
        const mine = (id: string) => {
          const f = memories.get(id);
          return f && f.accountId === owner ? f : undefined;
        };
        try {
          if (!memId && req.method === "GET") return send(200, { memories: memories.list(owner) });
          if (!memId && req.method === "POST") {
            const b = body as { scope?: string; text?: string; workspace?: string };
            return send(200, memories.add(owner, b.scope === "project" ? "project" : "user", String(b.text ?? ""), b.workspace ? path.resolve(b.workspace) : undefined));
          }
          if (memId && !mine(memId)) return send(404, { error: "No such memory." });
          if (memId && req.method === "PATCH") return send(200, memories.update(memId, String((body as { text?: string }).text ?? "")));
          if (memId && req.method === "DELETE") return send(200, { deleted: memories.delete(memId) });
          return send(405, { error: "Method not allowed." });
        } catch (e) {
          return send(400, { error: (e as Error).message });
        }
      }

      // Scheduled tasks.
      const tm = url.pathname.match(/^\/api\/tasks(?:\/([\w-]+))?(?:\/(run))?$/);
      if (tm) {
        const [, taskId, taskAction] = tm;
        try {
          if (!taskId && req.method === "GET") return send(200, { tasks: scheduler.list(who.viewer) });
          if (!taskId && req.method === "POST") {
            const input = body as TaskInput;
            if (input.workspace && !(await fs.stat(input.workspace).catch(() => undefined))?.isDirectory()) return send(400, { error: `${input.workspace} is not a folder.` });
            return send(200, scheduler.create(input, who.viewer));
          }
          if (taskId && taskAction === "run" && req.method === "POST") {
            const t = await scheduler.runNow(taskId, who.viewer);
            return t ? send(200, t) : send(404, { error: "No such task." });
          }
          if (taskId && req.method === "PATCH") {
            const t = scheduler.update(taskId, body as TaskInput, who.viewer);
            return t ? send(200, t) : send(404, { error: "No such task." });
          }
          if (taskId && req.method === "DELETE") return scheduler.delete(taskId, who.viewer) ? send(200, { deleted: true }) : send(404, { error: "No such task." });
          return send(405, { error: "Method not allowed." });
        } catch (e) {
          return send(400, { error: (e as Error).message });
        }
      }

      const m = url.pathname.match(/^\/api\/sessions(?:\/([\w-]+))?(?:\/(undo|file|page|monitor))?$/);
      if (!m) return send(404, { error: "Not found." });
      const [, id, action] = m;

      if (!id && req.method === "GET") return send(200, { sessions: manager.list(url.searchParams.get("workspace") ?? undefined, who.viewer) });
      if (!id && req.method === "POST") return send(200, (await manager.open(body as CreateSessionBody, who.viewer)).detail());
      if (!id) return send(405, { error: "Method not allowed." });
      if (!action && req.method === "DELETE") return send(200, { deleted: await manager.delete(id, who.viewer, blobs) });

      const live = await manager.get(id, who.viewer);
      if (who.via === "cookie" && !live.webMayDrive && (req.method === "PATCH" || action === "undo")) {
        return send(409, { error: live.control === "ended" ? "Remote control ended when its terminal closed." : "This conversation is running in a terminal; the website can only watch it." });
      }
      if (action === "undo" && req.method === "POST") {
        if (live.busy) return send(409, { error: "A turn is running; stop it before undoing." });
        const res = await live.agent.undo();
        return send(200, res ? { undone: true, ...res } : { undone: false });
      }
      // What the conversation's model steps took, and what this computer's hardware is doing (for its live view).
      if (action === "monitor" && req.method === "GET") {
        return send(200, { rounds: openStore(storePath(opts.config, opts.dbPath)).roundStats(live.agent.session.id), hardware: await hardware.read() });
      }
      if (action === "file" && req.method === "GET") return serveWorkspaceFile(live.agent.session.workspace, url, res, send);
      if (action === "page" && req.method === "GET") return serveWorkspacePage(live.agent.session.workspace, url, res, send);
      if (req.method === "GET") return send(200, live.detail());
      if (req.method === "PATCH") {
        const b = body as { mode?: string; model?: string; thinking?: string | null; contextWindow?: number };
        if (b.mode !== undefined) {
          if (!PERMISSION_MODES.includes(b.mode as PermissionMode)) return send(400, { error: `mode must be one of ${PERMISSION_MODES.join(", ")}` });
          live.setMode(b.mode as PermissionMode);
        }
        // Which levels a model takes is the session's to check (its engine reports them); here only the shape.
        if (b.thinking !== undefined && b.thinking !== null && (typeof b.thinking !== "string" || !b.thinking.trim())) {
          return send(400, { error: "thinking must be one of the model's thinking levels, or null for the model's default" });
        }
        if (b.model !== undefined || b.thinking !== undefined || b.contextWindow !== undefined) {
          try {
            const r = await live.configure({ model: b.model, thinking: b.thinking as ThinkingLevel | null | undefined, contextWindow: b.contextWindow });
            return send(200, { ...live.detail(), messages: undefined, applied: r.applied });
          } catch (err) {
            return send(400, { error: (err as Error).message });
          }
        }
        return send(200, live.summary());
      }
      return send(405, { error: "Method not allowed." });
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 500;
      send(status, { error: (err as Error).message });
    }
  });

  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 * 1024 });
  server.on("upgrade", async (req, socket, head) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    // A computer giving Athena access to a folder (athena-connect).
    if (url.pathname === "/api/connect") {
      const device = accounts.checkDevice(bearer(req));
      if (!device) {
        socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
        return socket.destroy();
      }
      return wss.handleUpgrade(req, socket, head, (ws) => connectorConnected(ws, device));
    }
    const m = url.pathname.match(/^\/api\/sessions\/([\w-]+)\/stream$/);
    const who = identify(req, url);
    if (!m || !who || (who.via === "cookie" && !sameOrigin(req))) {
      socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
      return socket.destroy();
    }
    let live;
    try {
      live = await manager.get(m[1]!, who.viewer);
    } catch {
      socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
      return socket.destroy();
    }
    wss.handleUpgrade(req, socket, head, (ws) => attach(ws, live, who.via));
  });

  /** Each paired computer's open connections, so removing the computer ends them and settings can show them. */
  const connections = new Map<string, Set<{ link: ConnectorLink; session: string }>>();
  settings.connections = (deviceId) => [...(connections.get(deviceId) ?? [])].map((c) => ({ folder: c.link.info.folder, session: c.session }));
  settings.onDeviceRemoved = (deviceId) => {
    for (const c of connections.get(deviceId) ?? []) c.link.end("This computer was removed in Athena's settings, so its key no longer works.");
  };

  /** A connector said hello: start a conversation for its folder and wire it up. */
  function connectorConnected(ws: WebSocket, device: { id: string; name: string; account: Account }) {
    const timer = setTimeout(() => ws.close(4000, "no hello"), 10_000);
    ws.once("message", async (raw) => {
      clearTimeout(timer);
      let info;
      let fresh = false;
      try {
        const hello = JSON.parse(String(raw));
        info = readHello(hello);
        fresh = hello?.fresh === true;
      } catch {
        info = undefined;
      }
      if (!info) {
        ws.send(JSON.stringify({ type: "refused", message: "The connector didn't say which folder it's giving access to." }));
        return ws.close();
      }
      const link = new ConnectorLink(ws, info, device.name);
      try {
        const { live, resumed } = await manager.openRemote(link, { id: device.account.id, owner: device.account.role === "owner" }, fresh);
        const origin = opts.config.server?.publicOrigin?.replace(/\/$/, "") ?? localAddress(opts.config, settings.port);
        const summary = live.summary();
        link.send({ type: "ready", session: { id: live.id, url: `${origin}/s/${live.id}`, resumed, title: summary.title, lastActive: summary.lastActive } });
        link.listener.send(live.hello());
        link.onClient = (msg) => handleClientMessage(live, link.listener, msg, "device");
        const entry = { link, session: live.id };
        const open = connections.get(device.id) ?? new Set();
        connections.set(device.id, open.add(entry));
        link.onClose(() => {
          open.delete(entry);
          if (!open.size) connections.delete(device.id);
        });
      } catch (e) {
        ws.send(JSON.stringify({ type: "refused", message: (e as Error).message }));
        ws.close();
      }
    });
  }

  function attach(ws: WebSocket, live: Awaited<ReturnType<SessionManager["get"]>>, via: "token" | "cookie") {
    const listener = { send: (msg: ServerMessage) => ws.readyState === ws.OPEN && ws.send(JSON.stringify(msg)) };
    live.listeners.add(listener);
    listener.send(live.hello());
    ws.on("close", () => {
      live.listeners.delete(listener);
      live.disconnected(listener);
    });
    ws.on("message", (raw) => {
      let msg: ClientMessage;
      try {
        msg = JSON.parse(String(raw)) as ClientMessage;
      } catch {
        return listener.send({ type: "error", message: "Messages must be JSON." });
      }
      handleClientMessage(live, listener, msg, via);
    });
  }

  const host = opts.host ?? "127.0.0.1";
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.port ?? DEFAULT_PORT, host, () => resolve());
  });
  const port = (server.address() as { port: number }).port;
  settings.port = port;
  return {
    url: `http://${host}:${port}`,
    port,
    manager,
    accounts,
    close: () =>
      new Promise((resolve) => {
        scheduler.stop();
        manager.shutdown();
        void shutdownLanguageServers();
        void closeMcp();
        for (const c of wss.clients) c.terminate();
        server.close(() => resolve());
      }),
  };
}

async function serveStatic(root: string, pathname: string, res: http.ServerResponse) {
  const rel = decodeURIComponent(pathname).replace(/^\/+/, "");
  let file = path.resolve(root, rel || "index.html");
  if (!file.startsWith(path.resolve(root) + path.sep) && file !== path.resolve(root)) {
    res.writeHead(400).end();
    return;
  }
  let st = await fs.stat(file).catch(() => undefined);
  if (!st?.isFile()) {
    // A built file that isn't there (an earlier build's, asked for by a page opened before Athena was updated) is
    // missing, so the page can tell and reload; any other unknown path is an app route: serve the app.
    if (rel.startsWith("assets/")) {
      res.writeHead(404, { "content-type": "text/plain", "cache-control": "no-store" }).end("Not found");
      return;
    }
    file = path.join(root, "index.html");
    st = await fs.stat(file).catch(() => undefined);
    if (!st) {
      res.writeHead(404, { "content-type": "text/plain" }).end("The web app hasn't been built. Run: npm run build -w @athena/web");
      return;
    }
  }
  const ext = path.extname(file);
  res.writeHead(200, {
    "content-type": MIME[ext] ?? "application/octet-stream",
    // Built assets have content hashes in their names; the page itself must always be fresh.
    "cache-control": ext === ".html" ? "no-cache" : "public, max-age=31536000, immutable",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    ...(ext === ".html"
      ? { "content-security-policy": "default-src 'self'; connect-src 'self' ws: wss:; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; font-src 'self' data:; frame-ancestors 'none'; base-uri 'none'", "x-frame-options": "DENY" }
      : {}),
  });
  res.end(await fs.readFile(file));
}

async function listFolders(dir: string) {
  const abs = path.resolve(dir.replace(/^~(?=$|\/)/, os.homedir()));
  const entries = await fs.readdir(abs, { withFileTypes: true }).catch(() => {
    throw new HttpError(404, `Can't open ${abs}.`);
  });
  const dirs = entries
    .filter((e) => e.isDirectory() && !e.name.startsWith(".") && e.name !== "node_modules")
    .map((e) => ({ name: e.name, path: path.join(abs, e.name) }))
    .sort((a, b) => a.name.localeCompare(b.name));
  return { path: abs, parent: path.dirname(abs) === abs ? null : path.dirname(abs), home: os.homedir(), dirs };
}

/**
 * Every model the configured providers offer. A provider without its key, or one that doesn't answer, is left out.
 * Embedding models can't chat, so they're listed apart, for research's embeddings.
 */
async function listModels(config: AthenaConfig, dbFile: string) {
  const models = new Set<string>();
  const embedModels = new Set<string>();
  const reported: Record<string, string[]> = {};
  const stored = openStore(dbFile).allThinkingLevels();
  if (config.defaultModel) models.add(config.defaultModel);
  await Promise.all(
    Object.entries(config.providers).map(async ([name, cfg]) => {
      try {
        for (const m of await createProvider(name, cfg).listModels()) {
          (/embed|minilm/i.test(m.id) ? embedModels : models).add(`${name}:${m.id}`);
          // A full list beats one remembered from before; only llama.cpp's "none" doesn't replace a full one.
          if (m.thinkingLevels?.length && !(m.thinkingLevelsPartial && stored[`${name}:${m.id}`])) reported[`${name}:${m.id}`] = m.thinkingLevels;
        }
      } catch {
        /* no key, or not running */
      }
    }),
  );
  // The thinking levels each model's engine reports (Apollo: from its chat template), else what it reported before.
  const thinkingLevels = { ...stored, ...reported };
  return { defaultModel: config.defaultModel, subagentModel: config.subagentModel, models: [...models], embedModels: [...embedModels], thinkingLevels };
}

async function readJson(req: http.IncomingMessage, max = 1_000_000): Promise<unknown> {
  let raw = "";
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > max) throw new HttpError(413, "Request too large.");
  }
  try {
    return raw ? JSON.parse(raw) : {};
  } catch {
    throw new HttpError(400, "Body must be JSON.");
  }
}

const FILE_TYPES: Record<string, string> = {
  ".pdf": "application/pdf",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".csv": "text/csv; charset=utf-8",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};
/** Shown in the browser; everything else downloads. */
const INLINE = new Set([".pdf", ".png", ".jpg", ".jpeg", ".gif", ".webp"]);

/** A document or image from the session's workspace, for download or preview. Nothing outside the workspace, links included. */
async function serveWorkspaceFile(workspace: string, url: URL, res: http.ServerResponse, send: (status: number, body: unknown) => void) {
  const rel = url.searchParams.get("path") ?? "";
  const ext = path.extname(rel).toLowerCase();
  const type = FILE_TYPES[ext];
  if (!type || !SHOWN_TYPES.has(ext)) return send(400, { error: "Only documents and images can be downloaded." });
  let real: string;
  let root: string;
  try {
    root = await fs.realpath(workspace);
    real = await fs.realpath(path.resolve(workspace, rel));
  } catch {
    return send(404, { error: "No such file." });
  }
  if (real !== root && !real.startsWith(root + path.sep)) return send(403, { error: "That file is outside the workspace." });
  const data = await fs.readFile(real);
  const name = path.basename(real);
  const inline = INLINE.has(ext) && url.searchParams.get("download") === null;
  res.writeHead(200, {
    "content-type": type,
    "content-length": String(data.length),
    "content-disposition": `${inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(name)}`,
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    // A file from the workspace never runs as part of Athena's page. (Not for PDFs:
    // browsers refuse to show a sandboxed PDF, and their viewers isolate PDFs anyway.)
    ...(ext === ".pdf" ? {} : { "content-security-policy": "sandbox; default-src 'none'; img-src 'self'; style-src 'unsafe-inline'" }),
  });
  res.end(data);
}

/** An .html page from the workspace (a report Athena made), shown in a sandboxed panel: no scripts, nothing from elsewhere. */
async function serveWorkspacePage(workspace: string, url: URL, res: http.ServerResponse, send: (status: number, body: unknown) => void) {
  const rel = url.searchParams.get("path") ?? "";
  if (!/\.html?$/i.test(rel)) return send(400, { error: "Only .html pages can be shown." });
  let real: string;
  let root: string;
  try {
    root = await fs.realpath(workspace);
    real = await fs.realpath(path.resolve(workspace, rel));
  } catch {
    return send(404, { error: "No such page." });
  }
  if (!real.startsWith(root + path.sep)) return send(403, { error: "That page is outside the workspace." });
  res.writeHead(200, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    // Isolated: its own opaque origin (no cookies, no Athena), no network at all; inline scripts may run inside.
    "content-security-policy": "sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:",
  });
  res.end(await fs.readFile(real));
}

/**
 * A message from a client of a live conversation: a terminal on this computer ("token"), the website
 * ("cookie"), or the connector of the computer whose folder it is ("device").
 */
function handleClientMessage(live: LiveSession, listener: { send: (m: ServerMessage) => unknown }, msg: ClientMessage, via: "token" | "cookie" | "device") {
  if (msg.type === "remote_control") {
    if (via !== "token") return listener.send({ type: "error", message: "Remote control is started from the terminal on this computer (athena rc)." });
    return live.remoteControl(listener, !!msg.on);
  }
  // The website drives only conversations started there or under remote control; otherwise it watches.
  if (via === "cookie" && !live.webMayDrive && ["prompt", "answer", "plan_answer", "stop", "mode"].includes(msg.type)) {
    return listener.send({
      type: "error",
      message:
        live.control === "ended"
          ? live.agent.session.workspace.startsWith("remote:")
            ? "That computer's connection closed, so Athena no longer has access to its folder. Run athena-connect there again to start a new conversation."
            : "Remote control ended when its terminal closed. Continue it there with athena -c."
          : "This conversation is running in a terminal. Start it with athena rc (or type /rc there) to drive it from here.",
    });
  }
  switch (msg.type) {
    case "prompt":
      if (live.busy) return listener.send({ type: "error", message: "A turn is already running in this session." });
      // A turn that can't start (e.g. the folder's computer isn't connected) tells whoever sent it; the server carries on.
      live.prompt(String(msg.text ?? ""), Array.isArray(msg.images) ? msg.images : []).catch((err: Error) => listener.send({ type: "error", message: err.message }));
      return;
    case "answer":
      if (!live.answer(msg.id, !!msg.allow)) listener.send({ type: "error", message: "That question was already answered." });
      return;
    case "plan_answer":
      if (!live.answer(msg.id, { approved: !!msg.approved, feedback: msg.feedback || undefined })) {
        listener.send({ type: "error", message: "That question was already answered." });
      }
      return;
    case "stop":
      return live.stop();
    case "mode":
      if (!PERMISSION_MODES.includes(msg.mode)) return listener.send({ type: "error", message: "Unknown mode." });
      return live.setMode(msg.mode);
    default:
      listener.send({ type: "error", message: "Unknown message type." });
  }
}
