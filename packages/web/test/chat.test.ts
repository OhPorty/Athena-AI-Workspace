import { describe, expect, it } from "vitest";
import { fromHistory, mainArg, reduce, type LiveState } from "../src/chat.ts";

const empty: LiveState = { blocks: [], busy: false, contextUsed: 0, plan: [] };

describe("conversation blocks", () => {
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
});
