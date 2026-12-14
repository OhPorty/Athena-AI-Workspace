import { describe, expect, it } from "vitest";
import type { AgentEvent } from "@athena/core";
import { fromHistory, mainArg, mergeDeltas, reduce, type LiveState } from "../src/chat.ts";
import { readRate, writeRate } from "../src/run.ts";

const empty: LiveState = { blocks: [], busy: false, contextUsed: 0, plan: [] };

describe("conversation blocks", () => {
  it("shows the pictures the model looked at, where it looked at them, live and when the conversation is opened again", () => {
    const blocks = fromHistory([
      { role: "user", content: "make a page" },
      { role: "assistant", content: "", toolCalls: [{ id: "p1", name: "run_page", args: { page: "index.html" } }] },
      { role: "tool", toolCallId: "p1", toolName: "run_page", content: "It ran.", images: [{ mediaType: "image/jpeg", ref: "ab.jpg" }] },
      { role: "user", content: "[Before you finish: the picture is what the page looks like now.]", images: [{ mediaType: "image/jpeg", ref: "cd.jpg" }] },
      { role: "assistant", content: "Done." },
    ]);
    expect(blocks.map((b) => b.k)).toEqual(["user", "tool", "looked", "looked", "assistant"]);
    expect(blocks[2]).toMatchObject({ text: "Athena looked at what the page looks like", images: [{ src: "/api/blobs/ab.jpg" }] });
    expect(blocks[3]).toMatchObject({ images: [{ src: "/api/blobs/cd.jpg" }] });
    const live = reduce(empty, { type: "event", event: { type: "looked", images: [{ ref: "ef.png", mediaType: "image/png" }], from: "read" } as AgentEvent });
    expect(live.blocks.at(-1)).toMatchObject({ k: "looked", text: "Athena looked at an image", images: [{ src: "/api/blobs/ef.png" }] });
  });

  it("builds blocks from saved history, pairing tool calls with results and hiding internal notes", () => {
    const blocks = fromHistory([
      { role: "system", content: "sys" },
      { role: "user", content: "fix it" },
      { role: "assistant", content: "Looking.", thinking: "hmm", toolCalls: [{ id: "c1", name: "read", args: { path: "a.py" } }] },
      { role: "tool", toolCallId: "c1", toolName: "read", content: "1\tx = 1", isError: false },
      { role: "user", content: "[Your last reply was empty. Continue the task.]" },
      { role: "assistant", content: "Fixed." },
    ]);
    expect(blocks.map((b) => b.k)).toEqual(["user", "thinking", "assistant", "tool", "note", "assistant"]);
    expect(blocks[4]).toMatchObject({ text: "Athena's reply came back empty, so it was asked to continue." });
    expect(blocks[3]).toMatchObject({ k: "tool", name: "read", result: "1\tx = 1", running: false });
  });

  it("shows a reminder that came as a call's result as the same note", () => {
    const blocks = fromHistory([
      { role: "user", content: "go" },
      { role: "assistant", content: "Done.", toolCalls: [{ id: "reminder-2", name: "reminder", args: {} }] },
      { role: "tool", toolCallId: "reminder-2", toolName: "reminder", content: "[You changed a.js and nothing has run successfully since.]" },
      { role: "assistant", content: "Ran it." },
      { role: "user", content: "[Some files don't fit together yet:\n- pages/[id].js imports x from b.js.]" },
    ]);
    expect(blocks.map((b) => b.k)).toEqual(["user", "assistant", "note", "assistant", "note"]);
    expect(blocks[2]).toMatchObject({ text: "Athena was reminded to run what it changed before finishing." });
  });

  it("streams text into one live block and closes it when a tool starts", () => {
    let s = reduce(empty, { type: "turn_start" });
    s = reduce(s, { type: "event", event: { type: "text", text: "Hel" } });
    s = reduce(s, { type: "event", event: { type: "text", text: "lo" } });
    expect(s.blocks).toMatchObject([{ k: "assistant", text: "Hello", live: true }]);
    s = reduce(s, { type: "event", event: { type: "tool_start", call: { id: "t", name: "bash", args: { command: "ls" } } } });
    s = reduce(s, { type: "event", event: { type: "tool_end", call: { id: "t", name: "bash", args: { command: "ls" } }, result: { content: "a\nb" }, ms: 5 } });
    expect(s.blocks).toMatchObject([{ k: "assistant", live: false }, { k: "tool", running: false, result: "a\nb" }]);
    s = reduce(s, { type: "event", event: { type: "round_end", stopReason: "end", usage: { inputTokens: 900, outputTokens: 100 } } });
    expect(s.contextUsed).toBe(1000);
  });

  it("ends a stopped turn cleanly", () => {
    let s = reduce(empty, { type: "turn_start" });
    s = reduce(s, { type: "event", event: { type: "tool_start", call: { id: "t", name: "bash", args: { command: "sleep 9" } } } });
    s = reduce(s, { type: "event", event: { type: "turn_end", reason: "aborted" } });
    expect(s.busy).toBe(false);
    expect(s.blocks).toMatchObject([{ k: "tool", running: false }, { k: "note", text: "Stopped." }]);
  });

  it("shows the useful argument of a call", () => {
    expect(mainArg({ command: "npm  test" })).toBe("npm test");
    expect(mainArg({ kind: "explore", description: "find x", prompt: "..." })).toBe("find x");
  });

  it("keeps one live plan card per turn and rebuilds it, and page cards, from history", () => {
    let st = reduce(empty, { type: "user", text: "do it" });
    st = reduce(st, { type: "event", event: { type: "plan", steps: [{ text: "Read", status: "pending" }, { text: "Fix", status: "pending" }] } });
    st = reduce(st, { type: "event", event: { type: "tool_start", call: { id: "t", name: "read", args: { path: "a" } } } });
    st = reduce(st, { type: "event", event: { type: "plan", steps: [{ text: "Read", status: "done" }, { text: "Fix", status: "in_progress" }] } });
    const plans = st.blocks.filter((b) => b.k === "plan");
    expect(plans).toHaveLength(1);
    expect((plans[0] as { steps: { status: string }[] }).steps.map((s) => s.status)).toEqual(["done", "in_progress"]);

    const history = fromHistory([
      { role: "user", content: "review it" },
      { role: "assistant", content: "", toolCalls: [{ id: "p", name: "propose_plan", args: { summary: "x", steps: ["Look", "Write"] } }] },
      { role: "tool", toolCallId: "p", toolName: "propose_plan", content: "Approved." },
      { role: "assistant", content: "", toolCalls: [{ id: "d", name: "todo", args: { steps: [{ text: "Look", status: "done" }, { text: "Write", status: "done" }] } }] },
      { role: "tool", toolCallId: "d", toolName: "todo", content: "ok" },
      { role: "assistant", content: "", toolCalls: [{ id: "g", name: "page", args: { title: "Review", kind: "review" } }] },
      { role: "tool", toolCallId: "g", toolName: "page", content: 'Made the page pages/review.html ("Review"); the person sees it now.' },
      { role: "assistant", content: "Done." },
    ]);
    const plan = history.filter((b) => b.k === "plan");
    expect(plan).toHaveLength(1);
    expect((plan[0] as { steps: { status: string }[] }).steps.every((s) => s.status === "done")).toBe(true);
    expect(history.find((b) => b.k === "page")).toMatchObject({ path: "pages/review.html", title: "Review" });
  });
});

