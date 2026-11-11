// A reply that goes round in circles is stopped as soon as it's noticed, and the turn recovers.
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { buildProfile } from "../src/adapt/profile.ts";
import { Agent, RepeatWatch, type AgentEvent } from "../src/loop/agent.ts";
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

  it("ends the reply with a clear message if it goes round in circles again right after", async () => {
    const { provider } = streaming([
      [{ type: "thinking", text: loopThought.repeat(100) }, { type: "done", stopReason: "end" }],
      [{ type: "thinking", text: loopThought.repeat(100) }, { type: "done", stopReason: "end" }],
    ]);
    const { agent } = await agentWith(provider);
    const events = await collect(agent.run("fix it"));
    expect(events.at(-1)).toMatchObject({ type: "turn_end", reason: "error", error: expect.stringContaining("kept repeating") });
  });
});
