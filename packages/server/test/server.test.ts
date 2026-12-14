import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createAgent, type Provider, type StreamEvent } from "@athena/core";
import { AthenaClient, startServer, type ServerMessage } from "../src/index.ts";

/** A model that plays back scripted rounds. */
function fakeProvider(rounds: StreamEvent[][]): Provider {
  return {
    id: "fake",
    async *chat() {
      const round = rounds.shift() ?? [{ type: "text", text: "(script ended)" }, { type: "done", stopReason: "end" }];
      for (const ev of round) yield ev;
    },
    async listModels() {
      return [];
    },
  };
}
const call = (id: string, name: string, args: Record<string, unknown>): StreamEvent => ({ type: "tool_call", call: { id, name, args } });
const end = (text: string): StreamEvent[] => [{ type: "text", text }, { type: "done", stopReason: "end" }];

let closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const c of closers) await c();
  closers = [];
});

async function setup(rounds: StreamEvent[][]) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "athena-server-"));
  const workspace = path.join(dir, "ws");
  await fs.mkdir(workspace);
  const dbPath = path.join(dir, "athena.db");
  const provider = fakeProvider(rounds);
  const server = await startServer({
    config: { providers: { ollama: { type: "ollama" } }, defaultModel: "ollama:fake" },
    port: 0,
    token: "secret",
    dbPath,
    factory: (o) => createAgent({ ...o, provider, snapshots: false }),
  });
  closers.push(server.close);
  return { server, client: new AthenaClient(server.url, "secret"), workspace, dbPath, dir };
}

/** Collect stream messages and let a test wait for one. */
function inbox() {
  const msgs: ServerMessage[] = [];
  const waiters: [(m: ServerMessage) => boolean, (m: ServerMessage) => void][] = [];
  return {
    msgs,
    push(m: ServerMessage) {
      msgs.push(m);
      for (const [i, [pred, resolve]] of waiters.entries()) if (pred(m)) (waiters.splice(i, 1), resolve(m));
    },
    wait(pred: (m: ServerMessage) => boolean, ms = 5000): Promise<ServerMessage> {
      const seen = msgs.find(pred);
      if (seen) return Promise.resolve(seen);
      return new Promise((resolve, reject) => {
        waiters.push([pred, resolve]);
        setTimeout(() => reject(new Error("timed out waiting for a message")), ms);
      });
    },
  };
}
const turnEnd = (m: ServerMessage) => m.type === "event" && m.event.type === "turn_end";

describe("server", () => {
  it("refuses requests without the token", async () => {
    const { server } = await setup([]);
    expect((await fetch(`${server.url}/api/health`)).status).toBe(200);
    expect((await fetch(`${server.url}/api/sessions`)).status).toBe(401);
    expect(await new AthenaClient(server.url, "wrong").listSessions().catch((e: Error) => e.message)).toContain("token");
  });

  it("runs a turn, relaying a permission question to the client", async () => {
    const { client, workspace } = await setup([[call("1", "write", { path: "a.txt", content: "hi" }), { type: "done", stopReason: "tool_calls" }], end("Wrote it.")]);
    const s = await client.openSession({ workspace, mode: "ask" });
    expect(s.mode).toBe("ask");
    const box = inbox();
    const stream = await client.connect(s.id, box.push);
    stream.send({ type: "prompt", text: "write a.txt" });
    const q = (await box.wait((m) => m.type === "question")) as Extract<ServerMessage, { type: "question" }>;
    expect(q.question.type).toBe("ask");
    stream.send({ type: "answer", id: q.question.id, allow: true });
    expect(await box.wait(turnEnd)).toMatchObject({ event: { reason: "done" } });
    expect(await fs.readFile(path.join(workspace, "a.txt"), "utf8")).toBe("hi");
    const detail = await client.getSession(s.id);
    expect(detail.messages.at(-1)).toMatchObject({ role: "assistant", content: "Wrote it." });
    expect(detail.title).toBe("write a.txt");
    stream.close();
  });

  it("asks for plan approval and keeps a question waiting across a reconnect", async () => {
    const { client, workspace } = await setup([
      [call("1", "propose_plan", { summary: "Make b", steps: ["Write b.txt"] }), { type: "done", stopReason: "tool_calls" }],
      [call("2", "write", { path: "b.txt", content: "b" }), { type: "done", stopReason: "tool_calls" }],
      end("Done."),
    ]);
    const s = await client.openSession({ workspace, mode: "plan" });
    const first = inbox();
    const stream1 = await client.connect(s.id, first.push);
    stream1.send({ type: "prompt", text: "make b" });
    await first.wait((m) => m.type === "question");
    stream1.close(); // the person closes the terminal mid-question

    const second = inbox();
    const stream2 = await client.connect(s.id, second.push);
    const hello = (await second.wait((m) => m.type === "hello")) as Extract<ServerMessage, { type: "hello" }>;
    expect(hello.session.busy).toBe(true);
    expect(hello.pending[0]).toMatchObject({ type: "plan", plan: { steps: ["Write b.txt"] } });
    stream2.send({ type: "plan_answer", id: hello.pending[0]!.id, approved: true });
    // After approval the plan-mode session works in "ask", so the write asks too.
    const q = (await second.wait((m) => m.type === "question")) as Extract<ServerMessage, { type: "question" }>;
    stream2.send({ type: "answer", id: q.question.id, allow: true });
    await second.wait(turnEnd);
    expect(await fs.readFile(path.join(workspace, "b.txt"), "utf8")).toBe("b");
    stream2.close();
  });

  it("stop declines waiting questions and ends the turn", async () => {
    const { client, workspace } = await setup([[call("1", "write", { path: "c.txt", content: "c" }), { type: "done", stopReason: "tool_calls" }]]);
    const s = await client.openSession({ workspace, mode: "ask" });
    const box = inbox();
    const stream = await client.connect(s.id, box.push);
    stream.send({ type: "prompt", text: "write c" });
    await box.wait((m) => m.type === "question");
    stream.send({ type: "stop" });
    expect(await box.wait(turnEnd)).toMatchObject({ event: { reason: "aborted" } });
    await expect(fs.stat(path.join(workspace, "c.txt"))).rejects.toThrow();
    stream.close();
  });

  it("lists sessions, changes mode, and serves history after a restart", async () => {
    const { client, workspace, server, dbPath } = await setup([end("Hello!")]);
    const s = await client.openSession({ workspace, mode: "full-auto" });
    const box = inbox();
    const stream = await client.connect(s.id, box.push);
    stream.send({ type: "prompt", text: "hi" });
    await box.wait(turnEnd);
    stream.close();
    expect((await client.setMode(s.id, "auto-edit")).mode).toBe("auto-edit");
    expect((await client.listSessions(workspace)).sessions.map((x) => x.id)).toEqual([s.id]);
    await server.close();

    const again = await startServer({
      config: { providers: { ollama: { type: "ollama" } }, defaultModel: "ollama:fake" },
      port: 0, token: "secret", dbPath,
      factory: (o) => createAgent({ ...o, provider: fakeProvider([]), snapshots: false }),
    });
    closers.push(again.close);
    const c2 = new AthenaClient(again.url, "secret");
    const detail = await c2.getSession(s.id);
    expect(detail.mode).toBe("auto-edit");
    expect(detail.messages.filter((m) => m.role !== "system").map((m) => m.content)).toEqual(["hi", "Hello!"]);
    expect((await c2.openSession({ workspace, resume: "latest" })).id).toBe(s.id);
  });
});

