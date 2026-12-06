// System 1 on any engine: research's quick judgments (is this page on topic, does this quote state the claim, do two
// sources agree), asked of any chat model. Each question's options are lettered and the model answers with a letter;
// the probability of each option is the likelihood of its letter as the first word of the answer, where the engine
// reports likelihoods (llama-server, vLLM, OpenAI, ...), otherwise the answer given counts as certain.

import type { Message, Provider } from "../providers/types.ts";
import type { Decision } from "./pipeline.ts";

export interface Question {
  /** noul: yes or no (criteria true / false), answered as the probability of yes; choice: one of several. */
  type: "noul" | "choice";
  instructions: string;
  criteria: Record<string, string>;
}

const LETTERS = "ABCDEFGHIJ";

/** The question as a prompt, and its options in letter order. */
export function framed(state: Record<string, string>, q: Question): { messages: Message[]; options: string[] } {
  const options = q.type === "noul" ? ["true", "false"] : Object.keys(q.criteria);
  const facts = Object.entries(state).map(([k, v]) => `\`${k}\`: ${v}`).join("\n\n");
  const listed = options.map((o, i) => `${LETTERS[i]}. ${q.criteria[o] ?? o}`).join("\n");
  return {
    messages: [
      { role: "system", content: "You judge one question about the facts given, carefully and literally. Answer with the letter of the option that fits, and nothing else." },
      { role: "user", content: `${facts}\n\nQuestion: ${q.instructions}\n\n${listed}\n\nAnswer with one letter.` },
    ],
    options,
  };
}

/** Letter probabilities (or a letter) as the decision for its options. */
export function asDecision(q: Question, options: string[], letters: Record<string, number>): Decision {
  const probs: Record<string, number> = {};
  const total = options.reduce((n, _, i) => n + (letters[LETTERS[i]!] ?? 0), 0);
  options.forEach((o, i) => (probs[o] = total > 0 ? (letters[LETTERS[i]!] ?? 0) / total : 1 / options.length));
  return q.type === "noul" ? { noul: probs.true ?? 0 } : { probabilities: probs };
}

/** The first letter of an answer that is one of the options' letters. */
export function letterOf(text: string, count: number): string | undefined {
  const m = /[A-J]/.exec(text.trim().replace(/^(answer|option)\s*[:\-]?\s*/i, ""));
  return m && LETTERS.indexOf(m[0]) < count ? m[0] : undefined;
}

/** Decide `questions` about `state` with any chat model. */
export async function decideWithChat(provider: Provider, model: string, state: Record<string, string>, questions: Record<string, Question>, signal?: AbortSignal): Promise<Record<string, Decision>> {
  const out: Record<string, Decision> = {};
  for (const [key, q] of Object.entries(questions)) {
    const { messages, options } = framed(state, q);
    const labels = [...LETTERS.slice(0, options.length)];
    let letters = provider.choose ? await provider.choose({ model, messages, labels, signal }) : undefined;
    if (!letters || !Object.keys(letters).length) {
      let text = "";
      for await (const ev of provider.chat({ model, messages, maxOutputTokens: 8, temperature: 0, thinking: "off", signal })) if (ev.type === "text") text += ev.text;
      const l = letterOf(text, options.length);
      if (!l) throw new Error(`The decision model answered "${text.trim().slice(0, 40)}", not one of ${labels.join(", ")}.`);
      letters = { [l]: 1 };
    }
    out[key] = asDecision(q, options, letters);
  }
  return out;
}
