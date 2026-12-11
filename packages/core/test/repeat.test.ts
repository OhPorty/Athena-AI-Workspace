// A reply that goes round in circles is stopped as soon as it's noticed, and the turn recovers.
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { buildProfile } from "../src/adapt/profile.ts";
import { Agent, CircleWatch, CodeWatch, RepeatWatch, type AgentEvent } from "../src/loop/agent.ts";
import type { ChatRequest, Provider, StreamEvent } from "../src/providers/types.ts";
import { coreTools } from "../src/tools/index.ts";

const loopThought = "The user wants me to continue fixing the project before building. Let me read all files first to see what's actually there, then systematically fix everything.\n</parameter>\n\n";

/** A model that streams each round in small pieces, and counts how much of a round was actually read. */
function streaming(rounds: StreamEvent[][]) {
  const requests: ChatRequest[] = [];
  let read = 0;
  const provider: Provider = {
    id: "fake",
    async *chat(req) {
      requests.push(req);
      for (const ev of rounds.shift() ?? [{ type: "text", text: "(end)" }, { type: "done", stopReason: "end" }]) {
        if ((ev.type === "thinking" || ev.type === "text") && ev.text.length > 50) {
          for (let i = 0; i < ev.text.length; i += 50) {
            read += 50;
            yield { ...ev, text: ev.text.slice(i, i + 50) };
          }
        } else yield ev;
      }
    },
    async listModels() {
      return [];
    },
  };
  return { provider, requests, read: () => read };
}

async function collect(gen: AsyncGenerator<AgentEvent>) {
  const out: AgentEvent[] = [];
  for await (const e of gen) out.push(e);
  return out;
}

async function agentWith(provider: Provider) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "athena-repeat-"));
  return { dir, agent: new Agent({ provider, model: "m", tools: coreTools, cwd: dir, systemPrompt: "s", ask: async () => true, mode: "full-auto", profile: buildProfile("ollama", { id: "big-70b" }) }) };
}