describe("custom slash commands", () => {
  it("expands a command from .athena/commands and rejects unknown ones", async () => {
    const seen: string[] = [];
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "athena-cmd-"));
    const workspace = path.join(dir, "ws");
    await fs.mkdir(path.join(workspace, ".athena/commands"), { recursive: true });
    await fs.writeFile(path.join(workspace, ".athena/commands/greet.md"), "---\ndescription: Say hi\n---\nSay hello to $ARGUMENTS.");
    const provider: Provider = {
      id: "fake",
      async *chat(req) {
        seen.push(String(req.messages.at(-1)?.content));
        yield { type: "text", text: "Hello!" };
        yield { type: "done", stopReason: "end" };
      },
      async listModels() {
        return [];
      },
    };
    const server = await startServer({
      config: { providers: { ollama: { type: "ollama" } }, defaultModel: "ollama:fake" },
      port: 0, token: "secret", dbPath: path.join(dir, "a.db"),
      factory: (o) => createAgent({ ...o, provider, snapshots: false }),
    });
    closers.push(server.close);
    const client = new AthenaClient(server.url, "secret");
    const s = await client.openSession({ workspace });
    expect(s.commands).toEqual([{ name: "greet", description: "Say hi" }]);
    const box = inbox();
    const stream = await client.connect(s.id, box.push);
    stream.send({ type: "prompt", text: "/nope" });
    expect(await box.wait((m) => m.type === "error")).toMatchObject({ message: "Unknown command /nope. Custom commands: /greet." });
    stream.send({ type: "prompt", text: "/greet Ada" });
    await box.wait(turnEnd);
    expect(seen).toEqual(["Say hello to Ada."]);
    stream.close();
  });
});

describe("settings during a reply", () => {
  it("waits for the running turn, then applies", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const provider: Provider = {
      id: "slow",
      async *chat() {
        await gate;
        yield { type: "text", text: "done" };
        yield { type: "done", stopReason: "end" };
      },
      async listModels() {
        return [];
      },
      async describe(model) {
        return { id: model, supportsThinking: true, thinkingLevels: ["low", "high"] };
      },
    };
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "athena-pending-"));
    const workspace = path.join(dir, "ws");
    await fs.mkdir(workspace);
    const server = await startServer({
      config: { providers: { ollama: { type: "ollama" } }, defaultModel: "ollama:fake" },
      port: 0, token: "secret", dbPath: path.join(dir, "a.db"),
      factory: (o) => createAgent({ ...o, provider, snapshots: false }),
    });
    closers.push(server.close);
    const client = new AthenaClient(server.url, "secret");
    const s = await client.openSession({ workspace });
    const box = inbox();
    const stream = await client.connect(s.id, box.push);
    stream.send({ type: "prompt", text: "go" });
    await box.wait((m) => m.type === "turn_start");
    const r = await client.setSettings(s.id, { thinking: "high" });
    expect(r.applied).toBe(false);
    expect(await box.wait((m) => m.type === "settings")).toMatchObject({ pending: true, settings: { thinking: "high" } });
    expect((await client.getSession(s.id)).thinking).toBeUndefined();
    release();
    await box.wait(turnEnd);
    await box.wait((m) => m.type === "settings" && !m.pending);
    expect((await client.getSession(s.id)).thinking).toBe("high");
    stream.close();
  });
});

describe("opening a conversation in the middle of a reply", () => {
  it("shows everything the reply has said so far, then the rest as it comes", async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "athena-mid-"));
    const workspace = path.join(dir, "ws");
    await fs.mkdir(workspace);
    let round = 0;
    const provider: Provider = {
      id: "fake",
      async *chat() {
        round++;
        if (round === 1) {
          yield { type: "thinking", text: "Let me " };
          yield { type: "thinking", text: "look first." };
          yield { type: "tool_call", call: { id: "g", name: "glob", args: { pattern: "*" } } };
          yield { type: "done", stopReason: "tool_calls" };
          return;
        }
        yield { type: "text", text: "Half of " };
        yield { type: "text", text: "the answer" };
        await held;
        yield { type: "text", text: ", and the rest." };
        yield { type: "done", stopReason: "end" };
      },
      async listModels() {
        return [];
      },
    };
    const server = await startServer({ config: { providers: { ollama: { type: "ollama" } }, defaultModel: "ollama:fake" }, port: 0, token: "secret", dbPath: path.join(dir, "a.db"), factory: (o) => createAgent({ ...o, provider, snapshots: false }) });
    closers.push(server.close);
    const client = new AthenaClient(server.url, "secret");
    const s = await client.openSession({ workspace, mode: "full-auto" });
    const first = inbox();
    const a = await client.connect(s.id, first.push);
    a.send({ type: "prompt", text: "what's here?" });
    await first.wait((m) => m.type === "event" && m.event.type === "text" && m.event.text === "the answer");

    // A second page opens now.
    const second = inbox();
    const b = await client.connect(s.id, second.push);
    const hello = (await second.wait((m) => m.type === "hello")) as Extract<ServerMessage, { type: "hello" }>;
    expect(hello.running).toMatchObject({ text: "what's here?", fromMessage: 1 });
    const kinds = hello.running!.events.map((e) => e.type);
    expect(kinds).toContain("tool_start");
    expect(hello.running!.events.filter((e) => e.type === "thinking")).toEqual([{ type: "thinking", text: "Let me look first." }]);
    expect(hello.running!.events.filter((e) => e.type === "text")).toEqual([{ type: "text", text: "Half of the answer" }]);

    release();
    await second.wait((m) => m.type === "event" && m.event.type === "text" && m.event.text === ", and the rest.");
    await second.wait(turnEnd);
    // After the reply, a page opening gets no reply in progress.
    const third = inbox();
    const c = await client.connect(s.id, third.push);
    expect(((await third.wait((m) => m.type === "hello")) as Extract<ServerMessage, { type: "hello" }>).running).toBeUndefined();
    a.close();
    b.close();
    c.close();
  });
});

