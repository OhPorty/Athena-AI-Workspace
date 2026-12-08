import { execFileSync } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { buildProfile } from "../src/adapt/profile.ts";
import { Agent, type AgentEvent } from "../src/loop/agent.ts";
import { Snapshots } from "../src/memory/snapshots.ts";
import { MemoryStore } from "../src/memory/store.ts";
import { isReadOnlyCommand, modeApproval } from "../src/permissions/modes.ts";
import type { ChatRequest, Provider, StreamEvent, ToolCall } from "../src/providers/types.ts";
import { coreTools, PlanState, todoTool } from "../src/tools/index.ts";
import type { PermissionRequest, ToolContext } from "../src/tools/types.ts";

describe("permission modes", () => {
  it.each(["ls -la", "cat a.py | head", "git status && git diff", "grep -rn x src", "find . -name '*.py'", "git log --oneline"])(
    "read-only: %s",
    (cmd) => expect(isReadOnlyCommand(cmd)).toBe(true),
  );
  it.each(["python3 test.py", "npm test", "echo x > f.txt", "git commit -m x", "find . -delete", "ls; touch x", "git branch -D old"])(
    "not read-only: %s",
    (cmd) => expect(isReadOnlyCommand(cmd)).toBe(false),
  );

  it("asks according to the mode", () => {
    expect(modeApproval("ask", "write", false, { path: "a" })).toBeTruthy();
    expect(modeApproval("ask", "bash", false, { command: "ls" })).toBeUndefined();
    expect(modeApproval("auto-edit", "write", false, { path: "a" })).toBeUndefined();
    expect(modeApproval("auto-edit", "bash", false, { command: "npm test" })).toBeTruthy();
    expect(modeApproval("full-auto", "bash", false, { command: "npm test" })).toBeUndefined();
    expect(modeApproval("ask", "read", true, { path: "a" })).toBeUndefined();
  });
});

describe("todo: done means checked (small models)", () => {
  const ctxWith = (plan: PlanState): ToolContext => ({ cwd: os.tmpdir(), readFiles: new Map(), allowedRoots: [], ask: async () => false, plan });

  it("refuses to mark a step done after a change with no successful run since", async () => {
    const plan = new PlanState(true);
    const ctx = ctxWith(plan);
    await todoTool.run({ steps: [{ text: "Fix sort", status: "in_progress" }, { text: "Fix format", status: "pending" }] }, ctx);
    plan.record("change", "store.js");
    const refused = await todoTool.run({ steps: [{ text: "Fix sort", status: "done" }, { text: "Fix format", status: "pending" }] }, ctx);
    expect(refused.isError).toBe(true);
    expect(refused.content).toContain("changed files (store.js) and nothing has run successfully since");
    expect(plan.steps[0]!.status).toBe("in_progress");

    plan.record("run");
    const allowed = await todoTool.run({ steps: [{ text: "Fix sort", status: "done" }, { text: "Fix format", status: "in_progress" }] }, ctx);
    expect(allowed.isError).toBeFalsy();
    expect(allowed.content).toContain("1. [x] Fix sort");
  });

  it("lets larger models and steps that changed nothing be ticked freely", async () => {
    const free = new PlanState(false);
    await todoTool.run({ steps: [{ text: "A", status: "in_progress" }] }, ctxWith(free));
    free.record("change", "a.py");
    expect((await todoTool.run({ steps: [{ text: "A", status: "done" }] }, ctxWith(free))).isError).toBeFalsy();

    const strict = new PlanState(true);
    await todoTool.run({ steps: [{ text: "Read the code", status: "in_progress" }] }, ctxWith(strict));
    strict.record("other");
    expect((await todoTool.run({ steps: [{ text: "Read the code", status: "done" }] }, ctxWith(strict))).isError).toBeFalsy();
  });

  it("a document needs no run to be done: there is nothing to run", async () => {
    const plan = new PlanState(true);
    await todoTool.run({ steps: [{ text: "Write the plan page", status: "in_progress" }] }, ctxWith(plan));
    plan.record("change", "/home/me/Documents/edit-plan.html");
    plan.record("change", "notes.md");
    expect(plan.changedSinceRun).toEqual([]);
    expect((await todoTool.run({ steps: [{ text: "Write the plan page", status: "done" }] }, ctxWith(plan))).isError).toBeFalsy();
  });
});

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
const call = (id: string, name: string, args: Record<string, unknown>): StreamEvent => ({ type: "tool_call", call: { id, name, args } as ToolCall });
const done = (r = "tool_calls"): StreamEvent => ({ type: "done", stopReason: r as "end" });
async function collect(gen: AsyncIterable<AgentEvent>) {
  const out: AgentEvent[] = [];
  for await (const ev of gen) out.push(ev);
  return out;
}

