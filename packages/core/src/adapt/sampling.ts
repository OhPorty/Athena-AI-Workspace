// How a model picks its next word, for work with tools and code. Only settings
// the model's own makers publish for that are listed; every other model runs
// with whatever its engine has for it. Engines often ship the general
// settings: a presence penalty, for one, pushes a model away from words it has
// already used, and code has to use the same names again and again.

import { thinkingOff, type Sampling, type ThinkingLevel } from "../providers/types.ts";

const PUBLISHED: { model: RegExp; thinking: Sampling }[] = [
  // huggingface.co/Qwen/Qwen3.6-35B-A3B, "precise coding tasks", with thinking.
  { model: /qwen-?3\.6[-:_ ]35b-a3b/i, thinking: { temperature: 0.6, topP: 0.95, topK: 20, minP: 0, presencePenalty: 0, repeatPenalty: 1 } },
  // huggingface.co/Qwen/Qwen4-35B-A3B, thinking (its one set for it; fine-tunes such as Swift-Qwen4 keep the base's).
  { model: /qwen-?4[-:_ ]35b-a3b/i, thinking: { temperature: 1.0, topP: 0.95, topK: 20, minP: 0, presencePenalty: 0, repeatPenalty: 1 } },
];

/** The person's own settings win, one by one, over the published ones. Undefined when there are neither. */
export function samplingFor(model: string, thinking: ThinkingLevel | undefined, own: Sampling = {}): Sampling | undefined {
  // Published for the model thinking; with thinking off its makers say otherwise, so nothing is assumed.
  const published = thinkingOff(thinking) ? undefined : PUBLISHED.find((p) => p.model.test(model))?.thinking;
  const out: Sampling = { ...published };
  for (const [k, v] of Object.entries(own) as [keyof Sampling, number | undefined][]) if (v !== undefined) out[k] = v;
  return Object.keys(out).length ? out : undefined;
}