describe("athena-connect reconnecting", () => {
  it("continues the folder's latest conversation, starts a new one with fresh or when another terminal has it", async () => {
    const { server, dbPath } = await setup([end("one"), end("two"), end("three"), end("four")]);
    const { Accounts, newTotpSecret, totpCode } = await import("../src/index.ts");
    const secret = newTotpSecret();
    await new Accounts(dbPath).create("me", "violet harbor lanterns drift", secret, "owner");
    const pair = (await (await fetch(`${server.url}/api/connect/pair`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username: "me", password: "violet harbor lanterns drift", code: totpCode(secret), machine: "pc" }) })).json()) as { key: string };
    const { WebSocket } = await import("ws");
    const connect = async (folder: string, fresh = false) => {
      const ws = new WebSocket(`${server.url.replace("http", "ws")}/api/connect`, { headers: { authorization: `Bearer ${pair.key}` } });
      const got: any[] = [];
      ws.on("message", (raw) => {
        const m = JSON.parse(String(raw));
        got.push(m);
        if (m.type === "request") ws.send(JSON.stringify({ type: "response", id: m.id, ok: false, error: "No file." }));
      });
      await new Promise((r) => ws.once("open", r));
      ws.send(JSON.stringify({ type: "hello", info: { machine: "pc", os: "linux", shell: "bash", folder, commands: false, version: "0.2.1" }, fresh }));
      for (let i = 0; i < 150 && !got.some((m) => m.type === "ready"); i++) await new Promise((r) => setTimeout(r, 20));
      const ready = got.find((m) => m.type === "ready")!.session;
      const close = async () => {
        ws.close();
        await new Promise((r) => ws.once("close", r));
        await new Promise((r) => setTimeout(r, 50));
      };
      return { ready, close };
    };
    const a = await connect("/home/sam/app");
    expect(a.ready.resumed).toBe(false);
    // Another terminal in the same folder while the first is connected: its own conversation.
    const b = await connect("/home/sam/app");
    expect(b.ready.id).not.toBe(a.ready.id);
    await b.close();
    await a.close();
    // Reconnecting continues the latest one (b's); a different folder starts its own; fresh starts a new one.
    const c = await connect("/home/sam/app");
    expect(c.ready).toMatchObject({ id: b.ready.id, resumed: true });
    const d = await connect("/home/sam/other");
    expect(d.ready.resumed).toBe(false);
    await c.close();
    const e = await connect("/home/sam/app", true);
    expect(e.ready.resumed).toBe(false);
    expect([a.ready.id, b.ready.id]).not.toContain(e.ready.id);
    await d.close();
    await e.close();
  }, 20_000);

  it("a message to a folder whose computer isn't connected says so, and the server keeps running", async () => {
    const { server, client, dbPath } = await setup([end("one")]);
    const { Accounts, newTotpSecret, totpCode } = await import("../src/index.ts");
    const secret = newTotpSecret();
    await new Accounts(dbPath).create("me", "violet harbor lanterns drift", secret, "owner");
    const pair = (await (await fetch(`${server.url}/api/connect/pair`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username: "me", password: "violet harbor lanterns drift", code: totpCode(secret), machine: "PORTYPC" }) })).json()) as { key: string };
    const { WebSocket } = await import("ws");
    const ws = new WebSocket(`${server.url.replace("http", "ws")}/api/connect`, { headers: { authorization: `Bearer ${pair.key}` } });
    const got: any[] = [];
    ws.on("message", (raw) => {
      const m = JSON.parse(String(raw));
      got.push(m);
      if (m.type === "request") ws.send(JSON.stringify({ type: "response", id: m.id, ok: false, error: "No file." }));
    });
    await new Promise((r) => ws.once("open", r));
    ws.send(JSON.stringify({ type: "hello", info: { machine: "PORTYPC", os: "windows", shell: "powershell", folder: "H:\\proj", commands: false, version: "0.2.3" } }));
    for (let i = 0; i < 150 && !got.some((m) => m.type === "ready"); i++) await new Promise((r) => setTimeout(r, 20));
    const id = got.find((m) => m.type === "ready")?.session.id;
    expect(id, JSON.stringify(got)).toBeTruthy();
    const box = inbox();
    const stream = await client.connect(id, box.push);
    ws.close();
    await new Promise((r) => ws.once("close", r));
    await new Promise((r) => setTimeout(r, 50));
    stream.send({ type: "prompt", text: "cargo build" });
    expect(await box.wait((m) => m.type === "error")).toMatchObject({ message: expect.stringContaining("PORTYPC isn't connected") });
    expect(await client.health()).toBe(true);
    stream.close();
  }, 20_000);
});

describe("plan mode", () => {
  it("a plan written as a reply is put to the person, and approving it takes the conversation out of plan mode", async () => {
    const { client, workspace } = await setup([
      [{ type: "text", text: "Plan:\n1. Write a.txt\n2. Read it back\n3. Report" }, { type: "done", stopReason: "end" }],
      [call("w", "write", { path: "a.txt", content: "hi" }), { type: "done", stopReason: "tool_calls" }],
      end("Done."),
      end("Still not in plan mode."),
    ]);
    const s = await client.openSession({ workspace, mode: "plan" });
    const box = inbox();
    const stream = await client.connect(s.id, box.push);
    stream.send({ type: "prompt", text: "make a.txt" });
    const q = (await box.wait((m) => m.type === "question")) as Extract<ServerMessage, { type: "question" }>;
    expect(q.question).toMatchObject({ type: "plan", plan: { steps: ["Write a.txt", "Read it back", "Report"] } });
    stream.send({ type: "plan_answer", id: q.question.id, approved: true });
    // Writing in an ask-mode conversation asks first.
    const ask = (await box.wait((m) => m.type === "question" && m.question.type === "ask")) as Extract<ServerMessage, { type: "question" }>;
    stream.send({ type: "answer", id: ask.question.id, allow: true });
    await box.wait(turnEnd);
    expect(await fs.readFile(path.join(workspace, "a.txt"), "utf8")).toBe("hi");
    expect(box.msgs.some((m) => m.type === "mode" && m.mode === "ask")).toBe(true);
    expect((await client.getSession(s.id)).mode).toBe("ask");
    stream.close();
  });
});

