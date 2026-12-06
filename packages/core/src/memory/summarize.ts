// Writing summaries. By default the model already in use writes them (always
// available, no second model in memory); config can name a separate one.
// Code saves the exact details small models drop (links, file names) and
// steps in when the model can't produce a summary at all.

import type { Message, Provider } from "../providers/types.ts";

export type Summarizer = (transcript: string) => Promise<string>;

const INSTRUCTION =
  "Summarize this part of a conversation between a person and an AI agent in 2-4 sentences. Keep what was asked, what was decided or done, which files were changed, and anything still open. Keep specific names, numbers and errors. Write only the summary.";

export function modelSummarizer(provider: Provider, model: string, contextWindow?: number): Summarizer {
  return async (transcript) => {
    const messages: Message[] = [
      { role: "system", content: INSTRUCTION },
      { role: "user", content: transcript },
    ];
    let text = "";
    for await (const ev of provider.chat({ model, messages, contextWindow, maxOutputTokens: 400, temperature: 0.2 })) {
      if (ev.type === "text") text += ev.text;
    }
    return text.trim();
  };
}

const URL_RE = /https?:\/\/[^\s<>"'`)\]]+/g;
const FILE_RE = /(?<![\w/.:-])(?:[\w.-]+\/)*[\w.-]+\.(?:html?|css|js|jsx|mjs|cjs|ts|tsx|py|json|md|txt|svg|png|jpe?g|gif|webp|pdf|ya?ml|toml|sql|sh|go|rs|java|c|cpp|h)\b/gi;
const LIMIT = 12;

/** Links and file names from the covered text, written out exactly (summaries reliably drop them). */
export function exactDetails(texts: string[]): string {
  const urls: string[] = [];
  const files: string[] = [];
  for (const t of texts) {
    for (const u of t.match(URL_RE) ?? []) {
      const clean = u.replace(/[.,;:!?]+$/, "").slice(0, 300);
      if (!urls.includes(clean)) urls.push(clean);
    }
    for (const f of t.match(FILE_RE) ?? []) {
      if (!files.includes(f) && !urls.some((u) => u.includes(f))) files.push(f);
    }
  }
  const parts: string[] = [];
  if (urls.length) parts.push(`links: ${urls.slice(0, LIMIT).join(" ")}`);
  if (files.length) parts.push(`files: ${files.slice(0, LIMIT).join(", ")}`);
  return parts.length ? `\n[Exact details: ${parts.join("; ")}]` : "";
}

/** Used when no model summary can be had: never lose the turn, just say less. */
export function fallbackSummary(transcript: string): string {
  const firstAsk = transcript.match(/^Person: (.*)$/m)?.[1] ?? "";
  const lastAnswer = [...transcript.matchAll(/^Athena: (.*)$/gm)].at(-1)?.[1] ?? "";
  const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n) + "…" : s);
  return `Asked: ${clip(firstAsk, 200)} Answered: ${clip(lastAnswer, 300)}`;
}
