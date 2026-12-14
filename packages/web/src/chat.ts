// The conversation as the page shows it: a list of blocks built from the
// saved history, then extended by live events as a turn runs.

import type { AgentEvent, Message, PlanStep } from "@athena/core";
import { idleRun, startTurn, track, type Run } from "./run.ts";

export type Block =
  | { k: "user"; id: string; text: string; images?: Shown[] }
  | { k: "assistant"; id: string; text: string; live?: boolean; collapsed?: boolean }
  | { k: "thinking"; id: string; text: string; live?: boolean }
  | { k: "tool"; id: string; name: string; args: Record<string, unknown>; result?: string; error?: boolean; running: boolean; progress?: string }
  | { k: "note"; id: string; text: string; tone?: "error" | "dim" }
  | { k: "files"; id: string; files: { path: string; bytes?: number }[] }
  | { k: "memory"; id: string; text: string }
  | { k: "page"; id: string; path: string; title: string }
  | { k: "plan"; id: string; steps: PlanStep[] }
  /** Pictures the model was given to look at, where it saw them. */
  | { k: "looked"; id: string; text: string; images: Shown[] };

/** An image shown in the conversation: a URL (stored image or local preview) and its name. */
export interface Shown {
  src: string;
  name?: string;
}

let n = 0;
const uid = () => `b${++n}`;

/** Messages Athena adds for the model's sake ("[Your last reply was empty…]") show as small notes in plain words. */
function isInternal(text: string): boolean {
  return /^\[[^\]]*\]$/s.test(text.trim()) || internalNote(text) !== undefined;
}
export function internalNote(text: string): string | undefined {
  if (text.startsWith("[Your last reply was empty")) return "Athena's reply came back empty, so it was asked to continue.";
  if (text.startsWith("[You changed")) return "Athena was reminded to run what it changed before finishing.";
  if (text.startsWith("[These plan steps are not marked done")) return "Athena was reminded that some plan steps weren't marked done.";
  if (text.startsWith("[Some files don't fit together")) return "Athena was told that some files don't fit together yet.";
  if (text.startsWith("[Before you finish, the page was run")) return "The page was run and didn't work yet, so Athena was told.";
  if (text.startsWith("[A hook asked you to continue")) return "A hook asked Athena to continue.";
  return undefined;
}

/** The block for pictures the model was given: with a tool's result (`from`: the tool), or by Athena ("reminder"). */
function lookedBlock(images: { ref?: string; name?: string }[], from: string): Block | undefined {
  const shown = images.filter((im) => im.ref).map((im) => ({ src: `/api/blobs/${im.ref}`, name: im.name }));
  if (!shown.length) return undefined;
  const what = from === "run_page" || from === "reminder" ? "what the page looks like" : shown.length === 1 ? "an image" : `${shown.length} images`;
  return { k: "looked", id: uid(), text: `Athena looked at ${what}`, images: shown };
}

/** "Remembered (about this project) [ab12cd34]: Uses pnpm." -> a line the person sees in the conversation. */
function memoryLine(result: string): string | undefined {
  const m = result.match(/^(Remembered|Updated|Forgot)[^\]]*\]:\s*(.*)$/s);
  if (!m) return undefined;
  return `${m[1] === "Remembered" ? "Remembered" : m[1] === "Updated" ? "Updated memory" : "Forgot"}: ${m[2]}`;
}

