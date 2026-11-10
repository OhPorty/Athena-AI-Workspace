// Screenshots of the web app for UI work, with no model and no real data: a
// throwaway database, a demo login, a fake model, and Chromium's headless shell
// driven over the DevTools protocol.
//
//   npx tsx packages/cli/dev/screenshot.ts <out-dir> [setup-module]
//
// The optional setup module exports `default async (api) => [{ name, path, width, height, run? }]`:
// it can create data through `api` (a fetch that is logged in) and list the
// pages to capture; `run` is JavaScript evaluated in the page before the shot.

import { mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { createAgent, type Provider } from "@athena/core";
import { Accounts, newTotpSecret, startServer, totpCode } from "@athena/server";
import WebSocket from "ws";

export interface Shot {
  name: string;
  path: string;
  width?: number;
  height?: number;
  dark?: boolean;
  run?: string;
}
export type Api = (method: string, url: string, body?: unknown) => Promise<any>;

const [outDir = ".", setupModule] = process.argv.slice(2);
const dir = mkdtempSync(path.join(os.tmpdir(), "athena-shot-"));
const dbPath = path.join(dir, "athena.db");

const fake: Provider = {
  id: "fake",
  async *chat() {
    yield { type: "text", text: "Done." };
    yield { type: "done", stopReason: "end" };
  },
  async listModels() {
    return [];
  },
};

// A demo config file, so the settings page never shows (or changes) the real one.
const configPath = path.join(dir, "config.json");
writeFileSync(configPath, JSON.stringify({ defaultModel: "ollama:qwen3.5:4b", subagentModel: "ollama:hf.co/XHToken/Spark-X2.6-1.7B-GGUF:Q4_K_M", search: { url: "http://192.168.1.125:4444/api" }, providers: { anthropic: { type: "anthropic", apiKey: "sk-ant-demo-7f3a" }, strata: { type: "openai-compat", baseUrl: "http://192.168.1.20:8080/v1" } }, mcpServers: { github: { command: "npx", args: ["-y", "github-mcp"], env: { GITHUB_TOKEN: "ghp_demo" } } }, hooks: { after_tool: [{ match: "write|edit", command: "npx prettier --write ." }] } }));
const server = await startServer({
  configPath,
  userDir: dir,
  config: { providers: { ollama: { type: "ollama" } }, defaultModel: "ollama:qwen3.5:4b" },
  port: 0,
  token: "dev",
  dbPath,
  factory: (o) => createAgent({ ...o, provider: fake, snapshots: false }),
});
const secret = newTotpSecret();
await new Accounts(dbPath).create("demo", "teal and gold harbor lights", secret, "owner");
const login = await fetch(`${server.url}/api/login`, {
  method: "POST",
  headers: { "content-type": "application/json", "x-athena-csrf": "1", origin: server.url },
  body: JSON.stringify({ username: "demo", password: "teal and gold harbor lights", code: totpCode(secret) }),
});
const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
const api: Api = async (method, url, body) => {
  const res = await fetch(`${server.url}${url}`, {
    method,
    headers: { cookie, "content-type": "application/json", "x-athena-csrf": "1", origin: server.url },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return res.json();
};

const shots: Shot[] = setupModule
  ? await (await import(path.resolve(setupModule))).default(api, { workspace: dir })
  : [{ name: "home", path: "/", width: 1280, height: 860 }];

// Chromium's headless shell, from Playwright's cache.
const cache = path.join(os.homedir(), ".cache/ms-playwright");
const shell = readdirSync(cache).filter((d) => d.startsWith("chromium_headless_shell")).sort().at(-1);
if (!shell) throw new Error("No chromium_headless_shell in ~/.cache/ms-playwright.");
const bin = path.join(cache, shell, "chrome-headless-shell-linux64/chrome-headless-shell");
const chrome = spawn(bin, ["--remote-debugging-port=0", "--no-sandbox", `--user-data-dir=${path.join(dir, "chrome")}`, "about:blank"], { stdio: ["ignore", "ignore", "pipe"] });
const wsUrl = await new Promise<string>((resolve) => {
  chrome.stderr.on("data", (d: Buffer) => {
    const m = d.toString().match(/ws:\/\/\S+/);
    if (m) resolve(m[0]);
  });
});
const targets = (await (await fetch(wsUrl.replace("ws://", "http://").replace(/\/devtools\/browser\/.*/, "/json"))).json()) as { type: string; webSocketDebuggerUrl: string }[];
const page = new WebSocket(targets.find((t) => t.type === "page")!.webSocketDebuggerUrl);
await new Promise((r) => page.once("open", r));
let seq = 0;
const pending = new Map<number, (v: any) => void>();
page.on("message", (raw) => {
  const m = JSON.parse(String(raw));
  if (m.id && pending.has(m.id)) pending.get(m.id)!(m.result ?? m.error);
});
const cdp = (method: string, params: Record<string, unknown> = {}) =>
  new Promise<any>((resolve) => {
    const id = ++seq;
    pending.set(id, resolve);
    page.send(JSON.stringify({ id, method, params }));
  });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const [name, value] = cookie.split("=") as [string, string];
await cdp("Network.enable");
await cdp("Network.setCookie", { name, value, url: server.url });
for (const s of shots) {
  await cdp("Emulation.setDeviceMetricsOverride", { width: s.width ?? 1280, height: s.height ?? 860, deviceScaleFactor: 1, mobile: (s.width ?? 1280) < 700 });
  await cdp("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: s.dark ? "dark" : "light" }] });
  await cdp("Page.navigate", { url: `${server.url}${s.path}` });
  await sleep(1200);
  if (s.run) {
    await cdp("Runtime.evaluate", { expression: s.run, awaitPromise: true });
    await sleep(600);
  }
  const shot = await cdp("Page.captureScreenshot", { format: "png" });
  const file = path.join(outDir, `${s.name}.png`);
  writeFileSync(file, Buffer.from(shot.data, "base64"));
  console.log(file);
}
page.close();
chrome.kill();
await server.close();
process.exit(0);
