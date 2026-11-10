// Research: answer a question from the web, and check the answer before
// presenting it. Code owns the flow; the model only does small, separate jobs
// (propose searches, pull facts with quotes, judge one claim, write from
// checked claims). Nothing in the report can come from anywhere but a page that
// was actually read:
//
//   plan      the model proposes web searches
//   gather    search, then read each page (pages about something else are skipped)
//   extract   the model pulls claims out of the most relevant passages, each with
//             a quote; code drops any claim whose quote isn't really on the page
//   verify    a separate call sees only the claim and its quote and judges whether
//             the quote supports it; claims from different sites that say the same
//             thing corroborate each other, and ones that can't both be true are
//             reported as a dispute instead of being averaged away
//   write     the model writes from the verified claims only; code removes every
//             sentence without a valid citation (or with figures its claims don't
//             have), turns claim ids into links, and adds what wasn't found and how
//             it was checked
//
// What this shows is that sources say a thing and whether independent sources
// agree. It doesn't prove the thing is true, and the report says so.

export type Depth = "quick" | "standard" | "thorough";
export const DEPTHS: Record<Depth, { queries: number; results: number; passages: number }> = {
  quick: { queries: 3, results: 4, passages: 2 },
  standard: { queries: 5, results: 5, passages: 4 },
  thorough: { queries: 8, results: 6, passages: 6 },
};

export type RunStatus = "queued" | "running" | "done" | "error" | "cancelled";

export interface Source {
  id: string;
  n: number;
  url: string;
  title: string;
  domain: string;
  queries: number[];
  status: "pending" | "read" | "failed" | "off_topic";
  error?: string;
  chars: number;
  partlyRead?: boolean;
  fetchedAt?: number;
  /** Carried over from earlier research in the thread. */
  inherited?: boolean;
  /** Only known from earlier research; not read again this time. */
  inheritedOnly?: boolean;
}

export interface Claim {
  id: string;
  source: string;
  domain: string;
  /** Which planned search it answers (-1: carried over). */
  sub: number;
  text: string;
  quote: string;
  quoteFound: boolean;
  supported: boolean;
  judgement?: "yes" | "partly" | "no";
  verdict?: "corroborated" | "single-source" | "disputed";
  agree?: string[];
  conflict?: string[];
  sites?: number;
  inherited?: boolean;
}

export interface ResearchRun {
  id: string;
  accountId?: string;
  question: string;
  /** A follow-up restated so it makes sense on its own. */
  searchQuestion?: string;
  depth: Depth;
  status: RunStatus;
  stage: string;
  detail: string;
  events: { t: number; message: string }[];
  plan: string[];
  sources: Source[];
  claims: Claim[];
  disputes: { claims: [string, string] }[];
  gaps: string[];
  suggestions: string[];
  usedClaimIds?: string[];
  /** The checked report, as Markdown. */
  report: string;
  error?: string;
  createdAt: number;
  finishedAt?: number;
  rootId?: string;
  parentId?: string;
  /** Where a copy of the report was saved, when started from a conversation. */
  workspace?: string;
  reportFile?: string;
  sessionId?: string;
  model?: string;
}

export interface Decision {
  noul?: number;
  probabilities?: Record<string, number>;
}

export interface ResearchDeps {
  /** One narrow call to the research model; returns its text. */
  complete: (prompt: string, opts?: { system?: string; maxTokens?: number }) => Promise<string>;
  search: (query: string, limit: number) => Promise<{ url: string; title: string }[]>;
  /** A page's text; `partly` when it was cut at the limit. */
  fetchText: (url: string) => Promise<{ text: string; partly: boolean; error?: string }>;
  /** Unit-length vectors, when an embedding model is available. */
  embed?: (texts: string[]) => Promise<number[][]>;
  /** The small decision model (System 1), when available: typed questions answered with probabilities. */
  decide?: (state: Record<string, string>, questions: Record<string, unknown>) => Promise<Record<string, Decision>>;
  /** Called whenever the run changes (to save it and show progress). */
  progress: (run: ResearchRun) => void;
  signal?: AbortSignal;
}

const WINDOW = 4500;
const WINDOW_OVERLAP = 300;
const PAGE_TEXT_LIMIT = 60_000;
const MIN_QUOTE = 12;
const PAIR_SIMILARITY = 0.7;
const DECISION_YES = 0.7;
const DECISION_CONFLICT = 0.8;
const PAGE_ON_TOPIC = 0.6;
const FAITHFUL = 0.55;
const CARRIED_RELEVANCE = 0.45;

