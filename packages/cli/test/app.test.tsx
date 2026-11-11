import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import React from "react";
import { render } from "ink-testing-library";
import { afterEach, describe, expect, it } from "vitest";
import { createAgent, type Provider, type StreamEvent } from "@athena/core";
import { AthenaClient, startServer } from "@athena/server";
import { App } from "../src/app.tsx";

function fakeProvider(rounds: StreamEvent[][]): Provider {
  return {
    id: "fake",
    async *chat() {
      const round = rounds.shift() ?? [{ type: "text", text: "(script ended)" }, { type: "done", stopReason: "end" }];
      for (const ev of round) {
        await new Promise((r) => setTimeout(r, 5));
        yield ev;
      }
    },
    async listModels() {
      return [];
    },
  };
}

let closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const c of closers) await c();
  closers = [];
});

async function setup(rounds: StreamEvent[][], mode: "ask" | "full-auto" = "ask") {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "athena-tui-"));
  const workspace = path.join(dir, "ws");
  await fs.mkdir(workspace);
  const server = await startServer({
    config: { providers: { ollama: { type: "ollama" } }, defaultModel: "ollama:fake" },
    port: 0,
    token: "t",
    dbPath: path.join(dir, "a.db"),
    factory: (o) => createAgent({ ...o, provider: fakeProvider(rounds), snapshots: false }),
  });
  closers.push(server.close);
  const client = new AthenaClient(server.url, "t");
  const session = await client.openSession({ workspace, mode });
  return { client, session, workspace };
}

const tick = (ms = 60) => new Promise((r) => setTimeout(r, ms));
/** Everything printed so far: finished output goes to Static, which only appears in earlier frames. */
type UI = ReturnType<typeof render>;
const all = (ui: UI) => ui.frames.join("\n");
async function until(ui: UI, text: string, ms = 8000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (all(ui).includes(text)) return;
    await tick(30);
  }
  throw new Error(`never saw "${text}" in:\n${ui.lastFrame()}`);
}

describe("terminal app", () => {
  it("sends a message and shows the streamed, rendered answer with the status line", async () => {
    const { client, session } = await setup([[{ type: "text", text: "Hello **there**." }, { type: "done", stopReason: "end" }]]);
    const ui = render(<App client={client} session={session} resumed={false} />);
    await until(ui, "Message Athena");
    expect(ui.lastFrame()).toContain("ask before edits");
    expect(ui.lastFrame()).toContain("0% of 32k");
    for (const ch of "hi") ui.stdin.write(ch);
    await tick();
    ui.stdin.write("\r");
    await until(ui, "Hello there.");
    expect(all(ui)).toContain("> hi");
    ui.unmount();
  });

  it("shows a permission question and answers it with y", async () => {
    const { client, session, workspace } = await setup([
      [{ type: "tool_call", call: { id: "1", name: "write", args: { path: "a.txt", content: "x" } } }, { type: "done", stopReason: "tool_calls" }],
      [{ type: "text", text: "Wrote a.txt." }, { type: "done", stopReason: "end" }],
    ]);
    const ui = render(<App client={client} session={session} resumed={false} initialPrompt="write a.txt" />);
    await until(ui, "Permission needed");
    expect(all(ui)).toContain("This session asks before changing files.");
    ui.stdin.write("y");
    await until(ui, "Wrote a.txt.");
    expect(all(ui)).toContain("Created a.txt");
    expect(await fs.readFile(path.join(workspace, "a.txt"), "utf8")).toBe("x");
    ui.unmount();
  });

  it("cycles the mode with Shift+Tab and saves it on the server", async () => {
    const { client, session } = await setup([]);
    const ui = render(<App client={client} session={session} resumed={false} />);
    await until(ui, "ask before edits");
    ui.stdin.write("\u001b[Z"); // Shift+Tab
    await until(ui, "auto-accept edits");
    await tick(100);
    expect((await client.getSession(session.id)).mode).toBe("auto-edit");
    ui.unmount();
  });

  it("runs slash commands", async () => {
    const { client, session } = await setup([]);
    const ui = render(<App client={client} session={session} resumed={false} />);
    await until(ui, "Message Athena");
    for (const ch of "/mode plan") ui.stdin.write(ch);
    await tick();
    ui.stdin.write("\r");
    await until(ui, "plan (read-only)");
    for (const ch of "/undo") ui.stdin.write(ch);
    await tick();
    ui.stdin.write("\r");
    await until(ui, "Nothing to undo");
    ui.unmount();
  });
});

import { renderMarkdown } from "../src/markdown.ts";
describe("athena rc", () => {
  it("turns on remote control, shows the link, and /rc off hands the website back to watching", async () => {
    const { client, session } = await setup([]);
    const ui = render(<App client={client} session={session} resumed={false} remoteControl />);
    await until(ui, "Remote control is on");
    expect(all(ui)).toContain(`/s/${session.id}`);
    await until(ui, "remote control");
    for (let i = 0; i < 50 && (await client.getSession(session.id)).control !== "remote"; i++) await tick(40);
    expect((await client.getSession(session.id)).control).toBe("remote");
    for (const ch of "/rc off") ui.stdin.write(ch);
    ui.stdin.write("\r");
    await until(ui, "Remote control is off");
    expect((await client.getSession(session.id)).control).toBe("terminal");
    ui.unmount();
  });
});

describe("markdown", () => {
  it("renders inline code and bullets inside lists", () => {
    const out = renderMarkdown("- run `npm test`\n- **bold** item", 80).replace(/\u001b\[[0-9;]*m/g, "");
    expect(out).toContain("• run npm test");
    expect(out).toContain("• bold item");
    expect(out).not.toContain("`");
  });
});
