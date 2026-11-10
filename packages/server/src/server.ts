// The Athena server: one engine that the terminal app and the web app both
// talk to. Listens on loopback only by default, and every request needs the
// token in ~/.athena/server-token (readable only by its owner).

import { randomBytes, timingSafeEqual } from "node:crypto";
import { promises as fs } from "node:fs";
import http from "node:http";
import path from "node:path";
import { closeMcp, CONFIG_DIR, PERMISSION_MODES, type AthenaConfig, type PermissionMode } from "@athena/core";
import { WebSocketServer, type WebSocket } from "ws";
import type { ClientMessage, CreateSessionBody, ServerMessage } from "./protocol.ts";
import { HttpError, SessionManager, type AgentFactory } from "./sessions.ts";

export const TOKEN_PATH = path.join(CONFIG_DIR, "server-token");
export const DEFAULT_PORT = 8417;

export interface ServerOptions {
  config: AthenaConfig;
  host?: string;
  port?: number;
  token?: string;
  factory?: AgentFactory;
  dbPath?: string;
  /** Called on POST /api/shutdown; without it the route is unavailable. */
  onShutdown?: () => void;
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

export async function startServer(opts: ServerOptions): Promise<{ url: string; port: number; close: () => Promise<void>; manager: SessionManager }> {
  const token = opts.token ?? (await loadOrCreateToken());
  const manager = new SessionManager({ config: opts.config, factory: opts.factory, dbPath: opts.dbPath });

  const authed = (req: http.IncomingMessage, url: URL) =>
    sameToken(req.headers.authorization?.replace(/^Bearer /, ""), token) || sameToken(url.searchParams.get("token") ?? undefined, token);

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    try {
      if (url.pathname === "/api/health") return send(200, { ok: true, name: "athena" });
      if (!authed(req, url)) return send(401, { error: "Missing or wrong token. It is in ~/.athena/server-token." });
      if (url.pathname === "/api/shutdown" && req.method === "POST" && opts.onShutdown) {
        send(200, { ok: true });
        setImmediate(opts.onShutdown);
        return;
      }
      const body = req.method === "POST" || req.method === "PATCH" ? await readJson(req) : undefined;
      const m = url.pathname.match(/^\/api\/sessions(?:\/([\w-]+))?(?:\/(undo))?$/);
      if (!m) return send(404, { error: "Not found." });
      const [, id, action] = m;

      if (!id && req.method === "GET") return send(200, { sessions: manager.list(url.searchParams.get("workspace") ?? undefined) });
      if (!id && req.method === "POST") return send(200, (await manager.open(body as CreateSessionBody)).detail());
      if (!id) return send(405, { error: "Method not allowed." });

      const live = await manager.get(id);
      if (action === "undo" && req.method === "POST") {
        if (live.busy) return send(409, { error: "A turn is running; stop it before undoing." });
        const res = await live.agent.undo();
        return send(200, res ? { undone: true, ...res } : { undone: false });
      }
      if (req.method === "GET") return send(200, live.detail());
      if (req.method === "PATCH") {
        const mode = (body as { mode?: string }).mode;
        if (!mode || !PERMISSION_MODES.includes(mode as PermissionMode)) return send(400, { error: `mode must be one of ${PERMISSION_MODES.join(", ")}` });
        live.setMode(mode as PermissionMode);
        return send(200, live.summary());
      }
      return send(405, { error: "Method not allowed." });
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 500;
      send(status, { error: (err as Error).message });
    }
  });

  const wss = new WebSocketServer({ noServer: true });
  server.on("upgrade", async (req, socket, head) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const m = url.pathname.match(/^\/api\/sessions\/([\w-]+)\/stream$/);
    if (!m || !authed(req, url)) {
      socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
      return socket.destroy();
    }
    let live;
    try {
      live = await manager.get(m[1]!);
    } catch {
      socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
      return socket.destroy();
    }
    wss.handleUpgrade(req, socket, head, (ws) => attach(ws, live));
  });

  function attach(ws: WebSocket, live: Awaited<ReturnType<SessionManager["get"]>>) {
    const listener = { send: (msg: ServerMessage) => ws.readyState === ws.OPEN && ws.send(JSON.stringify(msg)) };
    live.listeners.add(listener);
    listener.send({ type: "hello", session: live.summary(), pending: live.pending() });
    ws.on("close", () => live.listeners.delete(listener));
    ws.on("message", (raw) => {
      let msg: ClientMessage;
      try {
        msg = JSON.parse(String(raw)) as ClientMessage;
      } catch {
        return listener.send({ type: "error", message: "Messages must be JSON." });
      }
      switch (msg.type) {
        case "prompt":
          if (live.busy) return listener.send({ type: "error", message: "A turn is already running in this session." });
          void live.prompt(String(msg.text ?? ""));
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
    });
  }

  const host = opts.host ?? "127.0.0.1";
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.port ?? DEFAULT_PORT, host, () => resolve());
  });
  const port = (server.address() as { port: number }).port;
  return {
    url: `http://${host}:${port}`,
    port,
    manager,
    close: () =>
      new Promise((resolve) => {
        manager.shutdown();
        void closeMcp();
        for (const c of wss.clients) c.terminate();
        server.close(() => resolve());
      }),
  };
}

async function readJson(req: http.IncomingMessage): Promise<unknown> {
  let raw = "";
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 1_000_000) throw new HttpError(413, "Request too large.");
  }
  try {
    return raw ? JSON.parse(raw) : {};
  } catch {
    throw new HttpError(400, "Body must be JSON.");
  }
}