export class Cancelled extends Error {
  constructor() {
    super("Cancelled.");
  }
}

// ---------- small helpers ----------

/** Page-derived text is shown as Markdown, so it must never carry markup of its own. */
export const inert = (text: string) => String(text).replace(/</g, "&lt;").trim();

function cleanLines(text: string): string[] {
  return (text || "")
    .split("\n")
    .map((l) => l.replace(/^\s*(?:[-*•]|\d+[.)])\s*/, "").trim().replace(/^"|"$/g, "").trim())
    .filter((l) => l.length >= 4 && !["none", "n/a"].includes(l.toLowerCase()));
}

function firstWord<T extends string>(text: string, allowed: readonly T[], fallback: T): T {
  for (const w of (text || "").toLowerCase().match(/[a-z]+/g) ?? []) if ((allowed as readonly string[]).includes(w)) return w as T;
  return fallback;
}

export function canonicalUrl(url: string): string {
  try {
    const u = new URL(url.trim());
    const keep = [...u.searchParams].filter(([k]) => !k.toLowerCase().startsWith("utm_") && !["fbclid", "gclid"].includes(k.toLowerCase()));
    const q = new URLSearchParams(keep).toString();
    return `${u.protocol.toLowerCase()}//${u.host.toLowerCase()}${u.pathname.replace(/\/$/, "") || "/"}${q ? `?${q}` : ""}`;
  } catch {
    return url.trim();
  }
}

export function domainOf(url: string): string {
  let host = "";
  try {
    host = new URL(url).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return url;
  }
  const labels = host.split(".");
  if (labels.length >= 3 && labels.at(-1)!.length === 2 && ["co", "com", "org", "gov", "ac", "net"].includes(labels.at(-2)!)) return labels.slice(-3).join(".");
  return labels.length >= 2 ? labels.slice(-2).join(".") : host;
}

export function makeWindows(text: string): string[] {
  const out: string[] = [];
  const step = WINDOW - WINDOW_OVERLAP;
  for (let start = 0; start < Math.max(text.length, 1); start += step) {
    const piece = text.slice(start, start + WINDOW);
    if (piece.trim()) out.push(piece);
    if (start + WINDOW >= text.length) break;
  }
  return out;
}