describe("messages sent elsewhere", () => {
  it("a message sent from the terminal shows on the website; one sent here isn't shown twice", () => {
    let st = reduce(empty, { type: "turn_start", text: "from the terminal" });
    expect(st.blocks.map((b) => (b.k === "user" ? b.text : b.k))).toEqual(["from the terminal"]);
    st = reduce(st, { type: "event", event: { type: "turn_end", reason: "done" } });
    st = reduce(st, { type: "user", text: "from here" });
    st = reduce(st, { type: "turn_start", text: "from here" });
    expect(st.blocks.filter((b) => b.k === "user")).toHaveLength(2);
  });
});

describe("streamed text taken a frame at a time", () => {
  it("comes out the same as event by event, with each run of pieces joined once", () => {
    const events: AgentEvent[] = [
      { type: "thinking", text: "Let me " },
      { type: "thinking", text: "look." },
      { type: "tool_start", call: { id: "c1", name: "read", args: { path: "a.ts" } } },
      { type: "tool_end", call: { id: "c1", name: "read", args: { path: "a.ts" } }, result: { content: "x" }, ms: 1 },
      { type: "text", text: "It " },
      { type: "text", text: "works" },
      { type: "text", text: "." },
    ];
    expect(mergeDeltas(events).map((e) => e.type)).toEqual(["thinking", "tool_start", "tool_end", "text"]);
    const start: LiveState = { blocks: [], busy: true, contextUsed: 0, plan: [] };
    const oneByOne = events.reduce((s, event) => reduce(s, { type: "event", event }), start);
    const atOnce = reduce(start, { type: "events", events });
    const strip = (s: LiveState) => s.blocks.map(({ id: _id, ...b }) => b);
    expect(strip(atOnce)).toEqual(strip(oneByOne));
    expect(strip(atOnce).at(-1)).toEqual({ k: "assistant", text: "It works.", live: true });
  });
});