export function fromHistory(messages: Message[]): Block[] {
  const out: Block[] = [];
  const tools = new Map<string, Extract<Block, { k: "tool" }>>();
  // Files made with make_file show as a card at the end of their turn. (Live
  // turns report every document they made; history only knows these.)
  let made: string[] = [];
  const flushFiles = () => {
    if (made.length) out.push({ k: "files", id: uid(), files: [...new Set(made)].map((p) => ({ path: p })) });
    made = [];
  };
  for (const m of messages) {
    if (m.role === "system") continue;
    if (m.role === "user") {
      if (!isInternal(m.content)) flushFiles();
      if (isInternal(m.content)) {
        const note = internalNote(m.content);
        if (note) out.push({ k: "note", id: uid(), text: note, tone: "dim" });
        const looked = m.images?.length ? lookedBlock(m.images, "reminder") : undefined;
        if (looked) out.push(looked);
        continue;
      }
      const images = m.images?.filter((im) => im.ref).map((im) => ({ src: `/api/blobs/${im.ref}`, name: im.name }));
      out.push({ k: "user", id: uid(), text: m.content.replace(/^(\[[^\]\n]*\]\n)+\n?/, ""), ...(images?.length ? { images } : {}) });
    } else if (m.role === "assistant") {
      if (m.thinking) out.push({ k: "thinking", id: uid(), text: m.thinking });
      if (m.content.trim()) out.push({ k: "assistant", id: uid(), text: m.content });
      for (const c of m.toolCalls ?? []) {
        if ((c.name === "propose_plan" || c.name === "todo") && Array.isArray(c.args.steps)) {
          const steps = (c.args.steps as unknown[]).map((x) =>
            typeof x === "string" ? { text: x, status: "pending" as const } : { text: String((x as { text?: unknown }).text ?? ""), status: (["pending", "in_progress", "done"].includes(String((x as { status?: unknown }).status)) ? (x as { status: PlanStep["status"] }).status : "pending") },
          );
          const replaced = withPlan(out, steps);
          out.length = 0;
          out.push(...replaced);
        }
        // A reminder in the middle of a turn: shown as a note, where its result is.
        if (c.name === "reminder") continue;
        const b: Extract<Block, { k: "tool" }> = { k: "tool", id: c.id, name: c.name, args: c.args, running: false };
        tools.set(c.id, b);
        // A page Athena made from its answer shows as the page card alone.
        if (!(c.name === "page" && c.args.auto)) out.push(b);
      }
    } else if (m.role === "tool") {
      const note = m.toolName === "reminder" ? internalNote(m.content) : undefined;
      if (note) out.push({ k: "note", id: uid(), text: note, tone: "dim" });
      const looked = m.images?.length ? lookedBlock(m.images, m.toolName) : undefined;
      if (looked) out.push(looked);
      const b = tools.get(m.toolCallId);
      if (b) {
        b.result = m.content;
        b.error = m.isError;
        if (b.name === "make_file" && !m.isError && typeof b.args.path === "string") made.push(b.args.path);
        const offered = b.name === "show_file" && !m.isError ? m.content.match(/^Offered (.+) to the person to open or download\.$/)?.[1] : undefined;
        if (offered) made.push(offered);
        const line = b.name === "memory" && !m.isError ? memoryLine(m.content) : undefined;
        if (line) out.push({ k: "memory", id: uid(), text: line });
        const shown = b.name === "show_file" && !m.isError ? m.content.match(/^Showed the page (.+?\.html?) \("(.*)"\) beside the chat/) : undefined;
        const page = m.isError ? undefined : b.name === "research" ? m.content.match(/saved as (research\/[^\s]+\.html)/)?.[1] : b.name === "page" ? m.content.match(/^Made the page (pages\/[^\s]+\.html)/)?.[1] : shown?.[1];
        if (page) {
          if (b.args.auto) {
            const collapsed = collapseLastAnswer(out);
            out.length = 0;
            out.push(...collapsed);
          }
          out.push({ k: "page", id: uid(), path: page, title: shown?.[2] ?? String(b.args.question ?? b.args.title ?? "Page") });
        }
      }
    }
  }
  flushFiles();
  return out;
}

export interface LiveState {
  blocks: Block[];
  busy: boolean;
  contextUsed: number;
  plan: PlanStep[];
  helper?: { description: string; kind: string; calls: number; current?: string };
  /** What the turn is doing right now (see run.ts). */
  run?: Run;
}

export type Action =
  | { type: "reset"; blocks: Block[]; busy: boolean; plan?: PlanStep[]; run?: Run }
  | { type: "user"; text: string; images?: Shown[] }
  | { type: "event"; event: AgentEvent }
  /** Several events at once (streamed text arrives many times a second; the page takes it a frame at a time). */
  | { type: "events"; events: AgentEvent[] }
  | { type: "turn_start"; text?: string; images?: { ref?: string; name?: string }[] }
  | { type: "note"; text: string; tone?: "error" | "dim" }
  | { type: "plan"; steps: PlanStep[] }
  | { type: "helper"; description: string; kind: string; event: AgentEvent }
  | { type: "progress"; id: string; text: string };

