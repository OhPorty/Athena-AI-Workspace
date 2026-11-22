import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { prepare, ScriptError } from "../src/code/transform.ts";
import { ScriptVM, type CallTool } from "../src/code/vm.ts";
import { Agent, type AgentEvent } from "../src/loop/agent.ts";
import type { ChatRequest, Provider, StreamEvent } from "../src/providers/types.ts";
import { coreTools } from "../src/tools/index.ts";
import { makeReplTool, signature } from "../src/tools/repl.ts";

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

const repl = (id: string, code: string): StreamEvent[] => [
  { type: "tool_call", call: { id, name: "repl", args: { code } } },
  { type: "done", stopReason: "tool_calls" },
];
const answer = (text: string): StreamEvent[] => [
  { type: "text", text },
  { type: "done", stopReason: "end" },
];

describe("script transform", () => {
  it("returns the last expression, keeps declarations as globals and leaves lines where they were", () => {
    const p = prepare("const { a, b: [c] } = x\nlet d\nfunction f() {}\nclass K {}\na + c", new Set());
    expect(p.declared.sort()).toEqual(["K", "a", "c", "d", "f"]);
    expect(p.code.split("\n")).toHaveLength(6);
    expect(p.code).toContain("return (a + c);");
    expect(p.code.split("\n")[0]).toMatch(/^var .*\(async \(\) => \{ globalThis\.f = f; ;\(\{ a, b: \[c\] \} = x\);$/);
  });

  it("refuses syntax errors and declarations that would replace a tool, before running anything", () => {
    expect(() => prepare("const x = ", new Set())).toThrow(/syntax error \(line 1/);
    expect(() => prepare("const read = 1", new Set(["read"]))).toThrow(ScriptError);
    expect(() => prepare("function f() { const read = 1 }", new Set(["read"]))).not.toThrow();
  });
});

describe("ScriptVM", () => {
  const files: Record<string, string> = { "a.txt": "alpha", "b.txt": "beta" };
  const callTool: CallTool = async (name, args) => {
    if (name !== "read") return { content: `unknown ${name}`, isError: true };
    const f = files[String(args.path)];
    return f === undefined ? { content: `No file ${String(args.path)}.`, isError: true } : { content: f };
  };
  const run = { callTool, describe: () => undefined };

  it("calls tools as async functions, side by side, and keeps variables between scripts", async () => {
    const vm = new ScriptVM();
    const one = await vm.execute(`const [a, b] = await Promise.all([read({ path: "a.txt" }), read({ path: "b.txt" })])\nlog("got", a.length);\n({ a, b })`, ["read"], run);
    expect(one).toEqual({ isError: false, content: `got 5\n\n${JSON.stringify({ a: "alpha", b: "beta" }, null, 2)}` });
    const two = await vm.execute("a + '/' + b", ["read"], run);
    expect(two.content).toBe("alpha/beta");
    vm.dispose();
  });

  it("throws tool failures into the script, and reports uncaught ones with the calls already made", async () => {
    const vm = new ScriptVM();
    const caught = await vm.execute(`let got\ntry { await read({ path: "nope" }) } catch (e) { got = "caught: " + e.message }\ngot`, ["read"], run);
    expect(caught.content).toBe("caught: No file nope.");
    const thrown = await vm.execute(`await read({ path: "a.txt" })\nawait read({ path: "nope" })`, ["read"], run);
    expect(thrown.isError).toBe(true);
    expect(thrown.content).toMatch(/No file nope\..*\(line 2\)/);
    expect(thrown.content).toContain("Tool calls it made before failing: read, read (failed)");
    vm.dispose();
  });

  it("is a sandbox: no process, modules or network, and an endless loop is stopped", async () => {
    const vm = new ScriptVM({ sliceMs: 200 });
    const env = await vm.execute("[typeof process, typeof require, typeof fetch, typeof globalThis.constructor.constructor('return this')().process]", [], run);
    expect(JSON.parse(env.content)).toEqual(["undefined", "undefined", "undefined", "undefined"]);
    const loop = await vm.execute("while (true) {}", [], run);
    expect(loop).toMatchObject({ isError: true, content: expect.stringContaining("endless loop") });
    // The VM still works afterwards.
    expect((await vm.execute("1 + 1", [], run)).content).toBe("2");
    vm.dispose();
  });

  it("stops when the person stops the turn", async () => {
    const vm = new ScriptVM();
    const ac = new AbortController();
    const slow: CallTool = () => new Promise((res) => setTimeout(() => res({ content: "late" }), 5000));
    setTimeout(() => ac.abort(), 50);
    const out = await vm.execute(`await read({ path: "a.txt" })`, ["read"], { callTool: slow, describe: () => undefined, signal: ac.signal });
    expect(out).toEqual({ isError: true, content: "The script was stopped by the person." });
    vm.dispose();
  });
  it("can be freed while a call it never awaited is still out", async () => {
    const vm = new ScriptVM();
    const slow: CallTool = () => new Promise((res) => setTimeout(() => res({ content: "late" }), 200));
    expect((await vm.execute(`read({ path: "a.txt" }); "started"`, ["read"], { callTool: slow, describe: () => undefined })).content).toBe("started");
    expect(() => vm.dispose()).not.toThrow();
    await new Promise((r) => setTimeout(r, 300)); // the late result arrives after the VM is gone: ignored
  });
});

describe("repl tool", () => {
  it("lists the tools a script can call with their arguments", () => {
    const read = coreTools.find((t) => t.name === "read")!;
    expect(signature(read)).toMatch(/^read\(\{ path: string/);
    expect(makeReplTool(coreTools).description).toContain("- edit({");
  });
});

describe("Agent in code mode", () => {
  it("is off by default: the model gets the usual tools and no repl", async () => {
    const provider = scripted([answer("hi")]);
    const agent = new Agent({ provider, model: "m", tools: coreTools, cwd: os.tmpdir(), systemPrompt: "s", ask: async () => false });
    await collect(agent.run("hello"));
    expect(provider.requests[0]!.tools!.map((t) => t.name)).toEqual(coreTools.map((t) => t.name));
  });

  it("offers the repl tool; each call a script makes is checked, shown under the repl call, and asks when it needs to", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "athena-code-"));
    await fs.writeFile(path.join(dir, "n.txt"), "41\n");
    const asked: string[] = [];
    const provider = scripted([
      repl("r1", `const text = await read({ path: "n.txt" })\nawait write({ path: "out.txt", content: String(Number(text.split("\\t")[1]) + 1) })\n"wrote"`),
      answer("Done."),
    ]);
    const agent = new Agent({
      provider, model: "m", tools: coreTools, cwd: dir, systemPrompt: "s", codeMode: true,
      ask: async (req) => (asked.push(req.tool), true),
    });
    const events = await collect(agent.run("add one"));
    expect(provider.requests[0]!.tools!.map((t) => t.name)).toEqual(["repl"]);
    const inner = events.filter((e) => e.type === "tool_start" && e.parent === "r1").map((e) => (e as { call: { name: string } }).call.name);
    expect(inner).toEqual(["read", "write"]);
    expect(asked).toEqual(["write"]);
    expect(await fs.readFile(path.join(dir, "out.txt"), "utf8")).toBe("42");
    // The model sees only the script's result, not each inner call.
    const tools = provider.requests[1]!.messages.filter((m) => m.role === "tool");
    expect(tools).toHaveLength(1);
    expect(tools[0]).toMatchObject({ toolCallId: "r1", content: "wrote" });
    agent.close();
  });

  it("a declined call fails inside the script like any tool failure", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "athena-code-"));
    const provider = scripted([repl("r1", `await write({ path: "x.txt", content: "x" })`), answer("ok")]);
    const agent = new Agent({ provider, model: "m", tools: coreTools, cwd: dir, systemPrompt: "s", codeMode: true, ask: async () => false });
    await collect(agent.run("write x"));
    const result = provider.requests[1]!.messages.at(-1)!;
    expect(result).toMatchObject({ role: "tool", isError: true });
    expect(String(result.content)).toContain("The person declined this");
    await expect(fs.access(path.join(dir, "x.txt"))).rejects.toThrow();
    agent.close();
  });

  it("plan mode still applies to the calls inside a script", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "athena-code-"));
    const provider = scripted([repl("r1", `await write({ path: "x.txt", content: "x" })`), answer("ok")]);
    const agent = new Agent({ provider, model: "m", tools: coreTools, cwd: dir, systemPrompt: "s", codeMode: true, mode: "plan", ask: async () => true });
    await collect(agent.run("write x"));
    expect(provider.requests[0]!.tools!.map((t) => t.name)).toEqual(["repl", "propose_plan"]);
    expect(String(provider.requests[1]!.messages.findLast((m) => m.role === "tool")!.content)).toContain("Nothing can be changed in plan mode");
    await expect(fs.access(path.join(dir, "x.txt"))).rejects.toThrow();
    agent.close();
  });
});