describe("small models plan first", () => {
  it("can only look around until the plan is approved, then works and is reminded of unfinished steps", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "athena-plan-"));
    const provider = scripted([
      [call("1", "write", { path: "a.js", content: "x" }), done()], // refused: plan mode
      [call("2", "propose_plan", { summary: "Create a.js", steps: ["Write a.js", "Check it"] }), done()],
      [call("3", "write", { path: "a.js", content: "x" }), done()],
      [{ type: "text", text: "Done." }, done("end")], // a.js changed, nothing ran -> one reminder
      [{ type: "text", text: "Nothing to run for a text file." }, done("end")], // steps still open -> one reminder
      [{ type: "text", text: "Stopping here on purpose." }, done("end")],
    ]);
    const approvals: string[][] = [];
    const agent = new Agent({
      provider, model: "m", tools: coreTools, cwd: dir, systemPrompt: "s", ask: async () => true, mode: "full-auto",
      profile: buildProfile("ollama", { id: "tiny-2b" }),
      approvePlan: async (p) => {
        approvals.push(p.steps);
        return { approved: true };
      },
    });
    const events = await collect(agent.run("make a.js"));
    expect(provider.requests[0]!.tools!.map((t) => t.name)).not.toContain("write");
    expect(provider.requests[0]!.tools!.map((t) => t.name)).toContain("propose_plan");
    const toolMsgs = agent.messages.filter((m) => m.role === "tool");
    expect(toolMsgs[0]!.content).toContain("Nothing can be changed in plan mode");
    expect(approvals).toEqual([["Write a.js", "Check it"]]);
    expect(provider.requests[2]!.tools!.map((t) => t.name)).toContain("write");
    expect(await fs.readFile(path.join(dir, "a.js"), "utf8")).toBe("x");
    expect(events.filter((e) => e.type === "mode").map((e) => (e as { mode: string }).mode)).toEqual(["plan", "full-auto"]);
    expect(provider.requests[4]!.messages.at(-1)!.content).toContain("You changed a.js and nothing has run successfully since");
    expect(provider.requests[5]!.messages.at(-1)!.content).toContain("not marked done");
    expect(events.at(-1)).toEqual({ type: "turn_end", reason: "done" });
  });

  it("puts a plan written as a reply to the person, and approving it unlocks changes", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "athena-plan-"));
    const provider = scripted([
      [{ type: "text", text: "Here's the plan.\n\n**Summary:** Make a.txt and check it\n\n1. **Write** a.txt\n2. Read it back\n3. Report\n\nShall I go ahead?" }, done("end")],
      [call("1", "write", { path: "a.txt", content: "x" }), done()],
      [{ type: "text", text: "Done." }, done("end")],
    ]);
    const approvals: { summary: string; steps: string[] }[] = [];
    const agent = new Agent({
      provider, model: "m", tools: coreTools, cwd: dir, systemPrompt: "s", ask: async () => true, mode: "plan",
      profile: buildProfile("ollama", { id: "big-70b" }),
      approvePlan: async (p) => {
        approvals.push(p);
        return { approved: true };
      },
    });
    const events = await collect(agent.run("make a.txt"));
    expect(approvals).toEqual([{ summary: "Make a.txt and check it", steps: ["Write a.txt", "Read it back", "Report"] }]);
    expect(provider.requests[1]!.tools!.map((t) => t.name)).toContain("write");
    expect(await fs.readFile(path.join(dir, "a.txt"), "utf8")).toBe("x");
    expect(events.filter((e) => e.type === "mode").map((e) => (e as { mode: string }).mode)).toContain("ask");
  });

  it("keeps the mode the person switches to while the plan waits for approval", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "athena-plan-"));
    const provider = scripted([
      [call("1", "propose_plan", { summary: "Create a.txt", steps: ["Write a.txt", "Check it"] }), done()],
      [call("2", "write", { path: "a.txt", content: "x" }), done()],
      [{ type: "text", text: "Done." }, done("end")],
    ]);
    const asked: PermissionRequest[] = [];
    const agent: Agent = new Agent({
      provider, model: "m", tools: coreTools, cwd: dir, systemPrompt: "s", mode: "plan", ask: async (r) => (asked.push(r), false),
      profile: buildProfile("ollama", { id: "big-70b" }),
      approvePlan: async () => {
        agent.setMode("auto-edit"); // switched in the menu, then approved
        return { approved: true };
      },
    });
    const events = await collect(agent.run("make a.txt"));
    expect(asked).toEqual([]); // auto-accept: the edit didn't ask
    expect(await fs.readFile(path.join(dir, "a.txt"), "utf8")).toBe("x");
    expect(events.filter((e) => e.type === "mode").map((e) => (e as { mode: string }).mode)).toEqual(["plan", "auto-edit"]);
    expect(agent.mode).toBe("auto-edit");
  });

  it("uses a mode changed during a turn from the next step on", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "athena-mode-"));
    const provider = scripted([
      [call("1", "write", { path: "a.txt", content: "x" }), done()],
      [call("2", "write", { path: "b.txt", content: "y" }), done()],
      [{ type: "text", text: "Done." }, done("end")],
    ]);
    const asked: string[] = [];
    const agent: Agent = new Agent({
      provider, model: "m", tools: coreTools, cwd: dir, systemPrompt: "s", mode: "ask",
      profile: buildProfile("ollama", { id: "big-70b" }),
      ask: async (r) => {
        asked.push(r.summary);
        agent.setMode("auto-edit"); // "don't ask me again": switched while the turn runs
        return true;
      },
    });
    await collect(agent.run("make two files"));
    expect(asked).toHaveLength(1);
    expect(asked[0]).toContain("a.txt");
    expect(await fs.readFile(path.join(dir, "b.txt"), "utf8")).toBe("y");
  });

  it("doesn't take a list of options, or a short list, for a plan", async () => {
    const { planFromText } = await import("../src/tools/plan.ts");
    expect(planFromText("You have two options:\n1. Fix the sandbox\n2. Write the files yourself\n3. Wait")).toBeUndefined();
    expect(planFromText("Steps:\n1. One\n2. Two")).toBeUndefined();
    expect(planFromText("Chunk 1\n\n1. Create the workspace\n2. Core types\n3. Capture\n4. Encoder")?.summary).toBe("Chunk 1");
  });

  it("asks before edits in ask mode, for any tier", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "athena-askmode-"));
    const asked: PermissionRequest[] = [];
    const provider = scripted([[call("1", "write", { path: "b.txt", content: "y" }), done()], [{ type: "text", text: "ok" }, done("end")]]);
    const agent = new Agent({ provider, model: "m", tools: coreTools, cwd: dir, systemPrompt: "s", mode: "ask", ask: async (r) => (asked.push(r), false) });
    await collect(agent.run("write b"));
    expect(asked[0]?.reason).toContain("asks before changing files");
    await expect(fs.stat(path.join(dir, "b.txt"))).rejects.toThrow();
  });
});

