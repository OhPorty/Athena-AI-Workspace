import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { Hooks, type HooksConfig } from "../src/extensions/hooks.ts";
import { Agent, type AgentEvent } from "../src/loop/agent.ts";
import type { ChatRequest, Provider, StreamEvent } from "../src/providers/types.ts";
import { coreTools } from "../src/tools/index.ts";

function scripted(rounds: StreamEvent[][]): Provider & { requests: ChatRequest[] } {
  const requests: ChatRequest[] = [];
  return {
    id: "s",
    requests,
    async *chat(req) {
      requests.push(structuredClone({ ...req, signal: undefined }));
      for (const ev of rounds.shift() ?? [{ type: "text", text: "(end)" }, { type: "done", stopReason: "end" }]) yield ev as StreamEvent;
    },
    async listModels() {
      return [];
    },
  };
}
const call = (id: string, name: string, args: Record<string, unknown>): StreamEvent => ({ type: "tool_call", call: { id, name, args } });
const done = (r: "end" | "tool_calls" = "tool_calls"): StreamEvent => ({ type: "done", stopReason: r });

async function run(config: HooksConfig, rounds: StreamEvent[][], prompt = "go") {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "athena-hooks-"));
  const provider = scripted(rounds);
  const agent = new Agent({ provider, model: "m", tools: coreTools, cwd: dir, systemPrompt: "s", ask: async () => true, mode: "full-auto", hooks: new Hooks(config, dir) });
  const events: AgentEvent[] = [];
  for await (const ev of agent.run(prompt)) events.push(ev);
  return { dir, agent, provider, events };
}

describe("hooks", () => {
  it("before_tool can block a call, with the reason going to the model", async () => {
    const { dir, agent } = await run(
      { before_tool: [{ match: "write|edit", command: "cat > /dev/null; echo 'No file changes on Fridays.' >&2; exit 2" }] },
      [[call("1", "write", { path: "a.txt", content: "x" }), done()], [{ type: "text", text: "ok" }, done("end")]],
    );
    await expect(fs.stat(path.join(dir, "a.txt"))).rejects.toThrow();
    expect(agent.messages.find((m) => m.role === "tool")!.content).toBe("Blocked by a hook: No file changes on Fridays.");
  });

  it("before_tool only runs for matching tools, and gets the call as JSON", async () => {
    const { dir } = await run(
      { before_tool: [{ match: "bash", command: "cat > seen.json" }] },
      [[call("1", "write", { path: "a.txt", content: "x" }), call("2", "bash", { command: "echo hi" }), done()], [{ type: "text", text: "ok" }, done("end")]],
    );
    const seen = JSON.parse(await fs.readFile(path.join(dir, "seen.json"), "utf8"));
    expect(seen).toMatchObject({ event: "before_tool", tool: "bash", args: { command: "echo hi" } });
  });

  it("after_tool adds feedback to the result", async () => {
    const { agent } = await run(
      { after_tool: [{ match: "write", command: "echo 'Lint: missing semicolon on line 1' >&2; exit 2" }] },
      [[call("1", "write", { path: "a.js", content: "x = 1" }), done()], [{ type: "text", text: "ok" }, done("end")]],
    );
    expect(agent.messages.find((m) => m.role === "tool")!.content).toContain("[A hook says:] Lint: missing semicolon on line 1");
  });

  it("prompt hooks add context or block the message", async () => {
    const added = await run({ prompt: [{ command: "echo 'Current branch: main'" }] }, [[{ type: "text", text: "ok" }, done("end")]]);
    expect(added.provider.requests[0]!.messages.at(-1)!.content).toBe("go\n\n[Context from a hook:]\nCurrent branch: main");

    const blocked = await run({ prompt: [{ command: "echo 'No secrets in prompts.' >&2; exit 2" }] }, [], "my password is hunter2");
    expect(blocked.provider.requests).toHaveLength(0);
    expect(blocked.events.at(-1)).toMatchObject({ type: "turn_end", reason: "error", error: "Blocked by a hook: No secrets in prompts." });
  });

  it("turn_end can send the model back to work once, and says when it already did", async () => {
    const hook = `input=$(cat); echo "$input" | grep -q '"continued":true' && exit 0; echo 'Run the tests before finishing.' >&2; exit 2`;
    const { provider, events } = await run({ turn_end: [{ command: hook }] }, [
      [{ type: "text", text: "Done." }, done("end")],
      [{ type: "text", text: "Ran them, all pass." }, done("end")],
    ]);
    expect(provider.requests[1]!.messages.at(-1)!.content).toBe("[A hook asked you to continue:]\nRun the tests before finishing.");
    expect(events.at(-1)).toEqual({ type: "turn_end", reason: "done" });
  });

  it("reports a broken hook without stopping the work", async () => {
    const { events, dir } = await run(
      { before_tool: [{ command: "exit 1" }] },
      [[call("1", "write", { path: "a.txt", content: "x" }), done()], [{ type: "text", text: "ok" }, done("end")]],
    );
    expect(events.some((e) => e.type === "notice" && e.text.includes("failed (exit 1)"))).toBe(true);
    expect(await fs.readFile(path.join(dir, "a.txt"), "utf8")).toBe("x");
  });
});
