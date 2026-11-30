import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ConversationMemory, POLICIES, type CompactionPolicy } from "../src/memory/memory.ts";
import { MemoryStore, workspaceHash } from "../src/memory/store.ts";
import { exactDetails } from "../src/memory/summarize.ts";
import type { Message } from "../src/providers/types.ts";

const policy: CompactionPolicy = { ...POLICIES.small, keepToolResults: 2, batch: 2 };

/** Simulate one round: an assistant call and its result. */
function round(mem: ConversationMemory, i: number, content = `output ${i}`) {
  mem.add({ role: "assistant", content: "", toolCalls: [{ id: `c${i}`, name: "read", args: { path: `f${i}.txt` } }] });
  mem.add({ role: "tool", toolCallId: `c${i}`, toolName: "read", content });
}

const toolContents = (msgs: Message[]) => msgs.filter((m) => m.role === "tool").map((m) => m.content);

describe("ConversationMemory: current turn", () => {
  it("stubs older tool results in batches, and keeps the prompt prefix stable between batches", () => {
    const mem = new ConversationMemory({ systemPrompt: "sys", policy, contextWindow: 32768 });
    mem.beginTurn("do it");
    for (let i = 1; i <= 4; i++) round(mem, i);
    expect(toolContents(mem.context())).toEqual(["output 1", "output 2", "output 3", "output 4"]); // 4 <= keep 2 + batch 2

    round(mem, 5);
    const after5 = mem.context();
    expect(toolContents(after5).filter((c) => c.startsWith("[read output cleared"))).toHaveLength(3);
    expect(toolContents(after5).slice(-2)).toEqual(["output 4", "output 5"]);
    expect(after5[0]!.content).toContain("recall tool"); // the memory note appears once something is shortened

    round(mem, 6);
    const after6 = mem.context();
    // Nothing new was stubbed, so everything sent before is sent again unchanged (cache-friendly).
    expect(after6.slice(0, after5.length)).toEqual(after5);
  });

  it("shortens big arguments of calls whose output was cleared", () => {
    const mem = new ConversationMemory({ systemPrompt: "sys", policy, contextWindow: 32768 });
    mem.beginTurn("write it");
    mem.add({ role: "assistant", content: "", toolCalls: [{ id: "w", name: "write", args: { path: "big.py", content: "x".repeat(5000) } }] });
    mem.add({ role: "tool", toolCallId: "w", toolName: "write", content: "Created big.py" });
    for (let i = 1; i <= 4; i++) round(mem, i);
    const call = mem.context().find((m) => m.role === "assistant" && m.toolCalls?.[0]?.id === "w") as Extract<Message, { role: "assistant" }>;
    expect(call.toolCalls![0]!.args).toEqual({ path: "big.py" }); // nothing in its place that could be taken for the content
    expect(mem.context().find((m) => m.role === "tool" && m.toolCallId === "w")!.content).toContain("recall id m3 shows it, m2 the whole call");
    expect(mem.recall({ id: "m2" })).toContain("x".repeat(100));
  });

  it("clips one huge result and compacts harder when the budget is exceeded", () => {
    const mem = new ConversationMemory({ systemPrompt: "sys", policy: { ...policy, keepToolResults: 10, batch: 10 }, contextWindow: 4000 });
    mem.beginTurn("go");
    round(mem, 1, "y".repeat(20_000));
    expect(toolContents(mem.context())[0]).toContain("characters cut here to save space; recall id m3");
    for (let i = 2; i <= 6; i++) round(mem, i, "z".repeat(1500));
    const ctx = mem.context();
    expect(toolContents(ctx).filter((c) => c.startsWith("[read output cleared"))).toHaveLength(4);
  });
});

