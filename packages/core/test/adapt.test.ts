import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { SessionMonitor, exampleCall } from "../src/adapt/monitor.ts";
import { activeParams, buildProfile, THRESHOLDS } from "../src/adapt/profile.ts";
import { describeToolsForText, parseTextToolCalls, toTextTranscript } from "../src/adapt/textcalls.ts";
import { Agent } from "../src/loop/agent.ts";
import type { ChatRequest, Provider, StreamEvent, ToolCall } from "../src/providers/types.ts";
import { syntaxNote } from "../src/tools/checks.ts";
import { editTool, readTool, writeTool } from "../src/tools/files.ts";
import { coreTools } from "../src/tools/index.ts";
import type { ToolContext } from "../src/tools/types.ts";

const names = ["read", "bash", "edit"];

describe("parseTextToolCalls", () => {
  it("reads <tool_call> blocks, even without a closing tag", () => {
    const r = parseTextToolCalls('Let me look.\n<tool_call>\n{"name": "read", "arguments": {"path": "a.py"}}\n</tool_call>', names);
    expect(r.calls).toMatchObject([{ name: "read", args: { path: "a.py" } }]);
    expect(r.text).toBe("Let me look.");
    expect(parseTextToolCalls('<tool_call>{"name":"bash","arguments":{"command":"ls"}}', names).calls).toHaveLength(1);
  });

  it("reads <function=...> blocks", () => {
    const r = parseTextToolCalls("<function=edit>\n<parameter=path>\na.py\n</parameter>\n<parameter=old_text>\nx = 1\n</parameter>\n</function>", names);
    expect(r.calls).toMatchObject([{ name: "edit", args: { path: "a.py", old_text: "x = 1" } }]);
  });

  it("reads fenced JSON and bare JSON calls", () => {
    expect(parseTextToolCalls('```json\n{"name": "bash", "arguments": {"command": "ls"}}\n```', names).calls).toHaveLength(1);
    expect(parseTextToolCalls('{"tool": "read", "args": {"path": "x"}}', names).calls).toMatchObject([{ name: "read", args: { path: "x" } }]);
  });

  it("leaves prose and code examples alone", () => {
    const prose = 'Here is a config:\n```json\n{"name": "my-app", "version": "1.0.0"}\n```';
    expect(parseTextToolCalls(prose, names)).toEqual({ calls: [], text: prose });
    expect(parseTextToolCalls('<tool_call>{"name":"delete_everything","arguments":{}}</tool_call>', names).calls).toEqual([]);
  });

  it("keeps a bad-JSON call so the model can be told", () => {
    expect(parseTextToolCalls('{"name": "read", "arguments": "{oops"}', names).calls[0]?.parseError).toBeTruthy();
  });

  it("round-trips through the text transcript", () => {
    const t = toTextTranscript([
      { role: "assistant", content: "Reading.", toolCalls: [{ id: "1", name: "read", args: { path: "a" } }] },
      { role: "tool", toolCallId: "1", toolName: "read", content: "data" },
    ]);
    expect(t[0]).toEqual({ role: "assistant", content: 'Reading.\n<tool_call>\n{"name":"read","arguments":{"path":"a"}}\n</tool_call>' });
    expect(t[1]).toEqual({ role: "user", content: '<tool_result name="read">\ndata\n</tool_result>' });
    expect(describeToolsForText(coreTools)).toContain("- edit:");
  });
});

describe("profile", () => {
  it("counts active parameters for mixture-of-experts names", () => {
    expect(activeParams("qwen3.6:35b-a3b")).toBe(3);
    expect(activeParams("qwen3.5:4b")).toBe(4);
    expect(activeParams("hf.co/X/Spark-X2.6-1.7B-GGUF:Q4_K_M")).toBe(1.7);
    expect(activeParams("x", 1.98e9)).toBeCloseTo(1.98);
    expect(activeParams("claude-opus-5-5")).toBeUndefined();
  });

  it("picks a tier, with config overrides winning", () => {
    // A mixture of experts is placed between its whole size and its active part.
    expect(buildProfile("ollama", { id: "qwen3.6:35b-a3b" })).toMatchObject({ tier: "standard", activeParamsB: 3, totalParamsB: 35 });
    expect(buildProfile("ollama", { id: "qwen3.6:35b-a3b", parameterCount: 34.7e9 })).toMatchObject({ tier: "standard", why: "34.7B parameters, 3.0B active" });
    expect(buildProfile("ollama", { id: "moe:7b-a1b" }).tier).toBe("small");
    expect(buildProfile("ollama", { id: "moe:235b-a22b" }).tier).toBe("large");
    expect(buildProfile("ollama", { id: "qwen3.5:4b", parameterCount: 4.7e9 }).tier).toBe("small");
    expect(buildProfile("ollama", { id: "llama3.3:70b" }).tier).toBe("large");
    expect(buildProfile("anthropic", { id: "claude-opus-5-5" }).tier).toBe("large");
    expect(buildProfile("ollama", { id: "mystery" }).tier).toBe("standard");
    expect(buildProfile("ollama", { id: "qwen3.5:4b" }, { tier: "large" })).toMatchObject({ tier: "large", why: "set in config" });
    expect(buildProfile("ollama", { id: "tiny", supportsTools: false }).textTools).toBe(true);
  });
});