describe("a reply that repeats itself", () => {
  it("is noticed after a few repeats of the same passage, not in ordinary text", () => {
    const w = new RepeatWatch();
    expect(w.add(loopThought.repeat(2))).toBe(false); // twice isn't a loop
    expect(w.add(loopThought.repeat(8))).toBe(true);
    const prose = new RepeatWatch();
    for (let i = 0; i < 200; i++) expect(prose.add(`Step ${i}: read file_${i}.rs and check line ${i * 7} for the bug. `)).toBe(false);
  });

  it("is stopped early, the model is asked to go on, and the thought is kept only once", async () => {
    const { provider, requests, read } = streaming([
      [{ type: "thinking", text: loopThought.repeat(200) }, { type: "done", stopReason: "end" }],
      [{ type: "text", text: "Reading the files now." }, { type: "done", stopReason: "end" }],
    ]);
    const { agent } = await agentWith(provider);
    const events = await collect(agent.run("fix it"));
    expect(read()).toBeLessThan(loopThought.length * 20); // stopped long before the 200 repeats
    expect(events.some((e) => e.type === "notice" && /repeating itself/.test(e.text))).toBe(true);
    expect(requests[1]!.messages.at(-1)!.content).toContain("kept repeating the same thought");
    const kept = agent.messages.find((m) => m.role === "assistant" && (m as { thinking?: string }).thinking) as { thinking: string };
    expect(kept.thinking.split("Let me read all files first").length - 1).toBeLessThanOrEqual(2);
    expect(events.at(-1)).toEqual({ type: "turn_end", reason: "done" });
  });

  it("makes the tool call the model kept writing inside its thinking, once", async () => {
    const call = "<function=write>\n<parameter=path>\nnote.txt\n</parameter>\n<parameter=content>\nhello\n</parameter>\n</function>\n";
    const { provider } = streaming([
      [{ type: "thinking", text: (loopThought + call).repeat(50) }, { type: "done", stopReason: "end" }],
      [{ type: "text", text: "Wrote it." }, { type: "done", stopReason: "end" }],
    ]);
    const { agent, dir } = await agentWith(provider);
    const events = await collect(agent.run("write a note"));
    expect(await fs.readFile(path.join(dir, "note.txt"), "utf8")).toBe("hello");
    expect(events.filter((e) => e.type === "tool_start")).toHaveLength(1);
    expect(events.some((e) => e.type === "notice" && /the call was made/.test(e.text))).toBe(true);
  });

  it("goes round in circles again right after: those thoughts are taken out, and it goes on; a third time ends the reply", async () => {
    const loop: StreamEvent[] = [{ type: "thinking", text: loopThought.repeat(100) }, { type: "done", stopReason: "end" }];
    const ok = streaming([loop, loop.map((e) => structuredClone(e)), [{ type: "text", text: "Here it is." }, { type: "done", stopReason: "end" }]]);
    const one = await agentWith(ok.provider);
    const events = await collect(one.agent.run("fix it"));
    expect(events.at(-1)).toEqual({ type: "turn_end", reason: "done" });
    expect(JSON.stringify(ok.requests[1]!.messages)).toContain("Let me read all files first");
    expect(JSON.stringify(ok.requests[2]!.messages)).not.toContain("Let me read all files first");
    const no = streaming([loop, loop, loop].map((r) => structuredClone(r)));
    expect((await collect((await agentWith(no.provider)).agent.run("fix it"))).at(-1)).toMatchObject({ type: "turn_end", reason: "error", error: expect.stringContaining("kept repeating") });
  });

  // The same ground in other words: sentences out of a small stock, in changing order, with changing numbers.
  const STOCK = [
    "the terrain at this point is above the camera so it should be visible from here", "wait, the view matrix has its translation in the last column of the matrix",
    "so the camera looks along the positive axis and the terrain lies in front of it", "let me be more careful about how the rows and columns are stored in memory",
    "if the point is in front of the camera then its depth has to be a positive number", "but the report says that none of the points of the terrain are inside of the view",
  ];
  const circling = (n: number) => Array.from({ length: n }, (_, i) => `${STOCK[(i * 7 + (i % 5)) % 6]} with ${(i * 13) % 97}.${i}. ${i % 4 ? "" : `Number ${i} again. `}`).join("\n");
  const fresh = (n: number) => Array.from({ length: n * 12 }, (_, i) => `w${String.fromCharCode(97 + (i % 26))}${String.fromCharCode(97 + (Math.floor(i / 26) % 26))}${String.fromCharCode(97 + (Math.floor(i / 676) % 26))} `).join("");
  const feed = (text: string, size = 37) => {
    const w = new CircleWatch();
    for (let i = 0; i < text.length; i += size) if (w.add(text.slice(i, i + size))) return i;
    return -1;
  };

  it("is noticed when a thought goes over the same ground in other words, not when it is only long", () => {
    expect(feed(circling(400))).toBeGreaterThan(0);
    expect(new RepeatWatch().add(circling(400))).toBe(false); // not word for word
    const whole = feed(circling(400), 37);
    for (const size of [1, 5, 200]) expect(Math.abs(feed(circling(400), size) - whole), `pieces of ${size}`).toBeLessThan(250); // however it arrives
    expect(feed(fresh(1500))).toBe(-1);
    // Going back over something once or twice is ordinary.
    expect(feed(fresh(300) + circling(60) + fresh(300).replaceAll("w", "v") + circling(60))).toBe(-1);
  });

  it("a circling thought is stopped, and the model is pointed at working it out by running something", async () => {
    const { provider, requests } = streaming([
      [{ type: "thinking", text: circling(2000) }, { type: "done", stopReason: "end" }],
      [{ type: "text", text: "It's the matrix." }, { type: "done", stopReason: "end" }],
    ]);
    const { agent } = await agentWith(provider);
    const events = await collect(agent.run("fix it"));
    expect(requests[1]!.messages.at(-1)!.content).toMatch(/going over the same ground.*short script/);
    const kept = agent.messages.find((m) => m.role === "assistant" && (m as { thinking?: string }).thinking) as { thinking: string };
    expect(kept.thinking.length).toBeLessThan(1700);
    expect(events.at(-1)).toEqual({ type: "turn_end", reason: "done" });
  });
});