describe("images", () => {
  const png = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex").toString("base64");
  const visionServer = async (vision: boolean) => {
    const seen: any[] = [];
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "athena-img-"));
    const workspace = path.join(dir, "ws");
    await fs.mkdir(workspace);
    const provider: Provider = {
      id: "fake",
      async *chat(req) {
        seen.push(req.messages.at(-1));
        yield { type: "text", text: "A header." };
        yield { type: "done", stopReason: "end" };
      },
      async listModels() {
        return [];
      },
      async describe(model) {
        return { id: model, supportsVision: vision };
      },
    };
    const server = await startServer({
      config: { providers: { ollama: { type: "ollama" } }, defaultModel: "ollama:fake" },
      port: 0, token: "secret", dbPath: path.join(dir, "a.db"),
      factory: (o) => createAgent({ ...o, provider, snapshots: false }),
    });
    closers.push(server.close);
    const client = new AthenaClient(server.url, "secret");
    return { server, client, workspace, seen };
  };

  it("are sent to the model, stored by reference, and served back", async () => {
    const { server, client, workspace, seen } = await visionServer(true);
    const s = await client.openSession({ workspace });
    expect(s.supportsVision).toBe(true);
    const box = inbox();
    const stream = await client.connect(s.id, box.push);
    stream.send({ type: "prompt", text: "what is this?", images: [{ mediaType: "image/png", data: png, name: "a.png" }] });
    const start = (await box.wait((m) => m.type === "turn_start")) as Extract<ServerMessage, { type: "turn_start" }>;
    await box.wait(turnEnd);
    expect(seen[0].images[0].data).toBe(png);
    const ref = start.images![0]!.ref!;
    expect(start.images![0]).toEqual({ mediaType: "image/png", ref, name: "a.png" });
    // History carries the reference only.
    const detail = await client.getSession(s.id);
    expect(detail.messages.find((m) => m.role === "user")).toMatchObject({ images: [{ ref }] });
    const res = await fetch(`${server.url}/api/blobs/${ref}`, { headers: { authorization: "Bearer secret" } });
    expect(res.headers.get("content-type")).toBe("image/png");
    expect(Buffer.from(await res.arrayBuffer()).toString("base64")).toBe(png);
    expect((await fetch(`${server.url}/api/blobs/${ref}`)).status).toBe(401);
    stream.close();
  });

  it("go when the last conversation using them is deleted; deleting tells whoever is watching", async () => {
    const { server, client, workspace } = await visionServer(true);
    const send = async () => {
      const s = await client.openSession({ workspace });
      const box = inbox();
      const stream = await client.connect(s.id, box.push);
      stream.send({ type: "prompt", text: "what is this?", images: [{ mediaType: "image/png", data: png }] });
      const start = (await box.wait((m) => m.type === "turn_start")) as Extract<ServerMessage, { type: "turn_start" }>;
      await box.wait(turnEnd);
      return { id: s.id, box, stream, ref: start.images![0]!.ref! };
    };
    const a = await send();
    const b = await send();
    expect(b.ref).toBe(a.ref);
    const blob = () => fetch(`${server.url}/api/blobs/${a.ref}`, { headers: { authorization: "Bearer secret" } }).then((r) => r.status);
    const del = (id: string) => fetch(`${server.url}/api/sessions/${id}`, { method: "DELETE", headers: { authorization: "Bearer secret" } });

    expect((await (await del(a.id)).json()).deleted).toBe(true);
    await a.box.wait((m) => m.type === "deleted");
    expect((await client.listSessions()).sessions.map((s) => s.id)).toEqual([b.id]);
    expect((await fetch(`${server.url}/api/sessions/${a.id}`, { headers: { authorization: "Bearer secret" } })).status).toBe(404);
    expect(await blob()).toBe(200); // the other conversation still uses it

    await del(b.id);
    expect(await blob()).toBe(404);
    expect((await del(b.id)).status).toBe(404);
    a.stream.close();
    b.stream.close();
  });

  it("are refused for a model that can't see", async () => {
    const { client, workspace, seen } = await visionServer(false);
    const s = await client.openSession({ workspace });
    const box = inbox();
    const stream = await client.connect(s.id, box.push);
    stream.send({ type: "prompt", text: "look", images: [{ mediaType: "image/png", data: png }] });
    expect(await box.wait((m) => m.type === "error")).toMatchObject({ message: expect.stringContaining("can't see images") });
    expect(seen).toEqual([]);
    stream.close();
  });
});

describe("workspace files", () => {
  it("serves documents from the workspace and nothing outside it", async () => {
    const { server, client, workspace, dir } = await setup([]);
    const s = await client.openSession({ workspace });
    await fs.writeFile(path.join(workspace, "r.pdf"), "%PDF-1.4");
    await fs.writeFile(path.join(dir, "secret.pdf"), "nope");
    await fs.symlink(path.join(dir, "secret.pdf"), path.join(workspace, "link.pdf"));
    const get = (p: string, extra = "") => fetch(`${server.url}/api/sessions/${s.id}/file?path=${encodeURIComponent(p)}${extra}`, { headers: { authorization: "Bearer secret" } });
    const ok = await get("r.pdf");
    expect(ok.status).toBe(200);
    expect(ok.headers.get("content-type")).toBe("application/pdf");
    expect(ok.headers.get("content-disposition")).toContain("inline");
    expect((await get("r.pdf", "&download=1")).headers.get("content-disposition")).toContain("attachment");
    expect((await get("../secret.pdf")).status).toBe(403);
    expect((await get("link.pdf")).status).toBe(403);
    expect((await get("missing.pdf")).status).toBe(404);
    expect((await get("main.ts")).status).toBe(400);
  });
});