describe("ConversationMemory: finished turns and summaries", () => {
  it("keeps finished turns as request + answer + tools used", () => {
    const mem = new ConversationMemory({ systemPrompt: "sys", policy, contextWindow: 32768 });
    mem.beginTurn("fix the bug");
    round(mem, 1);
    mem.add({ role: "assistant", content: "Fixed it." });
    mem.beginTurn("thanks, now add tests");
    const ctx = mem.context();
    expect(ctx.map((m) => m.role)).toEqual(["system", "user", "assistant", "user"]);
    expect(ctx[2]!.content).toContain("Fixed it.");
    expect(ctx[2]!.content).toContain("Tools used in this turn: read f1.txt");
  });

  it("summarizes turns beyond the kept ones, folds old summaries, and falls back when the summarizer fails", async () => {
    const seen: string[] = [];
    const summarizer = async (t: string) => {
      seen.push(t);
      return `summary #${seen.length}`;
    };
    const mem = new ConversationMemory({ systemPrompt: "sys", policy: { ...policy, keepTurns: 1, foldAt: 3 }, contextWindow: 32768 });
    for (let t = 1; t <= 5; t++) {
      await mem.summarizeOld(summarizer);
      mem.beginTurn(`task ${t} in https://example.com/t${t}`);
      mem.add({ role: "assistant", content: `done ${t}` });
    }
    // Turns 1-3 were summarized one at a time (s1-s3), then s1+s2 folded into s4.
    const ctx = mem.context();
    const summaries = ctx.filter((m) => m.role === "system" && m.content.startsWith("[Summary"));
    expect(summaries.map((m) => m.content.split("\n")[0])).toEqual(["[Summary s3 of earlier conversation]", "[Summary s4 of earlier conversation]"]);
    expect(seen[0]).toContain("Person: task 1");
    expect(summaries[0]!.content).toContain("[Exact details: links: https://example.com/t3]");
    expect(mem.recall({ id: "s4" })).toContain("combines summaries s1, s2");
    expect(mem.recall({ id: "s1" })).toContain("task 1");

    const failing = new ConversationMemory({ systemPrompt: "sys", policy: { ...policy, keepTurns: 0 }, contextWindow: 32768 });
    failing.beginTurn("hello there");
    failing.add({ role: "assistant", content: "hi!" });
    await failing.summarizeOld(async () => {
      throw new Error("model down");
    });
    expect(failing.context().find((m) => m.content.startsWith("[Summary"))!.content).toContain("Asked: hello there Answered: hi!");
  });

  it("searches only its own conversation", () => {
    const mem = new ConversationMemory({ systemPrompt: "sys", policy, contextWindow: 32768 });
    mem.beginTurn("the API key lives in vault.json");
    round(mem, 1, "token: abc123");
    expect(mem.recall({ query: "abc123" })).toContain("m3 (read result, turn 1)");
    expect(mem.recall({ query: "vault.json" })).toContain("m1 (person");
    expect(mem.recall({ query: "nowhere" })).toContain("Nothing in this conversation matches");
    expect(mem.recall({ id: "m99" })).toContain("no message m99");
  });
});

describe("MemoryStore", () => {
  it("persists sessions, keeps them separate, and resumes with compaction state", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "athena-store-"));
    const store = new MemoryStore(path.join(dir, "a.db"));
    const a = store.createSession("/work/a", "ollama:m");
    const b = store.createSession("/work/b", "ollama:m");
    expect(a.id).not.toBe(b.id);
    expect(a.workspaceHash).toBe(workspaceHash("/work/a"));

    const memA = new ConversationMemory({ systemPrompt: "sys", policy, contextWindow: 32768, store, sessionId: a.id });
    memA.beginTurn("secret plan for A");
    for (let i = 1; i <= 5; i++) round(memA, i);
    memA.context(); // compacts and persists
    const memB = new ConversationMemory({ systemPrompt: "sys", policy, contextWindow: 32768, store, sessionId: b.id });
    memB.beginTurn("plan for B");
    expect(memB.recall({ query: "secret" })).toContain("Nothing in this conversation matches");

    expect(store.latestSession("/work/b")?.id).toBe(b.id);
    expect(store.getSession(a.id)?.title).toBe("secret plan for A");

    const reopened = new ConversationMemory({ systemPrompt: "sys", policy, contextWindow: 32768, store: new MemoryStore(path.join(dir, "a.db")), sessionId: a.id });
    expect(reopened.messages).toEqual(memA.messages);
    expect(toolContents(reopened.context())).toEqual(toolContents(memA.context()));
    reopened.beginTurn("continue");
    expect(reopened.context().filter((m) => m.role === "user").map((m) => m.content)).toEqual(["secret plan for A", "continue"]);
  });
});

describe("exactDetails", () => {
  it("keeps links and file names exactly", () => {
    expect(exactDetails(["see https://x.dev/a?b=1. and edit src/app.ts and README.md"])).toBe(
      "\n[Exact details: links: https://x.dev/a?b=1; files: src/app.ts, README.md]",
    );
  });
});