describe("SessionMonitor", () => {
  const bash = coreTools.find((t) => t.name === "bash")!;
  const read = coreTools.find((t) => t.name === "read")!;
  const call = (name: string, args: Record<string, unknown>): ToolCall => ({ id: "x", name, args });

  it("points out a command failing the same way repeatedly", () => {
    const m = new SessionMonitor(THRESHOLDS.small);
    const fail = { content: "Traceback...\nAssertionError: 'a' != 'b'\n[Exit code 1]", isError: true };
    expect(m.observe(call("bash", { command: "python3 -m unittest" }), fail, bash, false)).toBe("");
    expect(m.observe(call("bash", { command: "python3 -m unittest" }), fail, bash, false)).toContain("failed the same way 2 times");
  });

  it("notes repeated identical reads, but not after something changed", () => {
    const m = new SessionMonitor(THRESHOLDS.standard);
    const res = { content: "1\tx" };
    m.observe(call("read", { path: "a" }), res, read, false);
    expect(m.observe(call("read", { path: "a" }), res, read, false)).toContain("same call as before");
    m.observe(call("bash", { command: "touch b" }), { content: "" }, bash, true);
    expect(m.observe(call("read", { path: "a" }), res, read, false)).toBe("");
  });

  it("shows an example after malformed calls", () => {
    const m = new SessionMonitor(THRESHOLDS.small);
    const note = m.observe(call("read", {}), { content: "Invalid arguments: path is required.", isError: true }, read, false);
    expect(note).toContain(exampleCall(read));
    expect(exampleCall(read)).toBe('read with arguments {"path":"..."}');
  });
});

describe("syntax checks after writes", () => {
  async function ctx(): Promise<ToolContext> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "athena-check-"));
    return { cwd: dir, readFiles: new Map(), allowedRoots: [], ask: async () => false };
  }

  it("reports broken Python, JS and JSON, and passes good files", async () => {
    const c = await ctx();
    expect((await writeTool.run({ path: "ok.py", content: "x = 1\n" }, c)).content).toContain("Syntax check passed");
    expect((await writeTool.run({ path: "bad.py", content: "def f(:\n  pass\n" }, c)).content).toContain("Syntax check FAILED");
    expect((await writeTool.run({ path: "bad.js", content: "function (\n" }, c)).content).toContain("Syntax check FAILED");
    expect(await syntaxNote(path.join(c.cwd, "nothing.txt"), c.cwd)).toBe("");
    await writeTool.run({ path: "d.json", content: "{}" }, c);
    await readTool.run({ path: "d.json" }, c);
    expect((await editTool.run({ path: "d.json", old_text: "{}", new_text: "{" }, c)).content).toContain("Syntax check FAILED");
  });

  it("writes to the scratch folder without asking", async () => {
    const c = await ctx();
    c.scratchDir = await fs.mkdtemp(path.join(os.tmpdir(), "athena-scratch-test-"));
    const res = await writeTool.run({ path: path.join(c.scratchDir, "try.py"), content: "print(1)\n" }, c);
    expect(res.isError).toBeFalsy();
  });
});

describe("Agent with a text-mode model", () => {
  it("describes tools in the prompt, parses calls from text and sends results back as text", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "athena-text-"));
    await fs.writeFile(path.join(dir, "n.txt"), "41\n");
    const requests: ChatRequest[] = [];
    const rounds: StreamEvent[][] = [
      [{ type: "text", text: 'Reading.\n<tool_call>\n{"name": "read", "arguments": {"path": "n.txt"}}\n</tool_call>' }, { type: "done", stopReason: "end" }],
      [{ type: "text", text: "It says 41." }, { type: "done", stopReason: "end" }],
    ];
    const provider: Provider = {
      id: "t",
      async *chat(req) {
        requests.push(structuredClone({ ...req, signal: undefined }));
        for (const ev of rounds.shift()!) yield ev;
      },
      async listModels() {
        return [];
      },
    };
    const agent = new Agent({
      provider, model: "m", tools: coreTools, cwd: dir, systemPrompt: "sys", ask: async () => false,
      profile: buildProfile("ollama", { id: "tiny", supportsTools: false }),
    });
    for await (const _ of agent.run("what's in n.txt?"));
    expect(requests[0]!.tools).toBeUndefined();
    expect(requests[0]!.messages[0]!.content).toContain("<tool_call>");
    const last = requests[1]!.messages.at(-1)!;
    expect(last).toEqual({ role: "user", content: '<tool_result name="read">\n1\t41\n</tool_result>' });
  });
});