describe("scheduled tasks", () => {
  it("run in their own conversation with only reading tools, decline what would ask, and record the result", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "athena-task-"));
    const workspace = path.join(dir, "ws");
    await fs.mkdir(workspace);
    const offered: string[][] = [];
    const rounds: StreamEvent[][] = [
      [call("w", "write", { path: "x.txt", content: "no" }), { type: "done", stopReason: "tool_calls" }],
      [call("b", "bash", { command: "touch made.txt" }), { type: "done", stopReason: "tool_calls" }],
      [{ type: "text", text: "Checked the news: all quiet." }, { type: "done", stopReason: "end" }],
    ];
    const provider: Provider = {
      id: "fake",
      async *chat(req) {
        offered.push((req.tools ?? []).map((t) => t.name));
        for (const ev of rounds.shift() ?? end("(done)")) yield ev;
      },
      async listModels() {
        return [];
      },
    };
    const server = await startServer({
      config: { providers: { ollama: { type: "ollama" } }, defaultModel: "ollama:fake", defaultMode: "full-auto" },
      port: 0, token: "secret", dbPath: path.join(dir, "a.db"), schedulerIntervalMs: 50,
      factory: (o) => createAgent({ ...o, provider, snapshots: false }),
    });
    closers.push(server.close);
    const h = { authorization: "Bearer secret", "content-type": "application/json" };
    const res = await fetch(`${server.url}/api/tasks`, {
      method: "POST", headers: h,
      body: JSON.stringify({ title: "News", prompt: "Check the news", workspace, schedule: { kind: "once", at: Date.now() } }),
    });
    const task = (await res.json()) as { id: string; scheduleText: string };
    expect(task.scheduleText).toMatch(/^once/);
    let t: any;
    for (let i = 0; i < 100; i++) {
      t = ((await (await fetch(`${server.url}/api/tasks`, { headers: h })).json()) as { tasks: any[] }).tasks[0];
      if (t.lastResult) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(t.lastResult).toEqual({ ok: true, summary: "Checked the news: all quiet." });
    expect(t.active).toBe(false);
    // Only reading tools were offered; no writing and no scheduling more tasks.
    expect(offered[0]).toContain("read");
    expect(offered[0]).toContain("bash");
    expect(offered[0]).not.toContain("write");
    expect(offered[0]).not.toContain("schedule");
    // The write was refused, and the command was declined even though the session default is full-auto.
    await expect(fs.stat(path.join(workspace, "x.txt"))).rejects.toThrow();
    await expect(fs.stat(path.join(workspace, "made.txt"))).rejects.toThrow();
    const client = new AthenaClient(server.url, "secret");
    const convo = await client.getSession(t.sessionId);
    expect(convo.title).toBe("⏱ News");
    expect(convo.messages.find((m) => m.role === "user")?.content).toContain("Check the news");
  });

  it("can be set up from chat with the schedule tool", async () => {
    const { client, workspace, server } = await setup([
      [call("s", "schedule", { prompt: "Water the plants reminder", daily_at: "08:00", days: ["sat", "sun"] }), { type: "done", stopReason: "tool_calls" }],
      end("Scheduled."),
    ]);
    const s = await client.openSession({ workspace, mode: "full-auto" });
    const box = inbox();
    const stream = await client.connect(s.id, box.push);
    stream.send({ type: "prompt", text: "remind me on weekends" });
    const done = (await box.wait((m) => m.type === "event" && m.event.type === "tool_end")) as any;
    expect(done.event.result.content).toContain("weekends at 08:00");
    await box.wait(turnEnd);
    const list = (await (await fetch(`${server.url}/api/tasks`, { headers: { authorization: "Bearer secret" } })).json()) as { tasks: any[] };
    expect(list.tasks[0]).toMatchObject({ workspace, schedule: { kind: "daily", time: "08:00", days: [0, 6] }, powers: { edit: false, commands: false, mcp: false } });
    stream.close();
  });
});

describe("memory", () => {
  it("conversations on this computer share the owner's memory, and the API edits it", async () => {
    const { server, client, workspace, dbPath } = await setup([
      [call("m", "memory", { about: "project", text: "Deploys with fly.io." }), { type: "done", stopReason: "tool_calls" }],
      end("Noted."),
    ]);
    const { Accounts, newTotpSecret } = await import("../src/index.ts");
    const owner = await new Accounts(dbPath).create("me", "a long enough password here", newTotpSecret(), "owner");
    const s = await client.openSession({ workspace });
    const box = inbox();
    const stream = await client.connect(s.id, box.push);
    stream.send({ type: "prompt", text: "we deploy with fly" });
    await box.wait(turnEnd);
    stream.close();
    const h = { authorization: "Bearer secret", "content-type": "application/json" };
    const list = (await (await fetch(`${server.url}/api/memories`, { headers: h })).json()) as { memories: any[] };
    expect(list.memories).toMatchObject([{ accountId: owner.id, scope: "project", workspace, text: "Deploys with fly.io." }]);
    const id = list.memories[0].id;
    expect(await (await fetch(`${server.url}/api/memories/${id}`, { method: "PATCH", headers: h, body: JSON.stringify({ text: "Deploys with fly.io (staging first)." }) })).json()).toMatchObject({ text: "Deploys with fly.io (staging first)." });
    expect((await fetch(`${server.url}/api/memories`, { method: "POST", headers: h, body: JSON.stringify({ scope: "user", text: "Name is Sam." }) })).status).toBe(200);
    expect(await (await fetch(`${server.url}/api/memories/${id}`, { method: "DELETE", headers: h })).json()).toEqual({ deleted: true });
    expect(((await (await fetch(`${server.url}/api/memories`, { headers: h })).json()) as { memories: any[] }).memories.map((m) => m.text)).toEqual(["Name is Sam."]);
  });
});

