import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeTaskTool } from "../src/extensions/subagents.ts";
import { Agent } from "../src/loop/agent.ts";
import type { Provider, StreamEvent } from "../src/providers/types.ts";
import { createAgent } from "../src/session.ts";
import { coreTools } from "../src/tools/index.ts";
import type { ToolContext } from "../src/tools/types.ts";

function scripted(rounds: StreamEvent[][], seen?: { messages: unknown[] }[]): Provider {
  return {
    id: "scripted",
    async *chat(req) {
      seen?.push({ messages: structuredClone(req.messages) });
      const round = rounds.shift() ?? [{ type: "text", text: "(end)" }, { type: "done", stopReason: "end" }];
      for (const ev of round) yield ev;
    },
    async listModels() {
      return [];
    },
  };
}
const call = (id: string, name: string, args: Record<string, unknown>): StreamEvent => ({ type: "tool_call", call: { id, name, args } });
const done = (r: "end" | "tool_calls" = "tool_calls"): StreamEvent => ({ type: "done", stopReason: r });
const ctx = (): ToolContext => ({ cwd: os.tmpdir(), readFiles: new Map(), allowedRoots: [], ask: async () => true });

describe("task tool", () => {
  it("returns only the helper's final report, and frees memory before and after", async () => {
    const order: string[] = [];
    const tool = makeTaskTool({
      beforeRun: async () => void order.push("before"),
      afterRun: async () => void order.push("after"),
      createAgent: async () => {
        order.push("create");
        return new Agent({
          provider: scripted([
            [{ type: "text", text: "Looking." }, call("1", "glob", { pattern: "*.nothing" }), done()],
            [{ type: "text", text: "Found it in src/a.ts:12." }, done("end")],
          ]),
          model: "helper", tools: coreTools, cwd: os.tmpdir(), systemPrompt: "s", ask: async () => true,
        });
      },
    });
    const res = await tool.run({ kind: "explore", description: "find a", prompt: "Where is a?" }, ctx());
    expect(res.isError).toBeFalsy();
    expect(res.content).toMatch(/^\[helper "find a" \(explore\): 1 tool calls, \d+s\]\nFound it in src\/a.ts:12.$/);
    expect(order).toEqual(["before", "create", "after"]);
  });

  it("still frees memory when the helper fails", async () => {
    const order: string[] = [];
    const tool = makeTaskTool({
      afterRun: async () => void order.push("after"),
      createAgent: async () => {
        throw new Error("model missing");
      },
    });
    const res = await tool.run({ kind: "general", description: "x", prompt: "do x" }, ctx());
    expect(res.isError).toBe(true);
    expect(res.content).toContain("model missing");
    expect(order).toEqual(["after"]);
  });
});

describe("subagents through createAgent", () => {
  it("an explore helper can't change files, and only its report reaches the main model", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "athena-sub-"));
    const mainSeen: { messages: unknown[] }[] = [];
    const main = scripted(
      [
        [call("t", "task", { kind: "explore", description: "check files", prompt: "List the files and try to create z.txt" }), done()],
        [{ type: "text", text: "The helper reported back." }, done("end")],
      ],
      mainSeen,
    );
    const helper = scripted([
      [call("1", "write", { path: "z.txt", content: "nope" }), done()],
      [{ type: "text", text: "I can't create files here. The workspace is empty." }, done("end")],
    ]);
    const s = await createAgent({
      model: "ollama:main", cwd: dir, ask: async () => true, mode: "full-auto", snapshots: false,
      dbPath: path.join(dir, "a.db"), provider: main, helperProvider: helper,
      config: { providers: { ollama: { type: "ollama" } }, subagentModel: "ollama:helper" },
    });
    for await (const _ of s.agent.run("check the workspace"));
    await expect(fs.stat(path.join(dir, "z.txt"))).rejects.toThrow();
    const toolMsg = s.agent.messages.find((m) => m.role === "tool" && m.toolName === "task")!;
    expect(toolMsg.content).toContain("I can't create files here.");
    expect(toolMsg.content).not.toContain("only look"); // the helper's own tool errors stay inside the helper
    expect(JSON.stringify(mainSeen.at(-1))).not.toContain('"name":"write"');
  });
});

describe("model swap on Ollama", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("unloads the main model before the helper runs and the helper afterwards", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "athena-swap-"));
    const log: string[] = [];
    const loaded = new Set<string>(["big"]);
    const mainRounds = [
      JSON.stringify({ message: { tool_calls: [{ function: { name: "task", arguments: { kind: "explore", description: "look", prompt: "look around" } } }] } }) + "\n" + JSON.stringify({ done: true }),
      JSON.stringify({ message: { content: "Thanks." } }) + "\n" + JSON.stringify({ done: true }),
    ];
    const helperRounds = [JSON.stringify({ message: { content: "Nothing here." } }) + "\n" + JSON.stringify({ done: true })];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        const body = init?.body ? JSON.parse(String(init.body)) : {};
        if (url.endsWith("/api/show")) return Response.json({ capabilities: ["tools"], model_info: {} });
        if (url.endsWith("/api/ps")) return Response.json({ models: [...loaded].map((name) => ({ name })) });
        if (url.endsWith("/api/generate") && body.keep_alive === 0) {
          log.push(`unload ${body.model}`);
          loaded.delete(body.model);
          return Response.json({});
        }
        if (url.endsWith("/api/chat")) {
          log.push(`chat ${body.model}`);
          loaded.add(body.model);
          const text = body.model === "big" ? mainRounds.shift()! : helperRounds.shift()!;
          return new Response(text);
        }
        return new Response("not found", { status: 404 });
      }),
    );
    const s = await createAgent({
      model: "ollama:big", cwd: dir, ask: async () => true, mode: "full-auto", snapshots: false, dbPath: path.join(dir, "a.db"),
      config: { providers: { ollama: { type: "ollama" } }, subagentModel: "ollama:small" },
    });
    for await (const _ of s.agent.run("go"));
    expect(log).toEqual(["chat big", "unload big", "chat small", "unload small", "chat big"]);
  });
});

describe("helpers in plan mode", () => {
  it("only explore helpers run before a plan is approved", async () => {
    const tool = makeTaskTool({ createAgent: async () => { throw new Error("should not start"); } });
    const res = await tool.run({ kind: "general", description: "x", prompt: "change x" }, { ...ctx(), mode: "plan" });
    expect(res.content).toContain('only kind "explore" helpers can run now');
  });
});