describe("what the turn is doing right now", () => {
  const ev = (event: AgentEvent) => ({ type: "event" as const, event });
  it("follows the step from sending to reading, thinking, writing and tools, and keeps the last step's numbers", () => {
    let s = reduce(empty, { type: "turn_start", text: "go" });
    expect(s.run?.phase).toBe("between");
    s = reduce(s, ev({ type: "round_start", tokens: 900, systemTokens: 300, toolTokens: 200 }));
    expect(s.run).toMatchObject({ phase: "waiting", steps: 1, prompt: { tokens: 900, systemTokens: 300, toolTokens: 200 } });
    s = reduce(s, ev({ type: "engine", reading: { processed: 500, total: 1100, cached: 300, ms: 100 } }));
    expect(s.run).toMatchObject({ phase: "reading", reading: { processed: 500 } });
    expect(readRate(s.run!)).toBeUndefined(); // too soon to say
    s = reduce(s, ev({ type: "engine", reading: { processed: 1100, total: 1100, cached: 300, ms: 400 } }));
    expect(readRate(s.run!)).toBe(2000);
    s = reduce(s, { type: "events", events: [{ type: "thinking", text: "hmm" }, { type: "engine", written: { tokens: 40, ms: 1000 } }] });
    expect(s.run?.phase).toBe("thinking");
    expect(writeRate(s.run!)).toEqual({ perSec: 40, estimated: false });
    s = reduce(s, ev({ type: "tool_start", call: { id: "1", name: "bash", args: {} } }));
    expect(s.run).toMatchObject({ phase: "tool", tool: "bash" });
    s = reduce(s, ev({ type: "round_end", stopReason: "tool_calls", usage: { inputTokens: 1100, cachedTokens: 300, outputTokens: 60 } }));
    expect(s.run?.last).toMatchObject({ input: 1100, cached: 300, output: 60 });
    s = reduce(s, ev({ type: "round_start", tokens: 1000, systemTokens: 300, toolTokens: 200 }));
    expect(s.run).toMatchObject({ steps: 2, reading: undefined, written: undefined, chars: 0 });
    s = reduce(s, ev({ type: "turn_end", reason: "done" }));
    expect(s.run?.phase).toBe("idle");
    expect(s.blocks.filter((b) => b.k === "user")).toHaveLength(1); // the live view's events add nothing to the conversation
  });
});