describe("undo snapshots", () => {
  it("restores changed and deleted files, removes new ones, and can undo the undo", async () => {
    const ws = await fs.mkdtemp(path.join(os.tmpdir(), "athena-ws-"));
    const gitDir = path.join(await fs.mkdtemp(path.join(os.tmpdir(), "athena-snap-")), "s.git");
    await fs.writeFile(path.join(ws, "keep.txt"), "original\n");
    await fs.writeFile(path.join(ws, "gone.txt"), "will be deleted\n");
    await fs.writeFile(path.join(ws, ".gitignore"), "ignored.log\n");
    const snaps = new Snapshots(gitDir, ws);
    const before = await snaps.take("turn 1");

    await fs.writeFile(path.join(ws, "keep.txt"), "changed\n");
    await fs.rm(path.join(ws, "gone.txt"));
    await fs.mkdir(path.join(ws, "new"));
    await fs.writeFile(path.join(ws, "new/file.txt"), "new\n");
    await fs.writeFile(path.join(ws, "ignored.log"), "noise\n");

    const res = await snaps.restore(before);
    expect(await fs.readFile(path.join(ws, "keep.txt"), "utf8")).toBe("original\n");
    expect(await fs.readFile(path.join(ws, "gone.txt"), "utf8")).toBe("will be deleted\n");
    await expect(fs.stat(path.join(ws, "new"))).rejects.toThrow();
    expect(await fs.readFile(path.join(ws, "ignored.log"), "utf8")).toBe("noise\n"); // ignored files are left alone
    expect(res.removed).toEqual(["new/file.txt"]);

    await snaps.restore(res.before);
    expect(await fs.readFile(path.join(ws, "keep.txt"), "utf8")).toBe("changed\n");
  });

  it("never touches the project's own git history", async () => {
    const ws = await fs.mkdtemp(path.join(os.tmpdir(), "athena-repo-"));
    execFileSync("git", ["init", "-q"], { cwd: ws });
    await fs.writeFile(path.join(ws, "a.txt"), "1\n");
    const snaps = new Snapshots(path.join(await fs.mkdtemp(path.join(os.tmpdir(), "athena-snap-")), "s.git"), ws);
    await snaps.take("t");
    const status = execFileSync("git", ["status", "--porcelain"], { cwd: ws }).toString();
    expect(status).toBe("?? a.txt\n");
    expect(() => execFileSync("git", ["log"], { cwd: ws, stdio: "pipe" })).toThrow(); // still no commits of its own
  });
});