describe("notes", () => {
  it("are per account, shared view or edit, conflict-checked, and carry files", async () => {
    const { server, dbPath } = await setup([]);
    const { Accounts, newTotpSecret, totpCode } = await import("../src/index.ts");
    const acc = new Accounts(dbPath);
    const login = async (name: string) => {
      const secret = newTotpSecret();
      await acc.create(name, "violet harbor lanterns drift", secret, name === "ann" ? "owner" : "member");
      const r = await fetch(`${server.url}/api/login`, { method: "POST", headers: { "content-type": "application/json", "x-athena-csrf": "1" }, body: JSON.stringify({ username: name, password: "violet harbor lanterns drift", code: totpCode(secret) }) });
      const cookie = r.headers.get("set-cookie")!.split(";")[0]!;
      return (method: string, url: string, body?: unknown, raw?: { data: Buffer; type: string; name: string }) =>
        fetch(`${server.url}${url}`, {
          method,
          headers: { cookie, "x-athena-csrf": "1", "content-type": raw ? raw.type : "application/json", ...(raw ? { "x-file-name": raw.name } : {}) },
          body: raw ? new Uint8Array(raw.data) : body === undefined ? undefined : JSON.stringify(body),
        });
    };
    const ann = await login("ann");
    const ben = await login("ben");
    const note = (await (await ann("POST", "/api/notes", { title: "Plans", html: "<p>Hi</p>" })).json()) as { id: string; version: number };
    expect(((await (await ben("GET", "/api/notes")).json()) as { notes: unknown[] }).notes).toEqual([]);
    expect((await ben("GET", `/api/notes/${note.id}`)).status).toBe(404);
    expect(((await (await ann("GET", "/api/accounts")).json()) as { accounts: { username: string }[] }).accounts.map((a) => a.username)).toEqual(["ben"]);
    await ann("PUT", `/api/notes/${note.id}/shares`, { shares: [{ username: "ben", canEdit: false }] });
    expect(((await (await ben("GET", "/api/notes")).json()) as { notes: any[] }).notes[0]).toMatchObject({ title: "Plans", access: "view", owner: "ann" });
    expect((await ben("PATCH", `/api/notes/${note.id}`, { html: "<p>x</p>", baseVersion: 1 })).status).toBe(403);
    await ann("PUT", `/api/notes/${note.id}/shares`, { shares: [{ username: "ben", canEdit: true }] });
    expect((await ben("PATCH", `/api/notes/${note.id}`, { html: "<p>Ben was here</p>", baseVersion: 1 })).status).toBe(200);
    const clash = await ann("PATCH", `/api/notes/${note.id}`, { html: "<p>Ann's stale copy</p>", baseVersion: 1 });
    expect(clash.status).toBe(409);
    expect(((await clash.json()) as any).current).toMatchObject({ html: "<p>Ben was here</p>", updatedByName: "ben" });
    expect((await ben("DELETE", `/api/notes/${note.id}`)).status).toBe(403);
    const png = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
    const up = (await (await ann("POST", "/api/note-files", undefined, { data: png, type: "image/png", name: "pic.png" })).json()) as { url: string };
    const got = await ben("GET", up.url);
    expect(got.headers.get("content-type")).toBe("image/png");
    const doc = (await (await ann("POST", "/api/note-files", undefined, { data: Buffer.from("<script>x</script>"), type: "text/html", name: "evil.html" })).json()) as { url: string };
    const served = await ann("GET", doc.url);
    expect(served.headers.get("content-type")).toBe("application/octet-stream");
    expect(served.headers.get("content-disposition")).toContain("attachment");
    expect((await ann("DELETE", `/api/notes/${note.id}`)).status).toBe(200);
  });
});

describe("settings", () => {
  it("keep server settings to the owner behind a password check, never show keys, and apply personal choices", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "athena-settings-"));
    const workspace = path.join(dir, "ws");
    await fs.mkdir(workspace);
    const configPath = path.join(dir, "config.json");
    await fs.writeFile(configPath, JSON.stringify({ defaultModel: "ollama:fake", providers: { ollama: { type: "ollama" }, anthropic: { type: "anthropic", apiKey: "sk-old-1111" } } }));
    const { loadConfig } = await import("@athena/core");
    const config = await loadConfig(configPath);
    const models: string[] = [];
    const server = await startServer({
      config, configPath, userDir: dir, port: 0, token: "secret", dbPath: path.join(dir, "a.db"),
      factory: (o) => (models.push(o.model), createAgent({ ...o, provider: fakeProvider([]), snapshots: false })),
    });
    closers.push(server.close);
    const { Accounts, newTotpSecret, totpCode } = await import("../src/index.ts");
    const acc = new Accounts(path.join(dir, "a.db"));
    const login = async (name: string, role: "owner" | "member") => {
      const secret = newTotpSecret();
      await acc.create(name, "violet harbor lanterns drift", secret, role);
      const r = await fetch(`${server.url}/api/login`, { method: "POST", headers: { "content-type": "application/json", "x-athena-csrf": "1" }, body: JSON.stringify({ username: name, password: "violet harbor lanterns drift", code: totpCode(secret) }) });
      const cookie = r.headers.get("set-cookie")!.split(";")[0]!;
      return (method: string, url: string, body?: unknown, extra: Record<string, string> = {}) =>
        fetch(`${server.url}${url}`, { method, headers: { cookie, "x-athena-csrf": "1", "content-type": "application/json", ...extra }, body: body === undefined ? undefined : JSON.stringify(body) });
    };
    const ann = await login("ann", "owner");
    const ben = await login("ben", "member");

    const view = (await (await ann("GET", "/api/settings")).json()) as any;
    expect(view.server.providers.anthropic.apiKey).toEqual({ set: true, last4: "1111" });
    expect(JSON.stringify(view)).not.toContain("sk-old");
    expect(((await (await ben("GET", "/api/settings")).json()) as any).server).toBeUndefined();
    expect((await ben("PATCH", "/api/settings/server", { defaultModel: "ollama:x" })).status).toBe(403);

    // Needs the password first.
    expect((await ann("PATCH", "/api/settings/server", { defaultModel: "ollama:other" })).status).toBe(401);
    expect((await ann("POST", "/api/settings/confirm", { password: "wrong" })).status).toBe(403);
    expect((await ann("POST", "/api/settings/confirm", { password: "violet harbor lanterns drift" })).status).toBe(200);
    expect((await ann("PATCH", "/api/settings/server", { defaultModel: "ollama:other" })).status).toBe(200);
    // Keys only over HTTPS or from this computer: a request relayed from elsewhere is refused.
    const relayed = await ann("PATCH", "/api/settings/server", { providers: { anthropic: { apiKey: "sk-new-2222" } } }, { "x-forwarded-for": "203.0.113.9" });
    expect(relayed.status).toBe(400);
    expect((await ann("PATCH", "/api/settings/server", { providers: { anthropic: { apiKey: "sk-new-2222" } } })).status).toBe(200);
    const file = JSON.parse(await fs.readFile(configPath, "utf8"));
    expect(file.providers.anthropic.apiKey).toBe("sk-new-2222");
    expect(file.providers.ollama).toEqual({ type: "ollama" }); // the engines already there stay as they were
    expect((await fs.stat(configPath)).mode & 0o777).toBe(0o600);
    expect(config.defaultModel).toBe("ollama:other"); // the live config follows

    // Personal: Ben's own default model and mode for new conversations.
    expect((await ben("PATCH", "/api/settings/personal", { defaultModel: "ollama:bens", defaultMode: "plan" })).status).toBe(200);
    const s = (await (await ben("POST", "/api/sessions", { workspace })).json()) as any;
    expect(s.mode).toBe("plan");
    expect(models.at(-1)).toBe("ollama:bens");
    expect((await ben("PATCH", "/api/settings/personal", { theme: "x" })).status).toBe(400);

    // Accounts: the owner adds one (with a 2FA QR) and removes it.
    const made = (await (await ann("POST", "/api/settings/accounts", { username: "cara", password: "quiet amber orchard bells" })).json()) as any;
    expect(made.qr).toContain("<svg");
    expect(made.uri).toMatch(/^otpauth:\/\/totp\//);
    expect((await ann("DELETE", `/api/settings/accounts/${made.account.id}`)).status).toBe(200);

    // Network: links fall back to this computer's address; restarting needs the service.
    const net = ((await (await ann("GET", "/api/settings")).json()) as any).network;
    expect(net.localAddress).toMatch(/^http:\/\/[\d.]+:\d+$/);
    expect(net.canRestart).toBe(false);
    expect((await ann("POST", "/api/settings/restart")).status).toBe(400);
    expect((await ann("PATCH", "/api/settings/server", { server: { publicOrigin: "https://athena.example.com" } })).status).toBe(200);
    expect(config.server?.publicOrigin).toBe("https://athena.example.com");

    // A skill written from settings, then switched off.
    expect((await ann("PUT", "/api/settings/skills/release", { text: "---\nname: release\ndescription: How we release\n---\nSteps." })).status).toBe(200);
    expect(await fs.readFile(path.join(dir, "skills/release/SKILL.md"), "utf8")).toContain("How we release");
    const listed = (await (await ann("GET", "/api/settings")).json()) as any;
    expect(listed.skills.find((x: any) => x.name === "release")).toMatchObject({ scope: "user", enabled: true });
  });
});