describe("code written out in a thought", () => {
  const draft = (n: number) => ["```ts", ...Array.from({ length: n }, (_, i) => `export const node${i} = { id: "n${i}", respawn: ${i} };`), "```"].join("\n");

  it("is noticed once it is code, fenced or not, and not while the design is in words", () => {
    const words = new CodeWatch();
    const design = Array.from({ length: 80 }, (_, i) => `Step ${i}: the registry keeps each node by id, and nodes.ts places them per chunk with a seeded generator.`).join("\n");
    expect(words.add(design + "\n")).toBe(false);
    const fenced = new CodeWatch();
    expect(fenced.add(draft(20) + "\n")).toBe(false);
    expect(fenced.add(draft(25) + "\n")).toBe(true);
    const bare = new CodeWatch();
    const code = Array.from({ length: 45 }, (_, i) => (i % 3 === 0 ? `function f${i}(a: number) {` : i % 3 === 1 ? `  return a + ${i};` : "}")).join("\n");
    expect(bare.add(code + "\n")).toBe(true);
  });

  it("is stopped, the model is asked to write it to the file, and the turn goes on", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "athena-draft-"));
    const requests: ChatRequest[] = [];
    let n = 0;
    const provider: Provider = {
      id: "s",
      async *chat(req): AsyncIterable<StreamEvent> {
        requests.push(structuredClone({ ...req, signal: undefined }));
        n++;
        if (n === 1) {
          yield { type: "thinking", text: "The design: a registry of node defs.\n" };
          // Streamed in pieces, as a model writes it; nothing after the stop is taken.
          for (const line of draft(60).split("\n")) yield { type: "thinking", text: `${line}\n` };
          yield { type: "tool_call", call: { id: "late", name: "bash", args: { command: "touch late" } } };
          yield { type: "done", stopReason: "tool_calls" };
        } else if (n === 2) {
          // Right after the stop it may think in code once more: that round runs as it is.
          yield { type: "thinking", text: draft(50) + "\n" };
          yield { type: "tool_call", call: { id: "w", name: "write", args: { path: "resources.ts", content: draft(60) } } };
          yield { type: "done", stopReason: "tool_calls" };
        } else {
          yield { type: "text", text: "Wrote resources.ts." };
          yield { type: "done", stopReason: "end" };
        }
      },
      listModels: async () => [],
    };
    const agent = new Agent({ provider, model: "m", tools: coreTools, cwd: dir, systemPrompt: "s", ask: async () => true, mode: "full-auto", profile: buildProfile("ollama", { id: "big-70b" }) });
    const events: AgentEvent[] = [];
    for await (const ev of agent.run("build step 1")) events.push(ev);
    expect(events.find((e) => e.type === "notice")).toMatchObject({ text: "Athena was writing code in its thinking, so it was stopped and asked to write it to the file." });
    expect(events.at(-1)).toMatchObject({ type: "turn_end", reason: "done" });
    // The call after the stop was never made; the file was written.
    expect(await fs.stat(path.join(dir, "late")).then(() => true, () => false)).toBe(false);
    expect(await fs.readFile(path.join(dir, "resources.ts"), "utf8")).toContain("node59");
    const second = JSON.stringify(requests[1]!.messages);
    expect(second).toContain("You were writing the code out in your thinking. Write it with write or edit now instead");
    expect(second).toContain("stopped here: code goes into the file with write or edit");
    expect(requests).toHaveLength(3);
  });
});