describe("sessions keep their mode", () => {
  it("stores and reloads it", async () => {
    const store = new MemoryStore(path.join(await fs.mkdtemp(path.join(os.tmpdir(), "athena-mode-")), "m.db"));
    const s = store.createSession("/w", "ollama:m");
    store.setMode(s.id, "auto-edit");
    expect(store.getSession(s.id)?.mode).toBe("auto-edit");
  });
});

describe("thinking by step", () => {
  it("thinks more where a turn is planned than after tool results, unless the person chose a level", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "athena-steps-"));
    const turn = (): StreamEvent[][] => [
      [call("1", "read", { path: "a.txt" }), done()],
      [call("2", "read", { path: "a.txt" }), done()],
      [{ type: "text", text: "Done." }, done("end")],
    ];
    await fs.writeFile(path.join(dir, "a.txt"), "x");
    const provider = scripted([...turn(), ...turn(), ...turn()]);
    const agent = new Agent({
      provider, model: "m", tools: coreTools, cwd: dir, systemPrompt: "s", mode: "full-auto", ask: async () => true,
      profile: buildProfile("ollama", { id: "big-70b" }),
      stepThinking: { first: "high", after: "low" },
    });
    await collect(agent.run("look at a.txt"));
    await collect(agent.run("and again"));
    expect(provider.requests.map((r) => r.thinking)).toEqual(["high", "low", "low", "high", "low", "low"]);
    agent.configure({ thinking: "medium" }); // chosen in the composer
    await collect(agent.run("once more"));
    expect(provider.requests.slice(6).map((r) => r.thinking)).toEqual(["medium", "medium", "medium"]);
  });

  it("is only for engines on the person's own computers", async () => {
    const { isLocalEngine } = await import("../src/providers/index.ts");
    const compat = (baseUrl: string) => ({ type: "openai-compat" as const, baseUrl });
    expect(isLocalEngine({ type: "ollama" })).toBe(true);
    for (const local of ["http://127.0.0.1:11435", "http://localhost:8080/v1", "http://192.168.1.125:11435/v1", "http://10.0.0.5/v1", "http://172.20.1.1/v1", "http://homebox:8080", "http://gpu.local/v1", "http://[::1]:8080"]) {
      expect(isLocalEngine(compat(local)), local).toBe(true);
    }
    for (const hosted of ["https://openrouter.ai/api/v1", "https://api.openai.com/v1", "http://172.32.0.1/v1"]) expect(isLocalEngine(compat(hosted)), hosted).toBe(false);
    expect(isLocalEngine({ type: "anthropic", apiKey: "k" })).toBe(false);
  });
});
