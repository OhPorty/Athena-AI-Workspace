import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { Agent, type AgentEvent } from "../src/loop/agent.ts";
import type { ChatRequest, Provider, StreamEvent } from "../src/providers/types.ts";
import { coreTools } from "../src/tools/index.ts";

/** A provider that plays back scripted rounds and records what it was sent. */
function scripted(rounds: StreamEvent[][]): Provider & { requests: ChatRequest[] } {
  const requests: ChatRequest[] = [];
  return {
    id: "scripted",
    requests,
    async *chat(req) {
      requests.push(structuredClone({ ...req, signal: undefined }));
      const round = rounds.shift();
      if (!round) throw new Error("script ran out");
      for (const ev of round) yield ev;
    },
    async listModels() {
      return [];
    },
  };
}

async function collect(gen: AsyncIterable<AgentEvent>) {
  const out: AgentEvent[] = [];
  for await (const ev of gen) out.push(ev);
  return out;
}

describe("Agent", () => {
  it("runs tool calls and feeds results back until the model answers", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "athena-agent-"));
    await fs.writeFile(path.join(dir, "n.txt"), "41\n");
    const provider = scripted([
      [
        { type: "text", text: "Reading it." },
        { type: "tool_call", call: { id: "c1", name: "read", args: { path: "n.txt" } } },
        { type: "done", stopReason: "tool_calls" },
      ],
      [
        { type: "text", text: "It says 41." },
        { type: "done", stopReason: "end" },
      ],
    ]);
    const agent = new Agent({ provider, model: "m", tools: coreTools, cwd: dir, systemPrompt: "sys", ask: async () => false });
    const events = await collect(agent.run("what's in n.txt?"));
    expect(events.at(-1)).toEqual({ type: "turn_end", reason: "done" });
    const second = provider.requests[1]!.messages;
    expect(second.at(-1)).toMatchObject({ role: "tool", toolCallId: "c1", content: "1\t41" });
    expect(second.at(-2)).toMatchObject({ role: "assistant", content: "Reading it." });
  });

  it("turns unknown tools, bad JSON and bad arguments into errors the model can act on", async () => {
    const provider = scripted([
      [
        { type: "tool_call", call: { id: "a", name: "nope", args: {} } },
        { type: "tool_call", call: { id: "b", name: "read", args: {}, parseError: "bad json" } },
        { type: "tool_call", call: { id: "c", name: "read", args: {} } },
        { type: "done", stopReason: "tool_calls" },
      ],
      [{ type: "done", stopReason: "end" }],
    ]);
    const agent = new Agent({ provider, model: "m", tools: coreTools, cwd: os.tmpdir(), systemPrompt: "s", ask: async () => false });
    await collect(agent.run("go"));
    const tools = provider.requests[1]!.messages.filter((m) => m.role === "tool");
    expect(tools.map((t) => t.content)).toEqual([
      expect.stringContaining('no tool named "nope"'),
      expect.stringContaining("could not be read"),
      expect.stringContaining("path is required"),
    ]);
    expect(tools.every((t) => t.role === "tool" && t.isError)).toBe(true);
  });

  it("doesn't end a turn on an empty reply, and says so when the model ran out of room", async () => {
    const provider = scripted([
      [{ type: "thinking", text: "hmm" }, { type: "done", stopReason: "end" }],
      [{ type: "text", text: "Done." }, { type: "done", stopReason: "end" }],
    ]);
    const agent = new Agent({ provider, model: "m", tools: [], cwd: os.tmpdir(), systemPrompt: "s", ask: async () => false });
    expect((await collect(agent.run("go"))).at(-1)).toEqual({ type: "turn_end", reason: "done" });
    expect(provider.requests[1]!.messages.at(-1)).toMatchObject({ role: "user", content: expect.stringContaining("last reply was empty") });

    const full = scripted([[{ type: "thinking", text: "long..." }, { type: "done", stopReason: "max_tokens" }]]);
    const a2 = new Agent({ provider: full, model: "m", tools: [], cwd: os.tmpdir(), systemPrompt: "s", ask: async () => false });
    expect((await collect(a2.run("go"))).at(-1)).toMatchObject({ reason: "error", error: expect.stringContaining("ran out of room") });
  });

  it("makes room and goes on when a long reply runs out of it, keeping more room for replies after", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "athena-agent-"));
    for (const f of ["a", "b", "c"]) await fs.writeFile(path.join(dir, `${f}.txt`), `${f}: ${"word ".repeat(1100)}\n`);
    const read = (id: string, f: string): StreamEvent => ({ type: "tool_call", call: { id, name: "read", args: { path: `${f}.txt` } } });
    const provider = scripted([
      [read("1", "a"), read("2", "b"), read("3", "c"), { type: "done", stopReason: "tool_calls" }],
      // A long thought that runs out of room before any reply.
      [{ type: "thinking", text: Array.from({ length: 300 }, (_, i) => `step ${i} weighs option ${(i * 7919) % 1000}`).join(", ") }, { type: "done", stopReason: "max_tokens", usage: { inputTokens: 3000, outputTokens: 2000 } }],
      [{ type: "text", text: "Done." }, { type: "done", stopReason: "end" }],
    ]);
    const tools = coreTools.filter((t) => t.name === "read");
    const agent = new Agent({ provider, model: "m", tools, cwd: dir, systemPrompt: "s", mode: "full-auto", ask: async () => true, contextWindow: 8192 });
    const events = await collect(agent.run("read the three files"));
    expect(events.at(-1)).toEqual({ type: "turn_end", reason: "done" });
    expect(events.some((e) => e.type === "notice" && /more room/.test(e.text))).toBe(true);
    // The step after has older output cleared (a.txt's result), so the reply has the room it needed.
    const last = JSON.stringify(provider.requests[2]!.messages);
    expect(last).not.toContain(`a: ${"word ".repeat(50)}`);
    expect(last).toContain(`c: ${"word ".repeat(50)}`);
  });

  it("reports provider errors and stops", async () => {
    const provider = scripted([]);
    const agent = new Agent({ provider, model: "m", tools: [], cwd: os.tmpdir(), systemPrompt: "s", ask: async () => false });
    const events = await collect(agent.run("hi"));
    expect(events.at(-1)).toMatchObject({ type: "turn_end", reason: "error" });
  });

  it("shows the .html file the model wrote as the page, and makes no page from its answer on top of it", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "athena-agent-"));
    const html = "<!DOCTYPE html><html><head><title>Creative Edit Plan</title></head><body>plan</body></html>";
    const provider = scripted([
      [
        { type: "tool_call", call: { id: "w", name: "write", args: { path: path.join(dir, "edit-plan.html"), content: html } } },
        { type: "done", stopReason: "tool_calls" },
      ],
      [
        { type: "text", text: `Done.\n\n${Array.from({ length: 12 }, (_, i) => `${i + 1}. **Section ${i + 1}** gets edit number ${i * 7 + 3}.`).join("\n")}` },
        { type: "done", stopReason: "end" },
      ],
    ]);
    const asked: string[] = [];
    const agent = new Agent({
      provider, model: "m", tools: coreTools, cwd: dir, systemPrompt: "s", ask: async () => true, planFirst: false,
      autoPage: async (req) => (asked.push(req), { path: "pages/x.html", title: "x", args: {} }),
    });
    const events = await collect(agent.run("Write an HTML plan and present it for me for review."));
    expect(events.filter((e) => e.type === "page")).toEqual([{ type: "page", path: "edit-plan.html", title: "Creative Edit Plan" }]);
    expect(asked).toEqual([]);
  });

  it("shows an existing file when asked: a page beside the chat, or a document to open", async () => {
    const { showFileTool } = await import("../src/tools/show.ts");
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "athena-agent-"));
    await fs.writeFile(path.join(dir, "plan.html"), "<html><head><title>Edit Plan</title></head></html>");
    await fs.writeFile(path.join(dir, "notes.pdf"), "%PDF-1.4");
    await fs.writeFile(path.join(dir, "app.ts"), "x");
    const ctx = { cwd: dir, readFiles: new Map(), allowedRoots: [], ask: async () => false };
    expect(await showFileTool.run({ path: path.join(dir, "plan.html") }, ctx)).toMatchObject({ page: { path: "plan.html", title: "Edit Plan" } });
    expect(await showFileTool.run({ path: "notes.pdf" }, ctx)).toMatchObject({ files: [{ path: "notes.pdf", bytes: 8 }] });
    expect(await showFileTool.run({ path: "app.ts" }, ctx)).toMatchObject({ isError: true });
    expect(await showFileTool.run({ path: "/etc/hostname" }, ctx)).toMatchObject({ isError: true, content: expect.stringContaining("outside the workspace") });
    expect(await showFileTool.run({ path: "missing.html" }, ctx)).toMatchObject({ isError: true });

    const provider = scripted([
      [{ type: "tool_call", call: { id: "s", name: "show_file", args: { path: "plan.html" } } }, { type: "done", stopReason: "tool_calls" }],
      [{ type: "text", text: `Here it is.\n\n${Array.from({ length: 12 }, (_, i) => `${i + 1}. Edit ${i * 5 + 2} is in section ${i + 1}.`).join("\n")}` }, { type: "done", stopReason: "end" }],
    ]);
    const asked: string[] = [];
    const agent = new Agent({
      provider, model: "m", tools: [...coreTools, showFileTool], cwd: dir, systemPrompt: "s", ask: async () => false, planFirst: false,
      autoPage: async (req) => (asked.push(req), { path: "pages/x.html", title: "x", args: {} }),
    });
    const events = await collect(agent.run("Provide me the edit plan html to view please."));
    expect(events.filter((e) => e.type === "page")).toEqual([{ type: "page", path: "plan.html", title: "Edit Plan" }]);
    expect(asked).toEqual([]);
  });
});
