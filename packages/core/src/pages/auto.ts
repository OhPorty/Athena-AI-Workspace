// Pages for the kinds the person wants as pages, even when the model answered
// in the chat. Small models rarely reach for the page tool by themselves, so
// when the request is a review, comparison, explanation or report and the
// answer is long and structured, the answer becomes a page: one short call
// fills the kind's fields from it (and if that fails, the answer itself is
// laid out as the page).

import type { PageKind } from "./templates.ts";

const KIND_CUES: [PageKind, RegExp][] = [
  ["review", /\b(review|audit|look over|check (this|the|my) code|find (the )?(bugs|problems|issues)|code quality|what'?s wrong with)\b/i],
  ["comparison", /\b(compare|comparison|versus|\bvs\.?\b|which (one|is better|should i)|pros and cons|trade-?offs?|differences? between|better choice)\b/i],
  ["report", /\b(summari[sz]e (what|the work|the changes|this session)|status report|what (did|have) you (do|done|change)|report on|recap)\b/i],
  ["explainer", /\b(explain|how does|how do|walk me through|what is|what are|overview of|teach me|help me understand|architecture of)\b/i],
];

/** "For review", "so I can review": the person will review something, which is not a request for a review. */
const PERSON_REVIEWS = /\b(for (my |your |me to |you to |a )?review|(so )?(i|we) (can |will |could )?review|i'?ll review|to review it)\b/gi;

export function requestedKind(request: string): PageKind | undefined {
  return KIND_CUES.find(([kind, re]) => re.test(kind === "review" ? request.replace(PERSON_REVIEWS, "") : request))?.[0];
}

/** Long enough and structured enough to read better as a page than as a chat message. */
export function worthAPage(answer: string): boolean {
  const t = answer.trim();
  if (t.length < 700) return false;
  const items = (t.match(/^\s*(?:[-*•]|\d+[.)])\s+/gm) ?? []).length;
  const headings = (t.match(/^#{1,4}\s|^\*\*[^*\n]{3,60}\*\*:?\s*$/gm) ?? []).length;
  const table = /^\|.*\|\s*$/m.test(t);
  return items >= 3 || headings >= 2 || table;
}

const FIELDS: Record<PageKind, string> = {
  review: '{"summary": "one or two sentences", "findings": [{"severity": "high|medium|low", "title": "short", "file": "path or empty", "line": "line or empty", "detail": "what is wrong and why", "fix": "how to fix it"}], "good": ["things done well"]}',
  comparison: '{"summary": "...", "recommendation": "...", "options": [{"name": "...", "summary": "...", "pros": ["..."], "cons": ["..."]}], "criteria": [{"name": "...", "values": {"<option name>": "..."}}]}',
  explainer: '{"summary": "...", "sections": [{"heading": "...", "body": "Markdown"}], "terms": [{"term": "...", "meaning": "..."}]}',
  report: '{"summary": "...", "done": ["..."], "changes": [{"file": "...", "what": "..."}], "checks": [{"name": "...", "result": "pass|fail|skip", "detail": "..."}], "problems": ["..."], "next": ["..."]}',
};

/** The kind's fields, filled from the answer; undefined if the model's reply can't be read. */
export async function fieldsFromAnswer(complete: (prompt: string) => Promise<string>, kind: PageKind, request: string, answer: string): Promise<Record<string, unknown> | undefined> {
  const prompt =
    `Someone asked: ${request.slice(0, 1000)}\n\nThis answer was written:\n"""\n${answer.slice(0, 12000)}\n"""\n\n` +
    `Put the answer's content into this JSON shape, keeping its facts and wording and adding nothing:\n${FIELDS[kind]}\n\nAnswer with the JSON only.`;
  const raw = await complete(prompt);
  const json = raw.match(/\{[\s\S]*\}/)?.[0];
  if (!json) return undefined;
  try {
    const o = JSON.parse(json) as Record<string, unknown>;
    return o && typeof o === "object" ? o : undefined;
  } catch {
    return undefined;
  }
}

/** A short title for the page, from the request. */
export function titleFrom(request: string, kind: PageKind): string {
  const first = request.trim().split("\n")[0]!.replace(/[?.!]+$/, "");
  const t = first.length > 70 ? `${first.slice(0, 67).replace(/\s+\S*$/, "")}…` : first;
  return t ? t[0]!.toUpperCase() + t.slice(1) : { review: "Code review", comparison: "Comparison", explainer: "Explanation", report: "Report" }[kind];
}