describe("remote control", () => {
  it("terminal conversations are watched from the website; athena rc lets it drive them until the terminal closes", async () => {
    const { LiveSession } = await import("../src/sessions.ts");
    LiveSession.END_GRACE_MS = 50;
    const { server, client, workspace, dbPath } = await setup([end("Hi from the terminal."), end("Hi from the phone."), end("Back.")]);
    const { Accounts, newTotpSecret, totpCode } = await import("../src/index.ts");
    const secret = newTotpSecret();
    await new Accounts(dbPath).create("me", "violet harbor lanterns drift", secret, "owner");
    const r = await fetch(`${server.url}/api/login`, { method: "POST", headers: { "content-type": "application/json", "x-athena-csrf": "1" }, body: JSON.stringify({ username: "me", password: "violet harbor lanterns drift", code: totpCode(secret) }) });
    const cookie = r.headers.get("set-cookie")!.split(";")[0]!;
    const { WebSocket } = await import("ws");
    const web = (id: string) =>
      new Promise<{ msgs: ServerMessage[]; send: (m: unknown) => void; close: () => void }>((resolve) => {
        const ws = new WebSocket(`${server.url.replace("http", "ws")}/api/sessions/${id}/stream`, { headers: { cookie, origin: server.url } });
        const msgs: ServerMessage[] = [];
        ws.on("message", (raw) => msgs.push(JSON.parse(String(raw))));
        ws.on("open", () => resolve({ msgs, send: (m) => ws.send(JSON.stringify(m)), close: () => ws.close() }));
      });
    const until = async (pred: () => boolean) => {
      for (let i = 0; i < 100 && !pred(); i++) await new Promise((res) => setTimeout(res, 20));
      expect(pred()).toBe(true);
    };

    // An ordinary terminal conversation: the website watches, and can't send.
    const s = await client.openSession({ workspace, control: "terminal" });
    expect(s.control).toBe("terminal");
    const term = inbox();
    const stream = await client.connect(s.id, term.push);
    const phone = await web(s.id);
    stream.send({ type: "prompt", text: "hello from the terminal" });
    await term.wait(turnEnd);
    await until(() => phone.msgs.some((m) => m.type === "turn_start" && m.text === "hello from the terminal"));
    phone.send({ type: "prompt", text: "can I?" });
    await until(() => phone.msgs.some((m) => m.type === "error" && /running in a terminal/.test(m.message)));
    expect((await fetch(`${server.url}/api/sessions/${s.id}`, { method: "PATCH", headers: { cookie, "x-athena-csrf": "1", "content-type": "application/json" }, body: JSON.stringify({ mode: "plan" }) })).status).toBe(409);

    // athena rc / rc on: now the website can drive it, and the terminal sees what was sent.
    stream.send({ type: "remote_control", on: true });
    await until(() => phone.msgs.some((m) => m.type === "control" && m.control === "remote"));
    phone.send({ type: "prompt", text: "hello from the phone" });
    await term.wait((m) => m.type === "turn_start" && m.text === "hello from the phone");
    await term.wait((m) => turnEnd(m) && term.msgs.filter(turnEnd).length === 2);
    expect(((await (await fetch(`${server.url}/api/sessions`, { headers: { cookie } })).json()) as { sessions: any[] }).sessions[0].control).toBe("remote");

    // The terminal closes: remote control ends, and the website can only watch.
    stream.close();
    await until(() => phone.msgs.some((m) => m.type === "control" && m.control === "ended"));
    phone.send({ type: "prompt", text: "still there?" });
    await until(() => phone.msgs.some((m) => m.type === "error" && /Remote control ended/.test(m.message)));

    // athena -c in that folder takes it back.
    const again = await client.openSession({ workspace, resume: s.id, control: "terminal" });
    expect(again.control).toBe("terminal");
    phone.close();

    // Started on the website: always the website's.
    const w = (await (await fetch(`${server.url}/api/sessions`, { method: "POST", headers: { cookie, "x-athena-csrf": "1", "content-type": "application/json" }, body: JSON.stringify({ workspace }) })).json()) as { control: string };
    expect(w.control).toBe("web");
  }, 20_000);
});

