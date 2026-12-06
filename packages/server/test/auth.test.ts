import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { createAgent, type Provider } from "@athena/core";
import { base32Encode, totpCode, verifyTotp } from "../src/totp.ts";
import { checkPassword, newTotpSecret, startServer } from "../src/index.ts";

describe("TOTP", () => {
  it("matches the RFC 6238 test vector", () => {
    const secret = base32Encode(Buffer.from("12345678901234567890"));
    expect(totpCode(secret, 59_000)).toBe("287082");
    expect(totpCode(secret, 1111111109_000)).toBe("081804");
    expect(verifyTotp(secret, "287082", 59_000)).toBeGreaterThanOrEqual(0);
    expect(verifyTotp(secret, "287082", 59_000 + 30_000)).toBeGreaterThanOrEqual(0); // one step of drift
    expect(verifyTotp(secret, "287082", 59_000 + 120_000)).toBe(-1);
    expect(verifyTotp(secret, "abc", 59_000)).toBe(-1);
  });
});

describe("passwords", () => {
  it("rejects weak ones with a reason", () => {
    expect(checkPassword("short", "ada")).toMatchObject({ ok: false, reason: "Use at least 12 characters." });
    expect(checkPassword("ada-is-my-name-123", "ada")).toMatchObject({ ok: false });
    expect(checkPassword("aaaaaaaaaaaaaaa", "x")).toMatchObject({ ok: false });
    expect(checkPassword("correct horse battery", "ada")).toEqual({ ok: true });
  });
});

const fake: Provider = {
  id: "fake",
  async *chat() {
    yield { type: "text", text: "hi" };
    yield { type: "done", stopReason: "end" };
  },
  async listModels() {
    return [];
  },
};

let closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const c of closers) await c();
  closers = [];
});

