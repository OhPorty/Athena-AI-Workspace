import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ConversationMemory, POLICIES, type CompactionPolicy } from "../src/memory/memory.ts";
import { MemoryStore, workspaceHash } from "../src/memory/store.ts";
import { exactDetails } from "../src/memory/summarize.ts";
import type { Message } from "../src/providers/types.ts";

const policy: CompactionPolicy = { ...POLICIES.small, budgetShare: 0.6 };

/** Simulate one round: an assistant call and its result. */
function round(mem: ConversationMemory, i: number, content = `output ${i}`) {
  mem.add({ role: "assistant", content: "", toolCalls: [{ id: `c${i}`, name: "read", args: { path: `f${i}.txt` } }] });
  // Each result its own text (filler that only takes up room would otherwise be the same line as the last one's).
  const own = content.length >= 1000 ? `${i}:${content.slice(String(i).length + 1)}` : content;
  mem.add({ role: "tool", toolCallId: `c${i}`, toolName: "read", content: own });
}

const toolContents = (msgs: Message[]) => msgs.filter((m) => m.role === "tool").map((m) => m.content);

describe("ConversationMemory: current turn", () => {
  it("clears nothing while the prompt is within its budget, however many results there are", () => {
    const mem = new ConversationMemory({ systemPrompt: "sys", policy, contextWindow: 32768 });
    mem.beginTurn("do it");
    for (let i = 1; i <= 60; i++) round(mem, i, "x".repeat(600)); // about 11k of a 19k budget
    expect(toolContents(mem.context()).every((c) => c.length === 600)).toBe(true);
  });

  it("past its budget clears enough to be worth it, oldest first, and keeps the prefix stable until the next time", () => {
    const mem = new ConversationMemory({ systemPrompt: "sys", policy, contextWindow: 32768 });
    mem.beginTurn("do it");
    let n = 0;
    while (!toolContents(mem.context()).some((c) => c.startsWith("[read output cleared"))) round(mem, ++n, "y".repeat(3500));
    const first = mem.context();
    const cleared = toolContents(first).map((c) => c.startsWith("[read output cleared"));
    expect(cleared.lastIndexOf(true)).toBe(cleared.filter(Boolean).length - 1); // the oldest, in one stretch
    expect(cleared.slice(-2)).toEqual([false, false]);
    expect(mem.lastSize.tokens).toBeLessThan(32768 * 0.6 * 0.65); // well below: it won't be needed again at once
    expect(first[0]!.content).toContain("recall tool");
    for (let k = 0; k < 4; k++) {
      round(mem, ++n, "y".repeat(3500));
      expect(mem.context().slice(0, first.length)).toEqual(first);
    }
  });

  it("leaves small results alone: clearing them saves nothing and makes the whole prompt be read again", () => {
    // What happened: seven refused reads and two listings were the oldest, and were cleared at a cost of 152 seconds.
    const mem = new ConversationMemory({ systemPrompt: "sys", policy, contextWindow: 32768 });
    mem.beginTurn("fix it");
    for (let i = 1; i <= 9; i++) round(mem, i, "The person declined access.");
    for (let i = 10; i <= 30; i++) round(mem, i, "z".repeat(3500));
    const out = toolContents(mem.context());
    expect(out.slice(0, 9)).toEqual(Array(9).fill("The person declined access."));
    expect(out[9]).toContain("cleared");
  });

  it("goes by what the engine counts, and never holds more than a set size however large the window", () => {
    const fill = (mem: ConversationMemory, n: number) => {
      mem.beginTurn("go");
      for (let i = 0; i < n; i++) round(mem, i, "x".repeat(3500));
    };
    const any = (mem: ConversationMemory) => toolContents(mem.context()).some((c) => c.includes("cleared"));
    const a = new ConversationMemory({ systemPrompt: "s", policy, contextWindow: 32768 });
    fill(a, 17); // about 17k estimated, below 19.6k
    expect(any(a)).toBe(false);
    for (let k = 0; k < 6; k++) a.calibrate(Math.round((a.lastSize.tokens / 1) * 1.0) + 4000); // the engine counts more
    expect(any(a)).toBe(true);
    const b = new ConversationMemory({ systemPrompt: "s", policy, contextWindow: 32768 });
    fill(b, 17);
    b.context();
    b.calibrate(500); // an engine that leaves out what was cached
    expect(any(b)).toBe(false);
    const big = new ConversationMemory({ systemPrompt: "s", policy: POLICIES.large, contextWindow: 1_000_000 });
    fill(big, 200);
    expect(any(big)).toBe(true);
    expect(big.lastSize.tokens).toBeLessThan(80_000);
  });

  it("shortens big arguments of calls whose output was cleared", () => {
    const mem = new ConversationMemory({ systemPrompt: "sys", policy, contextWindow: 32768 });
    mem.beginTurn("write it");
    mem.add({ role: "assistant", content: "", toolCalls: [{ id: "w", name: "write", args: { path: "big.py", content: "x".repeat(5000) } }] });
    mem.add({ role: "tool", toolCallId: "w", toolName: "write", content: "Created big.py" });
    for (let i = 1; i <= 24; i++) round(mem, i, "x".repeat(3500));
    const call = mem.context().find((m) => m.role === "assistant" && m.toolCalls?.[0]?.id === "w") as Extract<Message, { role: "assistant" }>;
    expect(call.toolCalls![0]!.args).toEqual({ path: "big.py" }); // nothing in its place that could be taken for the content
    expect(mem.context().find((m) => m.role === "tool" && m.toolCallId === "w")!.content).toContain("recall id m3 shows it, m2 the whole call");
    expect(mem.recall({ id: "m2" })).toContain("x".repeat(100));
  });

  it("clears the newer results too, all but the latest, before a prompt would go past the window", () => {
    const mem = new ConversationMemory({ systemPrompt: "sys", policy, contextWindow: 8192 });
    mem.beginTurn("read them");
    // Each result within its share of the window, but with many tools described the newest two no longer fit.
    for (let i = 1; i <= 4; i++) round(mem, i, "x".repeat(3300));
    const out = mem.context(5900);
    expect(mem.lastSize.tokens + 5900).toBeLessThanOrEqual(8192 - 1024);
    // The latest result stays whole, word for word; the one before it is cleared, not shortened.
    const tools = toolContents(out);
    expect(tools.at(-1)).toBe(`4:${"x".repeat(3298)}`);
    expect(tools.at(-2)).toMatch(/^\[read output cleared/);
    expect(tools.some((c) => c.includes("characters cut here"))).toBe(false);
  });

  it("past what fits, gives up the thinking before any result is shortened", () => {
    const mem = new ConversationMemory({ systemPrompt: "sys", policy, contextWindow: 8192 });
    mem.beginTurn("read it");
    const thought = Array.from({ length: 900 }, (_, i) => `consider ${i}`).join(", ");
    mem.add({ role: "assistant", content: "", thinking: thought, toolCalls: [{ id: "c1", name: "read", args: { path: "f.txt" } }] });
    mem.add({ role: "tool", toolCallId: "c1", toolName: "read", content: "y".repeat(3300) });
    const out = mem.context(5000);
    expect(mem.lastSize.tokens + 5000).toBeLessThanOrEqual(8192 - 1024);
    expect(toolContents(out)[0]).toBe("y".repeat(3300));
    expect(out.some((m) => m.role === "assistant" && m.thinking)).toBe(false);
  });

  it("clips one huge result, and clears all but the newest when that is what it takes", () => {
    const mem = new ConversationMemory({ systemPrompt: "sys", policy, contextWindow: 4000 });
    mem.beginTurn("go");
    round(mem, 1, "y".repeat(20_000));
    expect(toolContents(mem.context())[0]).toContain("characters cut here to save space; recall id m3");
    for (let i = 2; i <= 6; i++) round(mem, i, "z".repeat(3000));
    expect(toolContents(mem.context()).filter((c) => c.startsWith("[read output cleared"))).toHaveLength(4);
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
    expect(ctx[2]!.content).toBe("Fixed it.");
    // Athena's note goes with the request, not in the model's words (a model copied it as its whole answer).
    expect(ctx[1]!.content).toContain("you used read f1.txt");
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
    const asks = reopened.context().filter((m) => m.role === "user");
    expect(asks.map((m) => m.content.split("\n\n[Athena's note")[0])).toEqual(["secret plan for A", "continue"]);
    expect(asks[0]!.content).toContain("[Athena's note: to answer this, you used");
  });
});

describe("exactDetails", () => {
  it("keeps links and file names exactly", () => {
    expect(exactDetails(["see https://x.dev/a?b=1. and edit src/app.ts and README.md"])).toBe(
      "\n[Exact details: links: https://x.dev/a?b=1; files: src/app.ts, README.md]",
    );
  });
});

describe("a reply that only repeats Athena's note on a turn", () => {
  it("counts as no reply; real words around a repeated note are kept", async () => {
    const { withoutTurnNotes } = await import("../src/memory/memory.ts");
    expect(withoutTurnNotes("[Tools used in this turn: glob **/*.rs. Details: recall ids m96-m131.]")).toBe("");
    expect(withoutTurnNotes("[Athena's note: to answer this, you used glob. Details: recall ids m1-m3.]")).toBe("");
    expect(withoutTurnNotes("Built it.\n\n[Tools used in this turn: bash cargo build. Details: recall ids m1-m2.]")).toBe("Built it.");
    expect(withoutTurnNotes("  Plain answer, [with brackets].  ")).toBe("  Plain answer, [with brackets].  ");
  });
});

describe("a long line a result of this turn already had", () => {
  it("is replaced by where to find it, keeping the rest; a new turn starts over", () => {
    const mem = new ConversationMemory({ systemPrompt: "sys", policy, contextWindow: 65536 });
    const features = "help: available features: " + Array.from({ length: 400 }, (_, i) => `Win32_Feature_${i}`).join(", ");
    mem.beginTurn("build it");
    for (const [id, missing] of [["a", "D3DCompiler"], ["b", "MediaFoundation_Transform"]] as const) {
      mem.add({ role: "assistant", content: "", toolCalls: [{ id, name: "bash", args: { command: "cargo check" } }] });
      mem.add({ role: "tool", toolCallId: id, toolName: "bash", content: `error: windows has no feature ${missing}\n${features}\n[Exit code 101]` });
    }
    const results = mem.messages.filter((m) => m.role === "tool").map((m) => m.content);
    expect(results[0]).toContain(features);
    expect(results[1]).not.toContain(features);
    expect(results[1]).toContain("MediaFoundation_Transform");
    expect(results[1]).toMatch(/\[The same \d+-character line as in an earlier result of this turn \(recall id m\d+\)\.\]/);
    mem.beginTurn("again");
    mem.add({ role: "assistant", content: "", toolCalls: [{ id: "c", name: "bash", args: { command: "cargo check" } }] });
    mem.add({ role: "tool", toolCallId: "c", toolName: "bash", content: features });
    expect(mem.messages.filter((m) => m.role === "tool").at(-1)!.content).toBe(features);
  });
});


describe("working notes", () => {
  it("are kept and dropped by id, go with each turn's request, and last across turns and a reload", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "athena-notes-"));
    const store = new MemoryStore(path.join(dir, "a.db"));
    const s = store.createSession("/work/a", "ollama:m");
    const mem = new ConversationMemory({ systemPrompt: "sys", policy: POLICIES.standard, contextWindow: 32768, store, sessionId: s.id });
    mem.beginTurn("phase 5");
    const added = mem.updateNotes({ add: ["xp.ts exports xpForLevel(level, maxLevel = 99, scale = 0.5)", "bus.ts: emit/on, typed events"], drop: [] });
    expect(added.ok).toBe(true);
    expect(added.text).toMatch(/^Kept n1-n2\. /);
    expect(added.text).toContain("this list stays in view until you change them");
    expect(mem.updateNotes({ add: ["skills.json has 23 skills"], drop: ["n2", "n9"] }).text).toMatch(/^Kept n3, dropped 1\. There was no note n9\./);
    // Within the turn the request stays as it was (the notes come in the tool's results).
    expect(mem.context().find((m) => m.role === "user")!.content).toBe("phase 5");
    // The next turn's request has them, and keeps the same text all turn even as the notes change.
    mem.beginTurn("go on");
    const ask = () => mem.context().filter((m) => m.role === "user").at(-1)!.content;
    expect(ask()).toBe("go on\n\n[Athena: your working notes from earlier (kept with working_notes; not from the person):\nn1 (turn 1). xp.ts exports xpForLevel(level, maxLevel = 99, scale = 0.5)\nn3 (turn 1). skills.json has 23 skills]");
    const before = ask();
    mem.updateNotes({ add: ["more"], drop: [] });
    expect(ask()).toBe(before);
    const reopened = new ConversationMemory({ systemPrompt: "sys", policy: POLICIES.standard, contextWindow: 32768, store: new MemoryStore(path.join(dir, "a.db")), sessionId: s.id });
    expect(reopened.workingNotes.map((n) => n.id)).toEqual([1, 3, 4]);
    expect(reopened.updateNotes({ add: ["one more"], drop: [] }).text).toMatch(/^Kept n5\./);
  });

  it("are listed whole every time, not kept twice, and show how old they are", () => {
    const mem = new ConversationMemory({ systemPrompt: "sys", policy: POLICIES.standard, contextWindow: 32768 });
    mem.beginTurn("x");
    const long = `PHASE 6 PLAN: ${"step details ".repeat(100)}`.trim();
    const call = (i: number, text: string) => {
      mem.add({ role: "assistant", content: "", toolCalls: [{ id: `c${i}`, name: "working_notes", args: {} }] });
      mem.add({ role: "tool", toolCallId: `c${i}`, toolName: "working_notes", content: text });
    };
    call(1, mem.updateNotes({ add: [long], drop: [] }).text);
    const again = mem.updateNotes({ add: [long, "main.ts: giveStarterKit at 112"], drop: [] });
    expect(again.text).toMatch(/^Kept n2\. Already noted: n1\./);
    call(2, again.text);
    // The second list has the long note whole, not a pointer to the first.
    expect(mem.context().at(-1)!.content).toContain(long);
    expect(mem.context().at(-1)!.content).not.toContain("The same");
    mem.beginTurn("next");
    mem.updateNotes({ add: ["new one"], drop: [] });
    expect(mem.updateNotes({ add: [], drop: [] }).text).toContain(`n1 (turn 1). ${long}\nn2 (turn 1). main.ts: giveStarterKit at 112\nn3. new one`);
  });

  it("stay in view in their latest list when older output is cleared", () => {
    const mem = new ConversationMemory({ systemPrompt: "sys", policy: POLICIES.standard, contextWindow: 6144 });
    mem.beginTurn("x");
    const call = (i: number, name: string, content: string) => {
      mem.add({ role: "assistant", content: "", toolCalls: [{ id: `c${i}`, name, args: {} }] });
      mem.add({ role: "tool", toolCallId: `c${i}`, toolName: name, content });
    };
    call(1, "working_notes", mem.updateNotes({ add: ["first fact ".repeat(30)], drop: [] }).text);
    call(2, "working_notes", mem.updateNotes({ add: ["second fact ".repeat(30)], drop: [] }).text);
    for (let i = 3; i <= 9; i++) call(i, "read", Array.from({ length: 30 }, (_, n) => `line ${i}.${n} ${"y".repeat(60)}`).join("\n"));
    const results = mem.context().filter((m) => m.role === "tool").map((m) => m.content);
    expect(results[0]).toContain("cleared to save space");
    expect(results[1]).toMatch(/^Kept n2\./);
  });

  it("keep to their share of the window, and a change past it changes nothing", () => {
    const mem = new ConversationMemory({ systemPrompt: "sys", policy: POLICIES.standard, contextWindow: 8192 });
    mem.beginTurn("x");
    expect(mem.updateNotes({ add: ["a".repeat(1500)], drop: [] }).ok).toBe(true);
    const refused = mem.updateNotes({ add: ["b".repeat(1500)], drop: [] });
    expect(refused.ok).toBe(false);
    expect(refused.text).toContain("Nothing was changed");
    expect(mem.workingNotes).toHaveLength(1);
    expect(mem.updateNotes({ add: ["b".repeat(1500)], drop: ["n1"] }).ok).toBe(true);
  });

  it("never give an id twice, so an old id can't name a new note, also after a reload", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "athena-notes-ids-"));
    const store = new MemoryStore(path.join(dir, "a.db"));
    const s = store.createSession("/work/a", "ollama:m");
    const mem = new ConversationMemory({ systemPrompt: "sys", policy: POLICIES.standard, contextWindow: 32768, store, sessionId: s.id });
    mem.beginTurn("x");
    mem.updateNotes({ add: ["a", "b"], drop: [] });
    mem.updateNotes({ add: [], drop: ["n1", "n2"] });
    expect(mem.updateNotes({ add: ["c"], drop: [] }).text).toMatch(/^Kept n3\./);
    expect(mem.updateNotes({ add: [], drop: ["n1"] }).text).toMatch(/^No change\. There was no note n1\./);
    expect(mem.updateNotes({ add: [], drop: ["m12"] }).text).toContain("(m12 is a message id, for recall; note ids look like n3. Cleared output needs nothing dropped.)");
    mem.updateNotes({ add: [], drop: ["n3"] });
    const reopened = new ConversationMemory({ systemPrompt: "sys", policy: POLICIES.standard, contextWindow: 32768, store: new MemoryStore(path.join(dir, "a.db")), sessionId: s.id });
    expect(reopened.updateNotes({ add: ["d"], drop: [] }).text).toMatch(/^Kept n4\./);
  });
});
