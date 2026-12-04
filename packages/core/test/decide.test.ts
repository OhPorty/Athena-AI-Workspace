import { describe, expect, it } from "vitest";
import { asDecision, decideWithChat, framed, letterOf, type Question } from "../src/research/decide.ts";
import type { ChatRequest, Provider, StreamEvent } from "../src/providers/types.ts";

const yesNo: Question = { type: "noul", instructions: "Is `a` the letter x?", criteria: { true: "yes", false: "no" } };
const three: Question = { type: "choice", instructions: "How do `a` and `b` relate?", criteria: { agree: "same", contradict: "conflict", unrelated: "different" } };

function fake(opts: { choose?: Record<string, number>; text?: string }): Provider & { asked: ChatRequest[] } {
  const asked: ChatRequest[] = [];
  return {
    id: "fake",
    asked,
    ...(opts.choose ? { choose: async () => opts.choose } : {}),
    async *chat(req: ChatRequest): AsyncIterable<StreamEvent> {
      asked.push(req);
      yield { type: "text", text: opts.text ?? "" };
      yield { type: "done", stopReason: "end" };
    },
    listModels: async () => [],
  } as Provider & { asked: ChatRequest[] };
}

describe("System 1 on any engine", () => {
  it("frames a question as lettered options and reads the letters' likelihoods as the decision", async () => {
    const { messages, options } = framed({ a: "x" }, three);
    expect(options).toEqual(["agree", "contradict", "unrelated"]);
    expect(messages[1]!.content).toContain("A. same\nB. conflict\nC. different");
    const d = await decideWithChat(fake({ choose: { A: 0.6, B: 0.3 } }), "m", { a: "x" }, { q: yesNo, r: three });
    expect(d.q!.noul).toBeCloseTo(0.6 / 0.9);
    expect(d.r!.probabilities!.agree).toBeCloseTo(0.6 / 0.9);
    expect(d.r!.probabilities!.unrelated).toBe(0);
  });

  it("takes the answer as certain from an engine that reports no likelihoods, with thinking off", async () => {
    const p = fake({ text: " B." });
    const d = await decideWithChat(p, "m", { a: "y" }, { q: yesNo });
    expect(d.q!.noul).toBe(0);
    expect(p.asked[0]!.thinking).toBe("off");
    await expect(decideWithChat(fake({ text: "maybe" }), "m", { a: "y" }, { q: yesNo })).rejects.toThrow("not one of A, B");
  });

  it("reads a letter from the usual ways of answering", () => {
    expect(letterOf("A", 2)).toBe("A");
    expect(letterOf("Answer: B", 2)).toBe("B");
    expect(letterOf("C", 2)).toBeUndefined();
    expect(asDecision(yesNo, ["true", "false"], {}).noul).toBe(0.5);
  });
});