async function setup() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "athena-auth-"));
  const workspace = path.join(dir, "ws");
  const webDir = path.join(dir, "web");
  await fs.mkdir(workspace);
  await fs.mkdir(path.join(webDir, "assets"), { recursive: true });
  await fs.writeFile(path.join(webDir, "index.html"), "<!doctype html><title>Athena</title>");
  await fs.writeFile(path.join(webDir, "assets", "app.js"), "console.log(1)");
  await fs.writeFile(path.join(dir, "secret.txt"), "nope");
  const server = await startServer({
    config: { providers: { ollama: { type: "ollama" } }, defaultModel: "ollama:fake" },
    port: 0, token: "local-token", dbPath: path.join(dir, "a.db"), webDir,
    factory: (o) => createAgent({ ...o, provider: fake, snapshots: false }),
  });
  closers.push(server.close);
  const secret = newTotpSecret();
  await server.accounts.create("ada", "correct horse battery", secret, "owner");
  const login = (code = totpCode(secret), password = "correct horse battery") =>
    fetch(`${server.url}/api/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username: "ada", password, code }) });
  return { server, secret, login, workspace, dir };
}

const cookieOf = (res: Response) => res.headers.get("set-cookie")!.split(";")[0]!;

describe("browser logins", () => {
  it("logs in with password + code, and a code can't be reused", async () => {
    const { server, login, secret } = await setup();
    expect((await fetch(`${server.url}/api/me`)).status).toBe(401);
    // The same code string both times: computing it again could land in the next 30-second window.
    const code = totpCode(secret);
    const res = await login(code);
    expect(res.status).toBe(200);
    expect(res.headers.get("set-cookie")).toMatch(/HttpOnly; SameSite=Strict/);
    const me = await fetch(`${server.url}/api/me`, { headers: { cookie: cookieOf(res) } });
    expect(await me.json()).toMatchObject({ account: { username: "ada", role: "owner" }, via: "cookie" });
    expect((await login(code)).status).toBe(401); // same code again
  });

  it("refuses wrong passwords and codes, then locks out after repeated failures", async () => {
    const { login } = await setup();
    expect((await login("000000")).status).toBe(401);
    for (let i = 0; i < 4; i++) await login("000000", "wrong password here");
    const locked = await login();
    expect(locked.status).toBe(429);
    expect(locked.headers.get("retry-after")).toBeTruthy();
  });

  it("requires the anti-forgery header for changes made from a browser", async () => {
    const { server, login, workspace } = await setup();
    const cookie = cookieOf(await login());
    const body = JSON.stringify({ workspace });
    const without = await fetch(`${server.url}/api/sessions`, { method: "POST", headers: { cookie, "content-type": "application/json" }, body });
    expect(without.status).toBe(403);
    const withHeader = await fetch(`${server.url}/api/sessions`, { method: "POST", headers: { cookie, "content-type": "application/json", "x-athena-csrf": "1" }, body });
    expect(withHeader.status).toBe(200);
    // The local token needs no header (it isn't a browser).
    const local = await fetch(`${server.url}/api/sessions`, { method: "POST", headers: { authorization: "Bearer local-token", "content-type": "application/json" }, body });
    expect(local.status).toBe(200);
  });

  it("refuses live connections from another site", async () => {
    const { server, login, workspace } = await setup();
    const cookie = cookieOf(await login());
    const s = (await (await fetch(`${server.url}/api/sessions`, { method: "POST", headers: { cookie, "content-type": "application/json", "x-athena-csrf": "1" }, body: JSON.stringify({ workspace }) })).json()) as { id: string };
    const wsUrl = `${server.url.replace("http", "ws")}/api/sessions/${s.id}/stream`;
    const open = (origin: string) =>
      new Promise<string>((resolve) => {
        const ws = new WebSocket(wsUrl, { headers: { cookie, origin } });
        ws.on("open", () => (ws.close(), resolve("open")));
        ws.on("error", () => resolve("refused"));
      });
    expect(await open("https://evil.example")).toBe("refused");
    expect(await open(server.url)).toBe("open");
  });

  it("keeps each account's sessions to itself", async () => {
    const { server, login, workspace } = await setup();
    const ownerCookie = cookieOf(await login());
    const memberSecret = newTotpSecret();
    await server.accounts.create("bob", "another long passphrase", memberSecret, "member");
    const bobRes = await fetch(`${server.url}/api/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username: "bob", password: "another long passphrase", code: totpCode(memberSecret) }) });
    const bobCookie = cookieOf(bobRes);
    const post = (cookie: string) => fetch(`${server.url}/api/sessions`, { method: "POST", headers: { cookie, "content-type": "application/json", "x-athena-csrf": "1" }, body: JSON.stringify({ workspace }) });
    const adaSession = (await (await post(ownerCookie)).json()) as { id: string };
    await post(bobCookie);
    const list = async (cookie: string) => ((await (await fetch(`${server.url}/api/sessions`, { headers: { cookie } })).json()) as { sessions: { id: string }[] }).sessions;
    expect((await list(ownerCookie)).map((s) => s.id)).toContain(adaSession.id);
    expect((await list(bobCookie)).map((s) => s.id)).not.toContain(adaSession.id);
    expect((await fetch(`${server.url}/api/sessions/${adaSession.id}`, { headers: { cookie: bobCookie } })).status).toBe(404);
    expect((await fetch(`${server.url}/api/fs`, { headers: { cookie: bobCookie } })).status).toBe(403);
    expect((await fetch(`${server.url}/api/fs?path=${encodeURIComponent(workspace)}`, { headers: { cookie: ownerCookie } })).status).toBe(200);
  });

  it("logs out", async () => {
    const { server, login } = await setup();
    const cookie = cookieOf(await login());
    await fetch(`${server.url}/api/logout`, { method: "POST", headers: { cookie } });
    expect((await fetch(`${server.url}/api/me`, { headers: { cookie } })).status).toBe(401);
  });
});

describe("serving the web app", () => {
  it("serves files and app routes, never anything outside its folder", async () => {
    const { server } = await setup();
    const page = await fetch(`${server.url}/`);
    expect(await page.text()).toContain("<title>Athena</title>");
    expect(page.headers.get("content-security-policy")).toContain("default-src 'self'");
    expect(await (await fetch(`${server.url}/sessions/abc`)).text()).toContain("<title>Athena</title>");
    expect(await (await fetch(`${server.url}/assets/app.js`)).text()).toBe("console.log(1)");
    // An earlier build's file is missing, not the app: a page opened before an update can tell and reload.
    expect((await fetch(`${server.url}/assets/ResearchPage-old.js`)).status).toBe(404);
    const escape = await fetch(`${server.url}/%2e%2e/secret.txt`);
    expect(await escape.text()).not.toBe("nope");
  });
});
