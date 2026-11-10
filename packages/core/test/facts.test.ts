import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { describeMemories, makeMemoryTool, Memories } from "../src/memory/facts.ts";
import { createAgent } from "../src/session.ts";
import type { ChatRequest, Provider } from "../src/providers/types.ts";

const tmp = () => mkdtempSync(path.join(os.tmpdir(), "athena-facts-"));

describe("long-term memory", () => {
  it("keeps facts per account, about the person or a project, without duplicates", async () => {
    const m = new Memories(path.join(tmp(), "a.db"));
    const tool = makeMemoryTool(m, { accountId: "acc1", workspace: "/w/app" });
    const r = await tool.run({ about: "you", text: "Prefers  tabs over spaces." }, {} as never);
    expect(r.content).toMatch(/^Remembered \(about the person\) \[[0-9a-f]{8}\]: Prefers tabs over spaces\.$/);
    await tool.run({ about: "you", text: "prefers tabs over spaces." }, {} as never);
    await tool.run({ about: "project", text: "Uses pnpm." }, {} as never);
    await makeMemoryTool(m, { accountId: "acc1", workspace: "/w/other" }).run({ about: "project", text: "Is a Rust CLI." }, {} as never);
    await makeMemoryTool(m, { accountId: "acc2", workspace: "/w/app" }).run({ about: "you", text: "Someone else." }, {} as never);
    expect(m.list("acc1").map((f) => f.text)).toEqual(["Prefers tabs over spaces.", "Uses pnpm.", "Is a Rust CLI."]);
    const here = m.list("acc1", { workspace: "/w/app" });
    expect(here.map((f) => f.text)).toEqual(["Prefers tabs over spaces.", "Uses pnpm."]);
    const prompt = describeMemories(here);
    expect(prompt).toContain("About the person:\n- [");
    expect(prompt).toContain("About this project:\n- [");
    // Ids from another account can't be touched.
    const other = m.list("acc2")[0]!;
    expect((await tool.run({ action: "forget", id: other.id }, {} as never)).isError).toBe(true);
    const id = here[1]!.id;
    expect((await tool.run({ action: "update", id, text: "Uses pnpm 9." }, {} as never)).content).toBe(`Updated [${id}]: Uses pnpm 9.`);
    expect((await tool.run({ action: "forget", id }, {} as never)).content).toContain("Forgot");
    expect((await tool.run({ text: "x".repeat(500) }, {} as never)).isError).toBe(true);
  });

  it("reach new conversations through their instructions", async () => {
    const dir = tmp();
    const seen: ChatRequest[] = [];
    const provider: Provider = {
      id: "fake",
      async *chat(req) {
        seen.push(req);
        yield { type: "text", text: "ok" };
        yield { type: "done", stopReason: "end" };
      },
      async listModels() {
        return [];
      },
    };
    const base = { model: "ollama:mid-12b", provider, cwd: dir, ask: async () => true, snapshots: false, dbPath: path.join(dir, "a.db"), accountId: "acc1", config: { providers: { ollama: { type: "ollama" as const } } } };
    new Memories(path.join(dir, "a.db")).add("acc1", "user", "Likes short answers.");
    const s = await createAgent(base);
    for await (const _ of s.agent.run("hi"));
    expect(seen[0]!.messages[0]!.content).toContain("Likes short answers.");
    expect(seen[0]!.tools?.map((t) => t.name)).toContain("memory");
  });
});

describe("saving facts the model didn't", () => {
  it("extracts from messages that sound lasting, and only those", async () => {
    const { soundsLasting } = await import("../src/memory/facts.ts");
    expect(soundsLasting("From now on use type hints in Python.")).toBe(true);
    expect(soundsLasting("This project deploys to a Raspberry Pi.")).toBe(true);
    expect(soundsLasting("What's 2+2?")).toBe(false);
    expect(soundsLasting("Fix the failing test in parser.ts")).toBe(false);

    const dir = tmp();
    const calls: ChatRequest[] = [];
    const provider: Provider = {
      id: "fake",
      async *chat(req) {
        calls.push(req);
        const extracting = req.messages[0]!.content.startsWith("You pick out facts");
        yield { type: "text", text: extracting ? 'Sure: {"you": ["Wants type hints in Python code."], "project": ["Deploys to a Raspberry Pi."]}' : "4." };
        yield { type: "done", stopReason: "end" };
      },
      async listModels() {
        return [];
      },
    };
    const s = await createAgent({ model: "ollama:mid-12b", provider, cwd: dir, ask: async () => true, snapshots: false, dbPath: path.join(dir, "a.db"), config: { providers: { ollama: { type: "ollama" as const } } } });
    const seen: string[] = [];
    for await (const e of s.agent.run("For the future: I always want type hints in Python, and this project deploys to a Raspberry Pi. What's 2+2?")) if (e.type === "remembered") seen.push(e.text);
    expect(seen).toEqual(["Wants type hints in Python code.", "Deploys to a Raspberry Pi. (this project)"]);
    expect(calls.at(-1)!.thinking).toBe("off");
    const n = calls.length;
    for await (const _ of s.agent.run("What's 3+3?"));
    expect(calls.length).toBe(n + 1); // no extraction call
    const off = await createAgent({ model: "ollama:mid-12b", provider, cwd: dir, ask: async () => true, snapshots: false, dbPath: path.join(dir, "b.db"), longTermMemory: false, config: { providers: { ollama: { type: "ollama" as const } } } });
    for await (const e of off.agent.run("Remember: I like tabs.")) expect(e.type).not.toBe("remembered");
  });
});