/** An answer that became a page shows briefly; the page has the whole thing. */
function collapseLastAnswer(blocks: Block[]): Block[] {
  const lastUser = blocks.map((b) => b.k).lastIndexOf("user");
  for (let i = blocks.length - 1; i > lastUser; i--) {
    const b = blocks[i]!;
    if (b.k === "assistant") return blocks.map((x, j) => (j === i ? { ...b, collapsed: true, live: false } : x));
  }
  return blocks;
}

/** The turn's plan shows as one card in the conversation that updates as steps are done. */
function withPlan(blocks: Block[], steps: PlanStep[]): Block[] {
  if (!steps.length) return blocks;
  const lastUser = blocks.map((b) => b.k).lastIndexOf("user");
  const at = blocks.findIndex((b, i) => i > lastUser && b.k === "plan");
  const clean = steps.map(({ text, status }) => ({ text, status }));
  if (at >= 0) return blocks.map((b, i) => (i === at ? { ...b, steps: clean } as Block : b));
  return [...closeLive(blocks), { k: "plan", id: uid(), steps: clean }];
}

function closeLive(blocks: Block[]): Block[] {
  const last = blocks.at(-1);
  if (last && (last.k === "assistant" || last.k === "thinking") && last.live) return [...blocks.slice(0, -1), { ...last, live: false }];
  return blocks;
}

export function reduce(s: LiveState, a: Action): LiveState {
  switch (a.type) {
    case "reset":
      return { ...s, blocks: a.blocks, busy: a.busy, plan: a.plan ?? [], helper: undefined, run: a.run ?? (a.busy ? startTurn(idleRun()) : idleRun()) };
    case "user":
      return { ...s, blocks: [...closeLive(s.blocks), { k: "user", id: uid(), text: a.text, ...(a.images?.length ? { images: a.images } : {}) }] };
    case "turn_start": {
      // A message sent from somewhere else (the terminal, another browser) shows here too.
      const last = s.blocks.at(-1);
      const fromHere = last?.k === "user" && last.text === a.text;
      const run = startTurn(s.run ?? idleRun());
      if (a.text === undefined || fromHere) return { ...s, busy: true, plan: [], run };
      const images = a.images?.filter((im) => im.ref).map((im) => ({ src: `/api/blobs/${im.ref}`, name: im.name }));
      return { ...s, busy: true, plan: [], run, blocks: [...closeLive(s.blocks), { k: "user", id: uid(), text: a.text, ...(images?.length ? { images } : {}) }] };
    }
    case "note":
      return { ...s, blocks: [...closeLive(s.blocks), { k: "note", id: uid(), text: a.text, tone: a.tone }] };
    case "plan":
      return { ...s, plan: a.steps, blocks: withPlan(s.blocks, a.steps) };
    case "helper": {
      if (a.event.type === "turn_end") return { ...s, helper: undefined };
      const h = s.helper;
      return {
        ...s,
        helper: {
          description: a.description,
          kind: a.kind,
          calls: (h?.calls ?? 0) + (a.event.type === "tool_end" ? 1 : 0),
          current: a.event.type === "tool_start" ? a.event.call.name : h?.current,
        },
      };
    }
    case "event":
      return { ...applyEvent(s, a.event), run: track(s.run ?? idleRun(), a.event) };
    case "events":
      return { ...mergeDeltas(a.events).reduce(applyEvent, s), run: a.events.reduce((r, ev) => track(r, ev), s.run ?? idleRun()) };
    case "progress":
      return { ...s, blocks: s.blocks.map((b) => (b.k === "tool" && b.id === a.id ? { ...b, progress: a.text } : b)) };
  }
}

