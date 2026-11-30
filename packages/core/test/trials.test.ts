import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { Agent } from "../src/loop/agent.ts";
import { ConversationMemory, POLICIES } from "../src/memory/memory.ts";
import { MemoryStore } from "../src/memory/store.ts";
import type { Provider } from "../src/providers/types.ts";
import { editTool, readTool, writeTool } from "../src/tools/files.ts";
import { leftover, Trials, type TrialState } from "../src/tools/trials.ts";
import type { ToolContext } from "../src/tools/types.ts";

const dir = () => fs.mkdtemp(path.join(os.tmpdir(), "athena-trials-"));

describe("changes tried in vain", () => {
  it("are kept with the conversation, also when Athena restarts in between", async () => {
    const store = new MemoryStore(path.join(await dir(), "a.db"));
    const { id } = store.createSession("/w", "m");
    const memory = () => new ConversationMemory({ systemPrompt: "s", policy: POLICIES.standard, contextWindow: 32768, store, sessionId: id });
    const first = memory();
    const t = new Trials(first.trials, (s) => first.saveTrials(s));
    t.changed({ path: "a.js", from: "0", to: "1" }); // no fault known: nothing to keep
    t.saw("blue");
    t.changed({ path: "a.js", from: "1", to: "2" });
    t.saw("blue");
    const later = memory();
    expect(later.trials).toEqual({ fault: "blue", open: [], tried: [{ path: "a.js", from: "1", to: "2" }] } satisfies TrialState);
    expect(new Trials(later.trials, (s) => later.saveTrials(s)).saw(undefined)).toEqual([{ path: "a.js", from: "1", to: "2" }]);
    expect(memory().trials).toBeUndefined();
  });

  it("are saved by the agent as it works", async () => {
    const store = new MemoryStore(path.join(await dir(), "a.db"));
    const { id } = store.createSession("/w", "m");
    const cwd = await dir();
    const memory = new ConversationMemory({ systemPrompt: "s", policy: POLICIES.standard, contextWindow: 32768, store, sessionId: id });
    const page = { name: "run_page", description: "", readOnly: true, parameters: { type: "object" as const, properties: {} }, run: async () => ({ content: "" }) };
    const provider: Provider = {
      id: "s",
      async *chat() {
        yield { type: "text", text: "ok" };
        yield { type: "done", stopReason: "end" };
      },
      listModels: async () => [],
    };
    const agent = new Agent({ provider, model: "m", tools: [page], cwd, systemPrompt: "s", ask: async () => true, memory, pageTarget: () => ({ page: "index.html" }), runPage: async () => ({ verdict: "no", faults: [{ kind: "blank", text: "blue" }], report: "blue" }) });
    for await (const _ of agent.run("go"));
    expect(JSON.parse(store.trials(id)!).fault).toContain("blue");
  });

  it("are listed by what differs; none, when none is left", async () => {
    const d = await dir();
    await fs.writeFile(path.join(d, "a.js"), "one\ntwo changed\nthree\n");
    const said = await leftover(d, [{ path: "a.js", from: "one\ntwo\nthree", to: "one\ntwo changed\nthree" }, { path: "gone.js", from: "a", to: "b" }, { path: "a.js" }]);
    expect(said).toContain('- a.js: "two" became "two changed"');
    expect(said.match(/^- /gm)).toHaveLength(1);
    expect(await leftover(d, [{ path: "a.js", from: "x", to: "not there" }])).toBe("");
  });
});

describe("a file that was only touched", () => {
  it("can be edited without reading it again; one that changed can't", async () => {
    const cwd = await dir();
    const ctx = { cwd, readFiles: new Map(), allowedRoots: [], ask: async () => true } as unknown as ToolContext;
    const f = path.join(cwd, "a.txt");
    await fs.writeFile(f, "hello\n");
    await readTool.run({ path: "a.txt" }, ctx);
    await fs.utimes(f, new Date(), new Date(Date.now() + 5000));
    expect((await editTool.run({ path: "a.txt", old_text: "hello", new_text: "bye" }, ctx)).isError).toBeFalsy();
    await fs.utimes(f, new Date(), new Date(Date.now() + 9000));
    expect((await writeTool.run({ path: "a.txt", content: "new\n" }, ctx)).isError).toBeFalsy();
    await fs.writeFile(f, "someone else\n");
    await fs.utimes(f, new Date(), new Date(Date.now() + 15000));
    expect((await editTool.run({ path: "a.txt", old_text: "someone", new_text: "x" }, ctx)).content).toContain("changed since you read it");
    expect((await writeTool.run({ path: "a.txt", content: "x" }, ctx)).content).toContain("changed since you read it");
    expect(await fs.readFile(f, "utf8")).toBe("someone else\n");
  });
});