describe("athena-connect", () => {
  it("pairs a computer, gives Athena its folder through the connector, and ends when it disconnects", async () => {
    const { LiveSession } = await import("../src/sessions.ts");
    LiveSession.END_GRACE_MS = 50;
    const { server, dbPath } = await setup([
      [call("r", "read", { path: "notes.txt" }), { type: "done", stopReason: "tool_calls" }],
      [call("w", "edit", { path: "notes.txt", old_text: "draft", new_text: "final" }), { type: "done", stopReason: "tool_calls" }],
      end("Updated notes.txt."),
    ]);
    const { Accounts, newTotpSecret, totpCode } = await import("../src/index.ts");
    const secret = newTotpSecret();
    await new Accounts(dbPath).create("me", "violet harbor lanterns drift", secret, "owner");

    // Wrong code: no key.
    const bad = await fetch(`${server.url}/api/connect/pair`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username: "me", password: "violet harbor lanterns drift", code: "000000", machine: "work-pc" }) });
    expect(bad.status).toBe(401);
    const pair = (await (await fetch(`${server.url}/api/connect/pair`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username: "me", password: "violet harbor lanterns drift", code: totpCode(secret), machine: "work-pc" }) })).json()) as { key: string; device: { id: string } };
    expect(pair.key).toMatch(/^ac_/);

    // The stand-in connector: an in-memory folder.
    const files = new Map([["notes.txt", { text: "a draft\n", mtime: 1 }]]);
    const { WebSocket } = await import("ws");
    const ws = new WebSocket(`${server.url.replace("http", "ws")}/api/connect`, { headers: { authorization: `Bearer ${pair.key}` } });
    const got: any[] = [];
    let clock = 1;
    ws.on("message", (raw) => {
      const m = JSON.parse(String(raw));
      got.push(m);
      // The connector's terminal answers permission questions (here: always yes).
      if (m.type === "session" && m.msg.type === "question") ws.send(JSON.stringify({ type: "client", msg: { type: "answer", id: m.msg.question.id, allow: true } }));
      if (m.type !== "request") return;
      const reply = (result: unknown) => ws.send(JSON.stringify({ type: "response", id: m.id, ok: true, result }));
      const refuse = (error: string) => ws.send(JSON.stringify({ type: "response", id: m.id, ok: false, error }));
      const f = files.get(m.args.path);
      if (m.op === "read") return f ? reply({ path: m.args.path, text: f.text, binary: false, size: f.text.length, mtime: f.mtime }) : refuse(`No file at ${m.args.path}.`);
      if (m.op === "write") return (files.set(m.args.path, { text: m.args.text, mtime: ++clock }), reply({ path: m.args.path, mtime: clock }));
      refuse("not in this test");
    });
    await new Promise((r) => ws.once("open", r));
    ws.send(JSON.stringify({ type: "hello", info: { machine: "work-pc", os: "linux", shell: "bash", folder: "/home/sam/notes", commands: true, version: "0.1.0" } }));
    const until = async (pred: () => boolean) => {
      for (let i = 0; i < 150 && !pred(); i++) await new Promise((res) => setTimeout(res, 20));
      expect(pred()).toBe(true);
    };
    await until(() => got.some((m) => m.type === "ready"));
    const ready = got.find((m) => m.type === "ready");
    expect(ready.session.url).toMatch(new RegExp(`/s/${ready.session.id}$`));

    // The terminal types a message; Athena works on the folder through the connector.
    ws.send(JSON.stringify({ type: "client", msg: { type: "prompt", text: "make the notes final" } }));
    await until(() => got.some((m) => m.type === "session" && m.msg.type === "event" && m.msg.event.type === "turn_end"));
    expect(files.get("notes.txt")!.text).toBe("a final\n");
    expect(got.some((m) => m.type === "session" && m.msg.type === "event" && m.msg.event.type === "text" && /Updated notes/.test(m.msg.event.text))).toBe(true);
    const token = { authorization: "Bearer secret" };
    const list = (await (await fetch(`${server.url}/api/sessions`, { headers: token })).json()) as { sessions: any[] };
    expect(list.sessions.find((s) => s.id === ready.session.id)).toMatchObject({ control: "remote", workspace: "remote:work-pc:/home/sam/notes" });

    // Settings show the computer, connected with that folder right now.
    const devices = (await (await fetch(`${server.url}/api/settings/devices`, { headers: token })).json()) as { devices: any[] };
    expect(devices.devices).toEqual([expect.objectContaining({ id: pair.device.id, name: "work-pc", connected: [{ folder: "/home/sam/notes", session: ready.session.id }] })]);

    // The connector goes away: remote control ends, and the conversation can't reach the folder any more.
    ws.close();
    await until(() => (list.sessions = []) && true);
    for (let i = 0; i < 50; i++) {
      const s = (await (await fetch(`${server.url}/api/sessions/${ready.session.id}`, { headers: token })).json()) as { control: string };
      if (s.control === "ended") break;
      await new Promise((res) => setTimeout(res, 20));
    }
    expect(((await (await fetch(`${server.url}/api/sessions/${ready.session.id}`, { headers: token })).json()) as { control: string }).control).toBe("ended");

    // Removing the computer in settings ends its open connection, saying why, and its key stops working.
    const ws2 = new WebSocket(`${server.url.replace("http", "ws")}/api/connect`, { headers: { authorization: `Bearer ${pair.key}` } });
    const got2: any[] = [];
    let closed2 = false;
    ws2.on("message", (raw) => {
      const m = JSON.parse(String(raw));
      got2.push(m);
      if (m.type === "request") ws2.send(JSON.stringify({ type: "response", id: m.id, ok: false, error: `No file at ${m.args.path}.` }));
    });
    ws2.on("close", () => (closed2 = true));
    await new Promise((r) => ws2.once("open", r));
    ws2.send(JSON.stringify({ type: "hello", info: { machine: "work-pc", os: "linux", shell: "bash", folder: "/home/sam/other", commands: true, version: "0.1.0" } }));
    await until(() => got2.some((m) => m.type === "ready"));
    expect((await fetch(`${server.url}/api/settings/devices/${pair.device.id}`, { method: "DELETE", headers: token })).status).toBe(200);
    await until(() => closed2);
    expect(got2.find((m) => m.type === "refused")?.message).toMatch(/removed in Athena's settings/);
    expect(((await (await fetch(`${server.url}/api/settings/devices`, { headers: token })).json()) as { devices: any[] }).devices).toEqual([]);
    const again = new WebSocket(`${server.url.replace("http", "ws")}/api/connect`, { headers: { authorization: `Bearer ${pair.key}` } });
    const status = await new Promise<number>((res) => again.on("unexpected-response", (_q, r) => res(r.statusCode ?? 0)));
    expect(status).toBe(401);
  }, 20_000);
});