const MARKERS = /\[\s*(?:\d{1,3}|[a-z]|edit|citation needed|note \d+)\s*\]/gi;
export function norm(text: string): string {
  const t = text.toLowerCase().replace(/[’‘]/g, "'").replace(/[“”]/g, '"').replace(MARKERS, " ");
  return t
    .replace(/[^\p{L}\p{N}\s%$.,'"-]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** True only if the quote's words really appear on the page (an ellipsis may join separate pieces). */
export function quoteInText(quote: string, text: string): boolean {
  const pieces = quote.split(/\.\.\.|…/).filter((p) => p.trim().length >= 6);
  const whole = norm(quote);
  if (!pieces.length || whole.length < MIN_QUOTE || whole.split(" ").length < 3) return false;
  const haystack = norm(text);
  return pieces.every((p) => haystack.includes(norm(p)));
}

const dot = (a: number[], b: number[]) => a.reduce((s, x, i) => s + x * b[i]!, 0);
const words = (s: string) => new Set(s.toLowerCase().match(/[a-z0-9]{4,}/g) ?? []);

async function similarity(deps: ResearchDeps, rows: string[], cols: string[]): Promise<number[][] | undefined> {
  if (!deps.embed) return undefined;
  try {
    const [a, b] = [await deps.embed(rows), await deps.embed(cols)];
    return a.map((x) => b.map((y) => dot(x, y)));
  } catch {
    return undefined;
  }
}

// ---------- the steps ----------

export async function planQueries(question: string, count: number, deps: ResearchDeps, context = ""): Promise<string[]> {
  const background = context ? `\nWhat is already established (do not search for this again):\n${context}\n` : "";
  const prompt = `You are planning web research.\nQuestion: ${question}\n${background}\nWrite ${count} short, specific web search queries that together would answer it. One per line. No numbering and no commentary.`;
  const queries = cleanLines(await deps.complete(prompt));
  const seen = new Set<string>();
  const out: string[] = [];
  for (const q of [question, ...queries]) {
    const key = q.toLowerCase().replace(/[ ?.]+$/, "").trim();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(q);
    }
  }
  return out.slice(0, count * 2 + 1);
}

async function standaloneQuestion(question: string, earlier: string, deps: ResearchDeps): Promise<string> {
  const prompt = `A research question was asked: ${earlier}\n\nA follow-up question was then asked: ${question}\n\nRewrite the follow-up as one complete question that makes sense on its own, naming what it is about. Write only the question.`;
  return cleanLines(await deps.complete(prompt))[0]?.slice(0, 300) ?? question;
}

/** The windows most relevant to the searches, in page order, each with the search it matched best. */
async function pickPassages(windows: string[], queries: string[], count: number, deps: ResearchDeps): Promise<[string, number][]> {
  if (windows.length <= count && !queries.length) return windows.map((w) => [w, 0]);
  const scores =
    (await similarity(deps, windows, queries)) ??
    windows.map((w) => {
      const ww = words(w);
      return queries.map((q) => {
        const qw = words(q);
        return [...qw].filter((x) => ww.has(x)).length / (qw.size || 1);
      });
    });
  const best = scores.map((row, i) => {
    const j = row.indexOf(Math.max(...row));
    return { score: row[j] ?? 0, i, j: Math.max(0, j) };
  });
  return best
    .sort((a, b) => b.score - a.score)
    .slice(0, count)
    .sort((a, b) => a.i - b.i)
    .map(({ i, j }) => [windows[i]!, j]);
}

const CLAIM_RE = /CLAIM:\s*(.+?)\s*\n\s*QUOTE:\s*(.+?)(?=\n\s*CLAIM:|$)/gis;

async function extractClaims(question: string, window: string, deps: ResearchDeps): Promise<[string, string][]> {
  const prompt =
    `Question: ${question}\n\nText:\n"""\n${window}\n"""\n\n` +
    "List every fact in the text that helps answer the question. For each one, write exactly:\n" +
    "CLAIM: <the fact, as one plain sentence>\n" +
    "QUOTE: <the whole sentence or phrase from the text that states it, copied character for character>\n\n" +
    "The claim may say only what its quote says: no figures, names or dates that are not in the quote, and nothing from the rest of the text. " +
    "Only list facts that help answer the question. If the text has nothing relevant, write: NONE";
  const reply = await deps.complete(prompt, { maxTokens: 1500 });
  if (reply.trim().toUpperCase().startsWith("NONE")) return [];
  return [...reply.matchAll(CLAIM_RE)]
    .map((m): [string, string] => [inert(m[1]!), m[2]!.trim().replace(/^"|"$/g, "").trim()])
    .filter(([c, q]) => q.toUpperCase() !== "NONE" && !c.toLowerCase().startsWith("the text does not"));
}

async function pageOnTopic(question: string, title: string, text: string, deps: ResearchDeps): Promise<boolean> {
  if (!deps.decide) return true;
  const q = {
    r: {
      type: "noul",
      instructions: "Is this page about the specific thing that `question` asks about, not about something else?",
      criteria: { true: "The page is about the subject of the question.", false: "The page is about a different subject than the question." },
    },
  };
  try {
    return ((await deps.decide({ question, page_title: title, page_start: text.slice(0, 500) }, q)).r?.noul ?? 1) >= PAGE_ON_TOPIC;
  } catch {
    return true;
  }
}

const STOP = new Set("the a an and or of to in on at for by with from as is are was were be been it its this that these those which who whom whose has have had not no but also than then there their they he she his her into about over under after before during per".split(" "));
/** Share of the claim's words (outside the page title, numbers aside) that the quote itself contains. */
export function quoteOverlap(claim: string, quote: string, title: string): number {
  const tokens = (s: string) => s.toLowerCase().match(/[\p{L}][\p{L}\p{N}'-]*/gu) ?? [];
  const inQuote = new Set(tokens(quote).map((w) => w.slice(0, 5)));
  const inTitle = new Set(tokens(title).map((w) => w.slice(0, 5)));
  const words = tokens(claim).filter((w) => !STOP.has(w) && !inTitle.has(w.slice(0, 5)));
  if (!words.length) return 1;
  return words.filter((w) => inQuote.has(w.slice(0, 5))).length / words.length;
}

async function judgeSupport(claim: string, quote: string, title: string, deps: ResearchDeps): Promise<"yes" | "partly" | "no"> {
  if (deps.decide) {
    const q = {
      s: {
        type: "noul",
        instructions: "Does `quote` state everything that `claim` says, with the same facts and numbers and nothing added?",
        criteria: { true: "The quote fully supports the claim.", false: "The claim says something the quote does not say, or the quote says something different." },
      },
    };
    try {
      const yes = ((await deps.decide({ quote, claim }, q)).s?.noul ?? 0) >= DECISION_YES;
      if (!yes) return "no";
      // The decision model sometimes accepts a quote that shares a date or a name but not what the claim says
      // (a page's "updated 25 Jul 2022" read as a launch date). When the quote barely contains the claim's
      // own words, the research model gives a second opinion.
      if (quoteOverlap(claim, quote, title) >= 0.5) return "yes";
    } catch {
      /* fall back to the research model */
    }
  }
  const where = title ? ` from a page titled "${title}"` : "";
  const prompt =
    `A quote${where}:\n"${quote}"\n\nA claim: ${claim}\n\n` +
    "The quote may not repeat what it is about; the page title says that. Do the quote's own words state what the claim says (the same facts and numbers, nothing added)? Answer with one word: yes, partly, or no.";
  return firstWord(await deps.complete(prompt, { maxTokens: 20 }), ["yes", "partly", "no"] as const, "no");
}

async function judgeRelation(a: string, b: string, deps: ResearchDeps): Promise<"same" | "conflict" | "different"> {
  if (deps.decide) {
    const q = {
      r: {
        type: "choice",
        instructions: "How do `a` and `b` relate?",
        criteria: {
          agree: "They state the same fact.",
          contradict: "They state different values for the same thing, so they cannot both be true.",
          unrelated: "They are about different things.",
        },
      },
    };
    try {
      const p = (await deps.decide({ a, b }, q)).r?.probabilities ?? {};
      return (p.contradict ?? 0) >= DECISION_CONFLICT ? "conflict" : (p.agree ?? 0) >= DECISION_YES ? "same" : "different";
    } catch {
      /* fall back */
    }
  }
  const prompt = `Statement A: ${a}\nStatement B: ${b}\n\nDo they say the same thing, contradict each other (they cannot both be true), or concern different facts? Answer with one word: same, conflict, or different.`;
  return firstWord(await deps.complete(prompt, { maxTokens: 20 }), ["same", "conflict", "different"] as const, "different");
}

/** Mark each supported claim corroborated, single-source or disputed, and return the disputes. */
async function compareClaims(claims: Claim[], deps: ResearchDeps): Promise<{ claims: [string, string] }[]> {
  const supported = claims.filter((c) => c.supported);
  for (const c of supported) {
    if (c.inherited) {
      c.agree ??= [];
      c.conflict ??= [];
    } else Object.assign(c, { verdict: "single-source", agree: [], conflict: [] });
  }
  if (supported.length >= 2 && deps.embed) {
    let sims: number[][] | undefined;
    try {
      const v = await deps.embed(supported.map((c) => c.text));
      sims = v.map((x) => v.map((y) => dot(x, y)));
    } catch {
      sims = undefined;
    }
    for (let i = 0; sims && i < supported.length; i++) {
      for (let j = i + 1; j < supported.length; j++) {
        const a = supported[i]!;
        const b = supported[j]!;
        if ((a.inherited && b.inherited) || a.domain === b.domain || sims[i]![j]! < PAIR_SIMILARITY) continue;
        check(deps);
        const relation = await judgeRelation(a.text, b.text, deps);
        if (relation === "same") (a.agree!.push(b.id), b.agree!.push(a.id));
        else if (relation === "conflict") (a.conflict!.push(b.id), b.conflict!.push(a.id));
      }
    }
  }
  const byId = new Map(supported.map((c) => [c.id, c]));
  const disputes: { claims: [string, string] }[] = [];
  const seen = new Set<string>();
  for (const c of supported) {
    c.agree = [...new Set(c.agree)].filter((i) => byId.has(i));
    c.conflict = [...new Set(c.conflict)].filter((i) => byId.has(i));
    const sites = new Set([c.domain, ...c.agree.map((i) => byId.get(i)!.domain)]);
    c.sites = sites.size;
    c.verdict = c.conflict.length ? "disputed" : sites.size >= 2 ? "corroborated" : "single-source";
    for (const other of c.conflict) {
      const pair = [c.id, other].sort((x, y) => Number(x.slice(1)) - Number(y.slice(1))) as [string, string];
      const key = pair.join("|");
      if (!seen.has(key)) {
        seen.add(key);
        disputes.push({ claims: pair });
      }
    }
  }
  return disputes;
}

async function findGaps(question: string, claims: Claim[], deps: ResearchDeps): Promise<string[]> {
  const facts = claims.map((c) => `- ${c.text}`).join("\n");
  const prompt = `Question: ${question}\n\nChecked facts:\n${facts}\n\nWhich parts of the question do these facts NOT answer? One short phrase per line. If they answer every part, write only: NONE`;
  return cleanLines(await deps.complete(prompt))
    .filter((g) => !g.toLowerCase().startsWith("none"))
    .slice(0, 5);
}

async function suggestFollowups(question: string, claims: Claim[], gaps: string[], deps: ResearchDeps): Promise<string[]> {
  const facts = claims
    .slice(0, 12)
    .map((c) => `- ${c.text}`)
    .join("\n");
  const open = gaps.map((g) => `- ${g}`).join("\n");
  const prompt =
    `Question: ${question}\n\nWhat was found:\n${facts}\n${open ? `\nWhat was not found:\n${open}\n` : ""}` +
    "\nWrite 3 short follow-up questions the reader is likely to want answered next, each answerable by searching the web. One per line, no numbering, no commentary.";
  const strip = (q: string) => q.replace(/[ ?.]+$/, "").toLowerCase();
  return cleanLines(await deps.complete(prompt))
    .map(inert)
    .filter((q) => strip(q) !== strip(question))
    .map((q) => (q.endsWith("?") ? q : `${q}?`))
    .slice(0, 3);
}

async function relevantCarried(question: string, claims: Claim[], deps: ResearchDeps, limit = 12): Promise<Claim[]> {
  if (!claims.length || !deps.embed) return [];
  try {
    const v = await deps.embed([question, ...claims.map((c) => c.text)]);
    return v
      .slice(1)
      .map((x, i) => ({ s: dot(x, v[0]!), i }))
      .sort((a, b) => b.s - a.s)
      .slice(0, limit)
      .filter(({ s }) => s >= CARRIED_RELEVANCE)
      .map(({ i }) => claims[i]!);
  } catch {
    return [];
  }
}

/** Sources and checked claims from the finished runs of a thread, merged and renumbered so a new run can start from them. */
export function carriedContext(thread: ResearchRun[]): { sources: Source[]; claims: Claim[] } {
  const sources: Source[] = [];
  const byUrl = new Map<string, Source>();
  const claims: Claim[] = [];
  const bySig = new Map<string, Claim>();
  for (const prior of thread) {
    if (prior.status !== "done") continue;
    const sourceMap = new Map<string, string>();
    for (const src of prior.sources) {
      if (src.status !== "read") continue;
      const key = canonicalUrl(src.url);
      if (!byUrl.has(key)) {
        const n = sources.length + 1;
        const copy: Source = { ...src, id: `S${n}`, n, queries: [], inherited: true, inheritedOnly: true };
        byUrl.set(key, copy);
        sources.push(copy);
      }
      sourceMap.set(src.id, byUrl.get(key)!.id);
    }
    const idMap = new Map<string, string>();
    const fresh: [Claim, Claim][] = [];
    for (const c of prior.claims) {
      if (!c.supported || !sourceMap.has(c.source)) continue;
      const sig = `${sourceMap.get(c.source)}|${norm(c.text)}`;
      const existing = bySig.get(sig);
      if (existing) idMap.set(c.id, existing.id);
      else {
        const copy: Claim = {
          ...c,
          id: `C${claims.length + 1}`,
          source: sourceMap.get(c.source)!,
          sub: -1,
          quoteFound: true,
          supported: true,
          inherited: true,
          agree: [],
          conflict: [],
        };
        bySig.set(sig, copy);
        claims.push(copy);
        idMap.set(c.id, copy.id);
        fresh.push([copy, c]);
      }
    }
    for (const [copy, old] of fresh) {
      copy.agree = (old.agree ?? []).map((i) => idMap.get(i)).filter((i): i is string => !!i && i !== copy.id);
      copy.conflict = (old.conflict ?? []).map((i) => idMap.get(i)).filter((i): i is string => !!i && i !== copy.id);
    }
  }
  return { sources, claims };
}

const VERDICT_NOTE = (c: Claim) => ({ corroborated: `${c.sites} sites agree`, disputed: "DISPUTED by another site", "single-source": "one site only" })[c.verdict ?? "single-source"];

function writerPrompt(question: string, claims: Claim[], subQuestions: string[]): string {
  const lines: string[] = [];
  subQuestions.forEach((sub, index) => {
    const mine = claims.filter((c) => c.sub === index);
    if (!mine.length) return;
    lines.push(`\nAbout: ${sub}`);
    for (const c of mine) lines.push(`[${c.id}] (${VERDICT_NOTE(c)}) ${c.text}`);
  });
  const background = claims.filter((c) => !(c.sub >= 0 && c.sub < subQuestions.length));
  if (background.length) {
    lines.push("\nAlready established earlier in this research:");
    for (const c of background) lines.push(`[${c.id}] (${VERDICT_NOTE(c)}) ${c.text}`);
  }
  return (
    `Question: ${question}\n\nChecked claims, each with its id:\n${lines.join("\n")}\n\n` +
    "Write a clear, concise answer to the question in markdown, using short paragraphs or bullets and, if it helps, a few plain headings. " +
    "Use only the claims above and add nothing else. End every sentence that states a fact with the ids of the claims it rests on, like [C3] or [C3, C7]. " +
    "Where a claim is from one site only or is disputed, say so in the sentence."
  );
}

const CITE = /\[(C\d+(?:\s*[,;]\s*C?\d+)*)\]/gi;
const SENTENCE_SPLIT = /(?<=[.!?])\s+(?=[A-Z["(*])/;
const NUMBER = /\d[\d,]*(?:\.\d+)?/g;
const numbers = (t: string) => new Set((t.match(NUMBER) ?? []).map((n) => n.replace(/,/g, "").replace(/\.$/, "")));

async function sentenceMatchesClaims(text: string, cited: Claim[], deps: ResearchDeps): Promise<boolean> {
  const allowed = new Set(cited.flatMap((c) => [...numbers(c.text)]));
  for (const n of numbers(text)) if (!allowed.has(n)) return false;
  const sims = await similarity(deps, [text], cited.map((c) => c.text));
  return !sims || Math.max(...sims[0]!) >= FAITHFUL;
}

/** Keep only sentences that cite real, supported claims and match them; turn the ids into links to the pages read. */
export async function finalizeReport(draft: string, claimsById: Map<string, Claim>, sourcesById: Map<string, Source>, deps: ResearchDeps): Promise<{ body: string; dropped: number }> {
  const out: string[] = [];
  let dropped = 0;
  for (const line of draft.split("\n")) {
    const stripped = line.trim();
    if (!stripped || stripped.startsWith("#") || stripped.startsWith("|") || /^[-*_ ]+$/.test(stripped)) {
      out.push(line);
      continue;
    }
    const marker = line.match(/^\s*((?:[-*•]|\d+[.)])\s+)?/)!;
    const prefix = marker[1] ? `${marker[1].trim()} ` : "";
    const body = line.slice(marker[0].length);
    const kept: string[] = [];
    for (const sentence of body.split(SENTENCE_SPLIT)) {
      const ids = [...sentence.matchAll(CITE)].flatMap((m) => (m[1]!.match(/\d+/g) ?? []).map((n) => `C${n}`)).filter((i) => claimsById.has(i));
      if (!ids.length) {
        dropped++;
        continue;
      }
      const text = sentence.replace(CITE, "").replace(/\s+([.,;:!?])/g, "$1").trimEnd();
      if (!(await sentenceMatchesClaims(text, ids.map((i) => claimsById.get(i)!), deps))) {
        dropped++;
        continue;
      }
      const ns = [...new Set(ids.map((i) => sourcesById.get(claimsById.get(i)!.source)!.n))].sort((a, b) => a - b);
      const links = ns.map((n) => `[\\[${n}\\]](${[...sourcesById.values()].find((s) => s.n === n)!.url})`).join("");
      const verdicts = new Set(ids.map((i) => claimsById.get(i)!.verdict));
      const tag = verdicts.has("disputed") ? " *(disputed)*" : verdicts.size === 1 && verdicts.has("single-source") ? " *(single source)*" : "";
      kept.push(`${text}${tag} ${links}`);
    }
    if (kept.length) out.push(prefix + kept.join(" "));
  }
  return { body: out.join("\n").trim(), dropped };
}

async function assemble(run: ResearchRun, draft: string, deps: ResearchDeps): Promise<string> {
  const used = new Set(run.usedClaimIds ?? run.claims.filter((c) => c.supported).map((c) => c.id));
  const claims = new Map(run.claims.filter((c) => c.supported && used.has(c.id)).map((c) => [c.id, c]));
  const sources = new Map(run.sources.map((s) => [s.id, s]));
  const { body, dropped } = draft ? await finalizeReport(inert(draft), claims, sources, deps) : { body: "", dropped: 0 };
  const parts = [body || "No claim survived the checks, so there is nothing reliable to report."];
  const disputes = run.disputes.filter((d) => d.claims.every((i) => claims.has(i)));
  if (disputes.length) {
    parts.push("## Where sources disagree");
    for (const d of disputes) {
      const [a, b] = d.claims.map((i) => claims.get(i)!) as [Claim, Claim];
      const sa = sources.get(a.source)!;
      const sb = sources.get(b.source)!;
      parts.push(`- ${a.text} ([${sa.n}](${sa.url})) **but** ${b.text} ([${sb.n}](${sb.url}))`);
    }
  }
  if (run.gaps.length) {
    parts.push("## Not established");
    parts.push("The sources that passed the checks did not answer:");
    parts.push(...run.gaps.map((g) => `- ${inert(g)}`));
  }
  const read = run.sources.filter((s) => s.status === "read" && !s.inheritedOnly);
  const fresh = run.claims.filter((c) => !c.inherited);
  const verified = fresh.filter((c) => c.supported);
  const carried = [...claims.values()].filter((c) => c.inherited);
  const sites = new Set([...claims.values()].map((c) => c.domain)).size;
  parts.push("## How this was checked");
  parts.push(
    `${read.length} pages were read. ${fresh.length} claims were pulled out of them with a quote each; ${verified.length} of those had a quote that really appears on the page and was judged to support the claim. ` +
      (carried.length ? `${carried.length} claims already checked earlier in this research were also used. ` : "") +
      `The answer rests on ${claims.size} claims from ${sites} site(s); ${[...claims.values()].filter((c) => c.verdict === "corroborated").length} were confirmed by a second site. ` +
      "This shows what the sources say and whether independent sources agree; it does not prove any of it is true." +
      (dropped ? ` ${dropped} sentence(s) were removed for lacking a valid citation.` : ""),
  );
  return parts.join("\n\n");
}

function check(deps: ResearchDeps) {
  if (deps.signal?.aborted) throw new Cancelled();
}

function note(run: ResearchRun, deps: ResearchDeps, message: string, stage?: string, detail?: string) {
  if (stage) run.stage = stage;
  run.detail = detail ?? message;
  run.events.push({ t: Date.now(), message });
  deps.progress(run);
}

/** Run the whole pipeline on `run` (which is updated as it goes). `thread`: earlier runs this one follows up. */
export async function runResearch(run: ResearchRun, deps: ResearchDeps, thread: ResearchRun[] = []): Promise<ResearchRun> {
  const depth = DEPTHS[run.depth];
  run.status = "running";
  try {
    const carried = carriedContext(thread);
    let question = run.question;
    let context = "";
    if (carried.claims.length) {
      note(run, deps, "Looking at what the earlier research already established", "planning");
      question = await standaloneQuestion(run.question, thread[0]!.question, deps);
      run.searchQuestion = question;
      context = (await relevantCarried(question, carried.claims, deps, 6)).map((c) => `- ${c.text}`).join("\n");
    }
    check(deps);
    note(run, deps, "Planning the searches", "planning");
    run.plan = await planQueries(question, depth.queries, deps, context);
    note(run, deps, `Planned ${run.plan.length} searches`, undefined, "Searching the web");

    note(run, deps, "Searching and reading pages", "gathering");
    const seen = new Map(carried.sources.map((s) => [canonicalUrl(s.url), s]));
    run.sources = [...carried.sources];
    run.claims = carried.claims;
    const toRead: Source[] = [];
    for (const [index, query] of run.plan.entries()) {
      check(deps);
      let results: { url: string; title: string }[];
      try {
        results = await deps.search(query, depth.results);
      } catch (e) {
        if (!toRead.length && index === run.plan.length - 1 && !carried.claims.length) throw e;
        run.events.push({ t: Date.now(), message: `Search failed for '${query}': ${(e as Error).message}` });
        continue;
      }
      for (const r of results) {
        const key = canonicalUrl(r.url);
        let src = seen.get(key);
        if (!src) {
          src = { id: `S${run.sources.length + 1}`, n: run.sources.length + 1, url: r.url, title: inert(r.title) || r.url, domain: domainOf(r.url), queries: [], status: "pending", chars: 0 };
          seen.set(key, src);
          run.sources.push(src);
        }
        if (!toRead.includes(src)) toRead.push(src);
        src.queries.push(index);
      }
    }
    note(run, deps, `Found ${toRead.length} pages`, undefined, `Reading ${toRead.length} pages`);
    const texts = new Map<string, string>();
    const queue = [...toRead];
    await Promise.all(
      Array.from({ length: 4 }, async () => {
        for (let src = queue.shift(); src; src = queue.shift()) {
          check(deps);
          const { text, partly, error } = await deps.fetchText(src.url).catch((e: Error) => ({ text: "", partly: false, error: e.message }));
          if (error && !text) {
            if (!src.inherited) Object.assign(src, { status: "failed", error, fetchedAt: Date.now() });
          } else {
            Object.assign(src, { status: "read", chars: text.length, partlyRead: partly, fetchedAt: Date.now(), inheritedOnly: false });
            texts.set(src.id, text.slice(0, PAGE_TEXT_LIMIT));
          }
        }
      }),
    );
    if (deps.decide) {
      let skipped = 0;
      for (const src of toRead) {
        if (!texts.has(src.id) || src.inherited) continue;
        if (!(await pageOnTopic(question, src.title, texts.get(src.id)!, deps))) {
          src.status = "off_topic";
          texts.delete(src.id);
          skipped++;
        }
      }
      if (skipped) note(run, deps, `Skipped ${skipped} pages that are about something else`, undefined, "Reading the relevant pages");
    }
    deps.progress(run);
    if (!texts.size && !carried.claims.length) throw new Error("None of the pages found could be read, or none of them were about the question, so there is nothing to check.");

    note(run, deps, "Pulling claims out of the most relevant passages", "extracting");
    const known = new Set(run.claims.map((c) => `${c.source}|${norm(c.text)}`));
    for (const src of toRead.filter((s) => texts.has(s.id))) {
      const windows = makeWindows(texts.get(src.id)!);
      for (const [window, queryIndex] of await pickPassages(windows, run.plan, depth.passages, deps)) {
        check(deps);
        for (const [text, quote] of await extractClaims(question, window, deps)) {
          const sig = `${src.id}|${norm(text)}`;
          if (known.has(sig)) continue;
          known.add(sig);
          run.claims.push({ id: `C${run.claims.length + 1}`, source: src.id, domain: src.domain, sub: queryIndex, text, quote, quoteFound: quoteInText(quote, window), supported: false });
        }
      }
      note(run, deps, `Read ${src.title.slice(0, 60)}`, undefined, `Extracted ${run.claims.filter((c) => !c.inherited).length} claims so far`);
    }

    note(run, deps, "Checking each claim", "verifying");
    const titles = new Map(run.sources.map((s) => [s.id, s.title]));
    const candidates = run.claims.filter((c) => !c.inherited && c.quoteFound);
    for (const [n, c] of candidates.entries()) {
      check(deps);
      c.judgement = await judgeSupport(c.text, c.quote, titles.get(c.source) ?? "", deps);
      c.supported = c.judgement === "yes" || c.judgement === "partly";
      if ((n + 1) % 5 === 0 || n + 1 === candidates.length) note(run, deps, `Checked ${n + 1} of ${candidates.length} claims`);
    }
    run.disputes = await compareClaims(run.claims, deps);
    note(run, deps, "Comparing sources against each other", undefined, `${run.claims.filter((c) => c.supported).length} claims passed the checks`);

    note(run, deps, "Writing the report", "writing");
    const fresh = run.claims.filter((c) => c.supported && !c.inherited);
    const supported = [...fresh, ...(await relevantCarried(question, run.claims.filter((c) => c.inherited), deps))];
    run.usedClaimIds = supported.map((c) => c.id);
    check(deps);
    run.gaps = supported.length ? await findGaps(question, supported, deps) : [];
    const draft = supported.length ? await deps.complete(writerPrompt(question, supported, run.plan), { maxTokens: 2000 }) : "";
    run.report = await assemble(run, draft, deps);
    try {
      run.suggestions = supported.length ? await suggestFollowups(question, supported, run.gaps, deps) : [];
    } catch (e) {
      if (e instanceof Cancelled) throw e;
      run.suggestions = [];
    }
    Object.assign(run, { status: "done", stage: "done", finishedAt: Date.now() });
    note(run, deps, "Done", undefined, "Finished");
  } catch (e) {
    if (e instanceof Cancelled || deps.signal?.aborted) {
      Object.assign(run, { status: "cancelled", stage: "cancelled", finishedAt: Date.now() });
      note(run, deps, "Cancelled", undefined, "Cancelled");
    } else {
      Object.assign(run, { status: "error", error: (e as Error).message || "Research failed.", finishedAt: Date.now() });
      note(run, deps, `Stopped: ${run.error}`, undefined, run.error);
    }
  }
  return run;
}