/** Pieces of text (or thinking) that follow one another, as one piece: the conversation is copied once for them. */
export function mergeDeltas(events: AgentEvent[]): AgentEvent[] {
  const out: AgentEvent[] = [];
  for (const ev of events) {
    const last = out.at(-1);
    if ((ev.type === "text" || ev.type === "thinking") && last?.type === ev.type) out[out.length - 1] = { ...last, text: last.text + ev.text };
    else out.push(ev);
  }
  return out;
}

function applyEvent(s: LiveState, ev: AgentEvent): LiveState {
  const blocks = s.blocks;
  const last = blocks.at(-1);
  switch (ev.type) {
    case "text":
      if (last?.k === "assistant" && last.live) return { ...s, blocks: [...blocks.slice(0, -1), { ...last, text: last.text + ev.text }] };
      return { ...s, blocks: [...closeLive(blocks), { k: "assistant", id: uid(), text: ev.text, live: true }] };
    case "thinking":
      if (last?.k === "thinking" && last.live) return { ...s, blocks: [...blocks.slice(0, -1), { ...last, text: last.text + ev.text }] };
      return { ...s, blocks: [...closeLive(blocks), { k: "thinking", id: uid(), text: ev.text, live: true }] };
    case "tool_start":
      return { ...s, blocks: [...closeLive(blocks), { k: "tool", id: ev.call.id, name: ev.call.name, args: ev.call.args, running: true }] };
    case "tool_end": {
      const done = blocks.map((b) => (b.k === "tool" && b.id === ev.call.id ? { ...b, running: false, result: ev.result.content, error: ev.result.isError } : b));
      const line = ev.call.name === "memory" && !ev.result.isError ? memoryLine(ev.result.content) : undefined;
      return { ...s, blocks: line ? [...done, { k: "memory", id: uid(), text: line }] : done };
    }
    case "notice":
      return { ...s, blocks: [...closeLive(blocks), { k: "note", id: uid(), text: ev.text, tone: "dim" }] };
    case "mode":
      return { ...s, blocks: [...closeLive(blocks), { k: "note", id: uid(), text: `Mode: ${ev.mode} (${ev.reason})`, tone: "dim" }] };
    case "plan":
      return { ...s, plan: ev.steps, blocks: withPlan(blocks, ev.steps) };
    case "files":
      return { ...s, blocks: [...closeLive(blocks), { k: "files", id: uid(), files: ev.files }] };
    case "page": {
      const base = ev.fromAnswer ? collapseLastAnswer(closeLive(blocks)) : closeLive(blocks);
      return { ...s, blocks: [...base, { k: "page", id: uid(), path: ev.path, title: ev.title }] };
    }
    case "remembered":
      return { ...s, blocks: [...closeLive(blocks), { k: "memory", id: uid(), text: `Remembered: ${ev.text}` }] };
    case "looked": {
      const looked = lookedBlock(ev.images, ev.from);
      return looked ? { ...s, blocks: [...closeLive(blocks), looked] } : s;
    }
    case "round_start":
    case "engine":
      return s;
    case "round_end":
      return { ...s, blocks: closeLive(blocks), contextUsed: ev.usage?.inputTokens ? ev.usage.inputTokens + (ev.usage.outputTokens ?? 0) : s.contextUsed };
    case "turn_end": {
      const extra: Block[] = [];
      if (ev.reason === "aborted") extra.push({ k: "note", id: uid(), text: "Stopped.", tone: "dim" });
      if (ev.reason === "error") extra.push({ k: "note", id: uid(), text: `Error: ${ev.error}`, tone: "error" });
      return { ...s, busy: false, helper: undefined, blocks: [...closeLive(blocks).map((b) => (b.k === "tool" && b.running ? { ...b, running: false } : b)), ...extra] };
    }
  }
}

/** The one argument worth showing for a tool call. */
export function mainArg(args: Record<string, unknown>): string {
  const v = args.command ?? args.path ?? args.pattern ?? args.query ?? args.id ?? args.description ?? args.summary ?? Object.values(args)[0];
  return typeof v === "string" ? v.replace(/\s+/g, " ") : v === undefined ? "" : JSON.stringify(v);
}
