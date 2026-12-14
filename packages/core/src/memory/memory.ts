// LCM: keeps the full conversation (losslessly, in the store) and builds the
// small context the model actually sees.
//
// - Current turn: everything, until the prompt passes its share of the window.
//   Then older tool results shrink to one-line stubs, enough of them at once to
//   be worth it: until then the prompt only grows, and engines reuse their
//   cache for it; a change near its start costs reading it all again.
// - Finished turns: the request, the final answer and a one-line list of the
//   tools used. Turns older than the last few become summaries, and old
//   summaries fold into higher-level ones.
// - Nothing is deleted. The recall tool brings any message or summary back.
// - What the model must not lose with them comes in Athena's own words, where
//   the prompt changes anyway: the model's working notes (which last across
//   turns) with the request of each turn, and when output is cleared, the
//   notes, the plan and outlines of the turn's files with the last cleared
//   result, until the next clearing. Between clearings the prompt only grows
//   at its end, so engines keep reusing their cache for it (a hybrid model's
//   cache can only go back to a checkpoint, so a change near the end costs
//   reading much of it again).

import type { Tier } from "../adapt/profile.ts";
import type { ImagePart, Message, ToolCall } from "../providers/types.ts";
import type { BlobStore } from "./blobs.ts";
import type { TrialState } from "../tools/trials.ts";
import type { MemoryStore, RoundRecord, StoredMessage, SummaryNode, TurnRecord } from "./store.ts";
import { exactDetails, fallbackSummary, type Summarizer } from "./summarize.ts";

export interface CompactionPolicy {
  /** Share of the context window the prompt may use before results of the current turn are cleared. */
  budgetShare: number;
  /** Share of the window one tool result may take in context (longer ones are clipped, still recallable). */
  maxResultShare: number;
  /** Finished turns kept as request + answer before being summarized. */
  keepTurns: number;
  /** Fold the oldest summaries together when this many are showing. */
  foldAt: number;
}

export const POLICIES: Record<Tier, CompactionPolicy> = {
  small: { budgetShare: 0.6, maxResultShare: 0.12, keepTurns: 2, foldAt: 5 },
  standard: { budgetShare: 0.6, maxResultShare: 0.15, keepTurns: 2, foldAt: 5 },
  large: { budgetShare: 0.65, maxResultShare: 0.2, keepTurns: 3, foldAt: 6 },
};

/** However large the window, a prompt stays below this: the memory is there so that it needn't grow. */
const MAX_BUDGET = 80_000;
/** Clearing goes down to this part of the budget, so that it is worth reading the prompt again and isn't needed soon. */
const CLEAR_TO = 0.55;
/** The newest results always stay. */
const KEEP_RESULTS = 2;
/** Clearing what is smaller than this saves nothing: the line that stands for it is as long. */
const WORTH_CLEARING = 80;

const CHARS_PER_TOKEN = 3.5;
const FILE_TOOLS = new Set(["read", "write", "edit"]);
export const estimateTokens = (text: string) => Math.ceil(text.length / CHARS_PER_TOKEN);

const MEMORY_NOTE =
  "Older parts of this conversation are shortened to save space: summaries (ids like s3) and cleared tool output (ids like m12). Nothing is lost. When you need something that isn't shown, use the recall tool to search or to open an id, instead of guessing or asking the person to repeat it. What you will need again (what a file offers, a decision, what is done and what is next) belongs in your working notes: they stay in view.";

/** The model's working notes take at most this share of the window. */
const NOTES_SHARE = 0.05;

export interface WorkingNote {
  id: number;
  text: string;
  /** The turn it was written in: old notes show as old, to drop when they're done. */
  turn?: number;
}

/** The call a mid-turn reminder comes as the result of (see remind). No tool has this name. */
export const REMINDER = "reminder";

export interface RecallSource {
  recall(args: { query?: string; id?: string }): string;
  /** Keep and drop working notes (see ConversationMemory.updateNotes). */
  updateNotes?(change: { add: string[]; drop: string[] }): { ok: boolean; text: string };
}

export interface MemoryOptions {
  systemPrompt: string;
  policy: CompactionPolicy;
  contextWindow: number;
  store?: MemoryStore;
  sessionId?: string;
  /** Where attached images are kept. Without one, images stay inline (tests). */
  blobs?: BlobStore;
}

/** Images from this many most recent turns are sent to the model; older ones become a short note. */
const IMAGE_TURNS = 2;
/** Roughly what an image takes in the window (engines differ). */
const IMAGE_TOKENS = 800;

/** How Athena's note on a finished turn begins (it goes with the turn's request). */
const TURN_NOTE = "[Athena's note: to answer this, you used";

/** A reply with Athena's notes on turns taken out: a model sometimes repeats one as if it were its answer. */
export function withoutTurnNotes(text: string): string {
  const notes = /\[(Athena's note: to answer this, you used|Tools used in this turn:)[^\]]*\]/g;
  return notes.test(text) ? text.replace(notes, "").trim() : text;
}

export class ConversationMemory implements RecallSource {
  private entries: StoredMessage[] = [];
  private nodes: SummaryNode[] = [];
  private turn = 0;
  private systemPrompt: string;
  /** Real tokens per estimated one (see calibrate). */
  private scale = 1;
  /** Output tokens of the latest replies (see replyRoom). */
  private replies: number[] = [];
  /** Pictures given to the model since clients were last told (see takeShown). */
  private shown: { images: { ref: string; mediaType: string; name?: string }[]; from: string }[] = [];
  /** Left out of what the model sees: rounds it made again and again (see foldRound). */
  private folded = new Set<number>();
  private outline?: (paths: string[], maxChars: number) => string;
  /** The workspace files a shell command names (see tools/outline.ts shellPaths). */
  private shellPaths?: (command: string) => string[];
  /** The plan of this turn, as the model sees it ("" without one). */
  private planView?: () => string;
  /** The model's working notes: what it keeps for itself, for this conversation. */
  private notes: WorkingNote[] = [];
  /** The last note id given: ids are never given twice, so an old id can't name a new note. */
  private lastNoteId = 0;
  /** The notes as they were when this turn began: they go with its request, the same all turn. */
  private turnNotes?: { turn: number; text: string };
  /** What was kept for the model when output was last cleared: it goes with the last cleared result until the next. */
  private kept?: { seq: number; text: string };
  /** What the last context() came to: the messages, the tools sent with them, and whether it all fits the window. */
  /** `systemTokens`: what of `tokens` are system messages (Athena's instructions, notes and summaries). */
  lastSize = { tokens: 0, toolTokens: 0, systemTokens: 0, fits: true };

  constructor(private opts: MemoryOptions) {
    this.systemPrompt = opts.systemPrompt;
    if (opts.store && opts.sessionId) {
      const loaded = opts.store.load(opts.sessionId);
      this.entries = loaded.messages;
      this.nodes = loaded.nodes;
      this.turn = this.entries.reduce((max, e) => Math.max(max, e.turn), 0);
      try {
        const saved = JSON.parse(opts.store.workingNotes(opts.sessionId) ?? "[]") as WorkingNote[] | { last: number; notes: WorkingNote[] };
        this.notes = Array.isArray(saved) ? saved : saved.notes;
        this.lastNoteId = Math.max(Array.isArray(saved) ? 0 : saved.last, ...this.notes.map((n) => n.id), 0);
      } catch {
        this.notes = [];
      }
    }
  }

  get currentTurn(): number {
    return this.turn;
  }

  get sessionId(): string | undefined {
    return this.opts.sessionId;
  }

  /** The whole conversation, nothing shortened (for transcripts and tests). */
  get messages(): Message[] {
    return [{ role: "system", content: this.systemPrompt }, ...this.entries.map((e) => e.message)];
  }

  setSystemPrompt(prompt: string) {
    this.systemPrompt = prompt;
  }

  /**
   * Room kept for the reply, thinking included: at least an eighth of the window (within reason), and at least what the
   * model's recent replies took, with some to spare, so a model that thinks at length isn't cut off mid-reply. At most
   * half the window.
   */
  private replyRoom(window: number): number {
    const base = Math.min(8192, Math.max(1024, Math.floor(window / 8)));
    const seen = this.replies.length ? Math.max(...this.replies) : 0;
    return Math.min(Math.floor(window / 2), Math.max(base, Math.ceil(seen * 1.25)));
  }

  /** How long a reply was (output tokens, thinking included); one cut off for room needed more than it got. */
  noteReply(outputTokens: number | undefined, cutOff: boolean) {
    if (!outputTokens) return;
    this.replies.push(cutOff ? Math.ceil(outputTokens * 1.5) : outputTokens);
    if (this.replies.length > 8) this.replies.shift();
  }

  /** A different model or window changes how much fits; compaction follows from here on. */
  setLimits(policy: CompactionPolicy, contextWindow: number) {
    this.opts.policy = policy;
    this.opts.contextWindow = contextWindow;
  }

  /**
   * Writes outlines of files as they are now (paths newest first, and how long it may get); `shellPaths` finds the
   * files a shell command named, so files read with the shell get outlines too.
   */
  setOutliner(outline: (paths: string[], maxChars: number) => string, shellPaths?: (command: string) => string[]) {
    this.outline = outline;
    this.shellPaths = shellPaths;
  }

  /** The plan of the turn, shown with the notes once tool output has been cleared. */
  setPlanView(view: (() => string) | undefined) {
    this.planView = view;
  }

  get workingNotes(): WorkingNote[] {
    return this.notes.map((n) => ({ ...n }));
  }

  /**
   * Keep new working notes and drop ones no longer true (ids like n3, or 3). Notes are kept within a share of the
   * window: a change that would pass it is refused, saying what they take, so the model drops or shortens some.
   */
  updateNotes({ add, drop }: { add: string[]; drop: string[] }): { ok: boolean; text: string } {
    const ids = drop.map((d) => Number(String(d).trim().replace(/^n/i, "")));
    const unknown = drop.filter((_, i) => !this.notes.some((n) => n.id === ids[i]));
    const kept = this.notes.filter((n) => !ids.includes(n.id));
    // A note already kept, word for word, isn't kept twice.
    const fresh = add.map((t) => t.trim()).filter(Boolean);
    const same = fresh.filter((t) => kept.some((n) => n.text === t));
    const added = [...new Set(fresh.filter((t) => !same.includes(t)))];
    let next = this.lastNoteId;
    const notes = [...kept, ...added.map((text) => ({ id: ++next, text, turn: this.turn }))];
    const size = notes.reduce((n, x) => n + x.text.length + 6, 0);
    const limit = this.notesLimit();
    if (size > limit) {
      return { ok: false, text: `Your notes would take ${size} characters, more than the ${limit} they may. Drop notes that are done or no longer true (the oldest come first below, with the turn each was written in), or say this one more briefly, then try again. Nothing was changed.

${renderNotes(this.notes, this.turn)}` };
    }
    this.notes = notes;
    this.lastNoteId = next;
    this.record((store, id) => store.setWorkingNotes(id, JSON.stringify({ last: next, notes })));
    const what = [added.length ? `kept ${added.length === 1 ? `n${next}` : `n${next - added.length + 1}-n${next}`}` : "", ids.length - unknown.length ? `dropped ${drop.length - unknown.length}` : ""].filter(Boolean).join(", ");
    const messages = unknown.filter((u) => /^m\d+$/i.test(String(u).trim()));
    const already = same.length ? ` Already noted: ${same.map((t) => `n${kept.find((n) => n.text === t)!.id}`).join(", ")}.` : "";
    const missing = unknown.length ? ` There was no note ${unknown.join(", ")}.${messages.length ? ` (${messages.join(", ")} ${messages.length === 1 ? "is a message id" : "are message ids"}, for recall; note ids look like n3. Cleared output needs nothing dropped.)` : ""}` : "";
    return { ok: true, text: `${what ? what[0]!.toUpperCase() + what.slice(1) : "No change"}.${already}${missing} Your notes now (${size} of ${limit} characters; this list stays in view until you change them):
${renderNotes(notes, this.turn) || "(none)"}` };
  }

  private notesLimit(): number {
    return Math.max(2000, Math.min(12_000, Math.floor(this.opts.contextWindow * NOTES_SHARE * CHARS_PER_TOKEN)));
  }

  beginTurn(userText: string, images?: ImagePart[]) {
    this.turn++;
    if (this.turn === 1 && this.opts.store && this.opts.sessionId) this.opts.store.setTitleIfMissing(this.opts.sessionId, (userText || "Image").slice(0, 80));
    const stored = images?.length ? images.map((im) => this.keep(im)) : undefined;
    this.add({ role: "user", content: userText, ...(stored ? { images: stored } : {}) });
    this.turnNotes = undefined;
    this.notesAtTurnStart();
  }

  /** Pictures the model was given (with a tool's result, or by Athena), for clients to show; stored ones only. */
  private noteShown(images: ImagePart[], from: string) {
    const kept = images.flatMap((i) => (i.ref ? [{ ref: i.ref, mediaType: i.mediaType, ...(i.name ? { name: i.name } : {}) }] : []));
    if (kept.length) this.shown.push({ images: kept, from });
  }

  /** The pictures given to the model since the last call, oldest first. */
  takeShown(): { images: { ref: string; mediaType: string; name?: string }[]; from: string }[] {
    return this.shown.splice(0);
  }

  /** Save an image's bytes in the blob store and keep just the reference. */
  private keep(im: ImagePart): ImagePart {
    if (!this.opts.blobs || !im.data) return im;
    const ref = this.opts.blobs.put(Buffer.from(im.data, "base64"), im.mediaType);
    return { mediaType: im.mediaType, ref, ...(im.name ? { name: im.name } : {}) };
  }

  /** Images of recent turns get their bytes; older ones turn into a note (they stay recallable). */
  private withImages(e: StoredMessage): Message {
    const m = e.message;
    if ((m.role !== "user" && m.role !== "tool") || !m.images?.length) return m;
    if (e.turn > this.turn - IMAGE_TURNS) {
      const images = m.images.map((im) => (im.data ? im : { ...im, data: im.ref ? this.opts.blobs?.base64(im.ref) : undefined })).filter((im) => im.data);
      return { ...m, images };
    }
    const names = m.images.map((im) => im.name ?? "image").join(", ");
    return { ...m, images: undefined, content: `${m.content}\n\n[${m.images.length === 1 ? "An image was" : `${m.images.length} images were`} attached here (${names}); not shown again to save space.]` };
  }

  add(given: Message) {
    // (Not the notes: each list of them repeats the ones before, and is the one place the model sees them whole.)
    const lean = given.role === "tool" && given.toolName !== "working_notes" ? { ...given, content: this.withoutRepeatedLines(given.content) } : given;
    const message = lean.role === "tool" && lean.images?.some((i) => i.data) ? { ...lean, images: lean.images.map((i) => this.keep(i)) } : lean;
    if (message.role === "tool" && message.images?.length) this.noteShown(message.images, message.toolName);
    const entry: StoredMessage = { seq: (this.entries.at(-1)?.seq ?? 0) + 1, turn: this.turn, message, compacted: false };
    this.entries.push(entry);
    if (this.opts.store && this.opts.sessionId) this.opts.store.addMessage(this.opts.sessionId, entry);
  }

  /**
   * A tool result with each long line that an earlier result of this turn already had (a build printing the same
   * list of 15,000 characters every time) replaced by where to find it: the same text over and over only fills the
   * context, and seeing it once says what it has to say.
   */
  private withoutRepeatedLines(text: string): string {
    const LONG = 1000;
    const lines = text.split("\n");
    if (!lines.some((l) => l.length >= LONG)) return text;
    const earlier = new Map<string, number>();
    for (const e of this.entries) {
      if (e.turn !== this.turn || e.message.role !== "tool") continue;
      for (const l of e.message.content.split("\n")) if (l.length >= LONG && !earlier.has(l)) earlier.set(l, e.seq);
    }
    return lines.map((l) => (l.length >= LONG && earlier.has(l) ? `[The same ${l.length}-character line as in an earlier result of this turn (recall id m${earlier.get(l)}).]` : l)).join("\n");
  }

  /**
   * Say something to the model in the middle of its turn. Normally a message like the person's. But for a model that
   * gets its thinking back, such a message looks like a new request, and its template drops all thinking before it:
   * there it comes as the result of a call on the model's own last message, which is plain tool use to any template.
   */
  remind(text: string, asResult: boolean, images?: ImagePart[]) {
    const last = this.entries.at(-1);
    const m = last?.message;
    const thought = this.entries.some((e) => e.turn === this.turn && e.message.role === "assistant" && e.message.thinking);
    if (!asResult || !thought || !last || m?.role !== "assistant" || m.toolCalls?.length) {
      const stored = images?.map((i) => this.keep(i));
      if (stored?.length) this.noteShown(stored, REMINDER);
      return this.add({ role: "user", content: text, ...(stored ? { images: stored } : {}) });
    }
    const call: ToolCall = { id: `${REMINDER}-${last.seq}`, name: REMINDER, args: {} };
    last.message = { ...m, toolCalls: [call] };
    if (this.opts.store && this.opts.sessionId) this.opts.store.setToolCalls(this.opts.sessionId, last.seq, [call]);
    this.add({ role: "tool", toolCallId: call.id, toolName: REMINDER, content: text, ...(images ? { images } : {}) });
  }

  /**
   * The last rounds were the same (calls and results): the model sees only the last of them, with a note on its
   * result. (The record keeps all.)
   */
  foldRound(times: number, note: string) {
    const turn = this.entries.filter((e) => e.turn === this.turn && !this.folded.has(e.seq));
    const starts = turn.flatMap((e, i) => (e.message.role === "assistant" && e.message.toolCalls?.length ? [i] : []));
    const last = starts.at(-1);
    if (last === undefined) return;
    const from = starts.at(-Math.min(times, starts.length))!;
    const same = (i: number) => JSON.stringify((turn[i]!.message as { toolCalls?: ToolCall[] }).toolCalls?.map((c) => [c.name, c.args]));
    for (let k = 0; k < starts.length - 1; k++) {
      const i = starts[k]!;
      if (i < from || same(i) !== same(last)) continue;
      for (let j = i; j < starts[k + 1]!; j++) this.folded.add(turn[j]!.seq);
    }
    const e = turn.at(-1)!;
    if (e.message.role !== "tool") return;
    const text = e.message.content.replace(/\n\n\[This exact call has been made [\s\S]*$/, "");
    e.message = { ...e.message, content: `${text}\n\n${note}` };
  }

  /** This turn's thoughts that end like this aren't given back to the model any more. (The record keeps them.) */
  dropThoughts(ending: string) {
    for (const e of this.entries) {
      const m = e.message;
      if (e.turn === this.turn && m.role === "assistant" && m.thinking?.endsWith(ending)) e.message = { ...m, thinking: undefined };
    }
  }

  /** Before a turn: summarize finished turns beyond the ones kept, then fold old summaries. */
  async summarizeOld(summarizer?: Summarizer): Promise<void> {
    // Runs before the next turn begins, so every turn up to the current number is finished.
    const finished = [...new Set(this.entries.filter((e) => e.turn <= this.turn && e.coveredBy === undefined).map((e) => e.turn))].sort((a, b) => a - b);
    const toSummarize = finished.slice(0, Math.max(0, finished.length - this.opts.policy.keepTurns));
    if (toSummarize.length) {
      const covered = this.entries.filter((e) => toSummarize.includes(e.turn) && e.coveredBy === undefined);
      const transcript = toSummarize.map((t) => this.turnTranscript(t)).join("\n\n");
      const summary = (await this.safeSummary(summarizer, transcript)) + exactDetails(covered.map((e) => textOf(e.message)));
      this.addNode({ summary, level: 1, coversSeqs: covered.map((e) => e.seq), coversNodes: [] });
    }
    const top = this.nodes.filter((n) => n.coveredBy === undefined);
    if (top.length >= this.opts.policy.foldAt) {
      const fold = top.slice(0, Math.max(2, Math.floor(top.length / 2)));
      const transcript = fold.map((n) => `[Summary s${n.id}]: ${n.summary}`).join("\n");
      const summary = (await this.safeSummary(summarizer, transcript)) + exactDetails(fold.map((n) => n.summary));
      this.addNode({ summary, level: Math.max(...fold.map((n) => n.level)) + 1, coversSeqs: [], coversNodes: fold.map((n) => n.id) });
    }
  }

  /**
   * What the model is sent this round. Compacts (persistently) when needed. `toolTokens` is what the tools'
   * descriptions take: they share the window with the messages.
   */
  context(toolTokens = 0, { holdClearing = false } = {}): Message[] {
    let out = this.assemble();
    const window = this.opts.contextWindow;
    const size = (msgs: Message[]) => Math.round(tokensOf(msgs) * this.scale);
    // Messages keep to their share; and everything together leaves the reply room.
    const room = window - this.replyRoom(window) - toolTokens;
    const budget = Math.min(window * this.opts.policy.budgetShare, MAX_BUDGET, room);
    if (!holdClearing && size(out) > budget && this.clearResults((size(out) - budget * CLEAR_TO) / this.scale)) out = this.assemble();
    // Still more than the window takes with the reply's room (the newest results and the calls that made them can be
    // whole files): clear the newer ones too, all but the latest. What they held is on disk or recallable, word for
    // word, which a shortened copy isn't. Even in a step held for notes: a prompt past the window can't be sent at all.
    if (size(out) > room && this.clearResults((size(out) - room) / this.scale, 1)) out = this.assemble();
    // Past what fits, engines cut the start of the prompt (or refuse it), so give things up here first, in order: the
    // thinking (it never goes into a file), then long answers of earlier turns, and only then the results themselves,
    // which the model quotes from when it edits (a shortened copy makes edits that don't apply). All of it stays
    // recallable.
    const maxChars = this.maxResultChars();
    const steps: AssembleLimits[] = [
      { dropThinking: true },
      { dropThinking: true, answerChars: 1500 },
      { dropThinking: true, answerChars: 500, resultChars: Math.floor(maxChars / 2) },
      { dropThinking: true, answerChars: 500, resultChars: Math.floor(maxChars / 4) },
      { dropThinking: true, answerChars: 500, resultChars: 1500 },
      { dropThinking: true, answerChars: 500, resultChars: 600 },
    ];
    for (const step of steps) {
      if (size(out) <= room) break;
      out = this.assemble({ ...step, resultChars: Math.min(maxChars, Math.max(600, step.resultChars ?? maxChars)) });
    }
    const tokens = size(out);
    this.lastSize = { tokens, toolTokens, systemTokens: size(out.filter((m) => m.role === "system")), fits: tokens + toolTokens <= window };
    return out;
  }

  /**
   * The results the next context() would clear, as what made each (a call and its main argument) and the id that
   * brings it back; [] when nothing would be. Nothing is cleared here: the model can first keep in its working notes
   * what it needs from them.
   */
  clearingDue(toolTokens = 0): { seq: number; call: string }[] {
    const window = this.opts.contextWindow;
    const room = window - this.replyRoom(window) - toolTokens;
    const budget = Math.min(window * this.opts.policy.budgetShare, MAX_BUDGET, room);
    const size = Math.round(tokensOf(this.assemble()) * this.scale);
    if (size <= budget) return [];
    const calls = new Map<string, ToolCall>();
    for (const e of this.entries) if (e.turn === this.turn && e.message.role === "assistant") for (const c of e.message.toolCalls ?? []) calls.set(c.id, c);
    return this.pickVictims((size - budget * CLEAR_TO) / this.scale).map((v) => {
      const c = calls.get((v.message as { toolCallId: string }).toolCallId);
      const main = c ? (c.args.path ?? c.args.command ?? c.args.pattern ?? c.args.query ?? c.args.url) : undefined;
      const what = typeof main === "string" ? main.replace(/\s+/g, " ") : "";
      return { seq: v.seq, call: `${c?.name ?? "a tool"}${what ? ` ${what.length > 120 ? `${what.slice(0, 117)}…` : what}` : ""}` };
    });
  }

  /**
   * A stand-in for cleared text that has been copied, alone on a line, into text a tool would write: the id of the
   * message that has the real text. (Text that merely mentions one, inside a line, is nobody's mistake.)
   */
  copiedStandIn(value: unknown): string | undefined {
    if (typeof value === "string") {
      for (const p of STAND_INS) {
        const seq = value.match(p)?.[1];
        if (seq && this.entries.some((e) => e.seq === Number(seq))) return `m${seq}`;
      }
      return undefined;
    }
    if (value && typeof value === "object") {
      for (const v of Object.values(value)) {
        const id = this.copiedStandIn(v);
        if (id) return id;
      }
    }
    return undefined;
  }

  /**
   * What the engine really counted for the prompt last sent. Its count is right and the estimate is low for code, so
   * estimates are scaled to it from here on (only up: some engines leave out what they had in their cache).
   */
  calibrate(inputTokens: number | undefined) {
    const { tokens, toolTokens } = this.lastSize;
    if (!inputTokens || tokens < 1000) return;
    const measured = (inputTokens - toolTokens) / (tokens / this.scale);
    if (Number.isFinite(measured)) this.scale = Math.min(1.6, Math.max(1, this.scale * 0.5 + measured * 0.5));
  }

  /** Record how turns go (for finding out later what happened; never shown to the model). */
  startTurnRecord(t: Omit<TurnRecord, "turn">) {
    this.record((s, id) => s.startTurn(id, { ...t, turn: this.turn }));
  }

  endTurnRecord(reason: string, error?: string) {
    this.record((s, id) => s.endTurn(id, this.turn, reason, error));
  }

  addRoundRecord(r: Omit<RoundRecord, "turn">) {
    this.record((s, id) => s.addRound(id, { ...r, turn: this.turn }));
  }

  get trials(): TrialState | undefined {
    const saved = this.opts.store && this.opts.sessionId ? this.opts.store.trials(this.opts.sessionId) : undefined;
    return saved ? (JSON.parse(saved) as TrialState) : undefined;
  }

  saveTrials(s: TrialState | undefined) {
    this.record((store, id) => store.setTrials(id, s ? JSON.stringify(s) : null));
  }

  private record(write: (store: MemoryStore, sessionId: string) => void) {
    if (!this.opts.store || !this.opts.sessionId) return;
    try {
      write(this.opts.store, this.opts.sessionId);
    } catch {
      /* a record is never worth failing a turn over (the conversation may just have been deleted) */
    }
  }

  recall({ query, id }: { query?: string; id?: string }): string {
    if (id) return this.open(id.trim());
    if (!query?.trim()) return "Give a query to search this conversation, or an id (like m12 or s3) to open.";
    const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
    const hits: string[] = [];
    for (const n of this.nodes) {
      if (terms.every((t) => n.summary.toLowerCase().includes(t))) hits.push(`s${n.id} (summary): ${snippet(n.summary, terms[0]!)}`);
    }
    for (const e of [...this.entries].reverse()) {
      const text = textOf(e.message);
      if (terms.every((t) => text.toLowerCase().includes(t))) hits.push(`m${e.seq} (${describe(e.message)}, turn ${e.turn}): ${snippet(text, terms[0]!)}`);
      if (hits.length >= 10) break;
    }
    return hits.length ? `Matches (open one with its id):\n${hits.join("\n")}` : `Nothing in this conversation matches "${query}".`;
  }

  // ---- internals ----

  private async safeSummary(summarizer: Summarizer | undefined, transcript: string): Promise<string> {
    if (summarizer) {
      try {
        const s = await summarizer(transcript.slice(-60_000));
        if (s) return s;
      } catch {
        /* fall back to a code summary below */
      }
    }
    return fallbackSummary(transcript);
  }

  private addNode(node: Omit<SummaryNode, "id">) {
    const id = this.opts.store && this.opts.sessionId ? this.opts.store.addNode(this.opts.sessionId, node) : (this.nodes.at(-1)?.id ?? 0) + 1;
    this.nodes.push({ ...node, id });
    for (const e of this.entries) if (node.coversSeqs.includes(e.seq)) e.coveredBy = id;
    for (const n of this.nodes) if (node.coversNodes.includes(n.id)) n.coveredBy = id;
  }

  private turnTranscript(turn: number): string {
    const es = this.entries.filter((e) => e.turn === turn);
    const ask = es.find((e) => e.message.role === "user");
    const answer = [...es].reverse().find((e) => e.message.role === "assistant" && e.message.content.trim());
    const tools = toolsUsed(es);
    return [
      `Person: ${ask ? textOf(ask.message) : ""}`,
      tools ? `(Athena used: ${tools})` : "",
      `Athena: ${answer ? answer.message.content : "(no answer)"}`,
    ].filter(Boolean).join("\n");
  }

  /**
   * Clear older tool results of the current turn, oldest first, until about `tokens` are saved, keeping the newest
   * `keep` of them. False when none could be.
   */
  private clearResults(tokens: number, keep = KEEP_RESULTS): boolean {
    const victims = this.pickVictims(tokens, keep);
    if (!victims.length) return false;
    for (const v of victims) v.compacted = true;
    const text = this.keptState();
    this.kept = text ? { seq: victims.at(-1)!.seq, text } : undefined;
    if (this.opts.store && this.opts.sessionId) this.opts.store.markCompacted(this.opts.sessionId, victims.map((v) => v.seq));
    return true;
  }

  /** The older tool results of the current turn that clearing about `tokens` takes, oldest first, past the newest `keep`. */
  private pickVictims(tokens: number, keep = KEEP_RESULTS): StoredMessage[] {
    const results = this.entries.filter((e) => e.turn === this.turn && e.message.role === "tool" && e.message.toolName !== REMINDER);
    const calls = new Map<string, { call: ToolCall; thinking: number }>();
    for (const e of this.entries) {
      if (e.turn !== this.turn || e.message.role !== "assistant") continue;
      for (const call of e.message.toolCalls ?? []) calls.set(call.id, { call, thinking: estimateTokens(e.message.thinking ?? "") });
    }
    const maxChars = this.maxResultChars();
    const victims: StoredMessage[] = [];
    let saved = 0;
    // The model's latest notes stay in view; earlier lists of them are out of date anyway.
    const latestNotes = results.findLast((e) => e.message.role === "tool" && e.message.toolName === "working_notes" && !e.message.isError);
    for (const e of results.slice(0, -keep)) {
      if (saved >= tokens) break;
      if (e.compacted || e.message.role !== "tool" || e === latestNotes) continue;
      const made = calls.get(e.message.toolCallId);
      const args = made ? Object.values(made.call.args).filter(isLong).reduce((n: number, v) => n + estimateTokens(String(v)), 0) : 0;
      // (A shown result is clipped to its share; its call's thinking goes with it.)
      const worth = (e.message.images?.length ?? 0) * IMAGE_TOKENS + Math.min(estimateTokens(e.message.content), Math.ceil(maxChars / CHARS_PER_TOKEN)) + args + (made?.thinking ?? 0) - estimateTokens(stub(e));
      if (worth < WORTH_CLEARING) continue;
      victims.push(e);
      saved += worth;
    }
    return victims;
  }

  /** Files read or changed in this turn, newest first: by the file tools, and named in shell commands. */
  private filesTouched(): string[] {
    const calls = this.entries.filter((e) => e.turn === this.turn).flatMap((e) => (e.message.role === "assistant" ? (e.message.toolCalls ?? []) : []));
    const paths = calls.flatMap((c) => {
      if (FILE_TOOLS.has(c.name) && typeof c.args.path === "string") return [String(c.args.path)];
      if (c.name === "bash" && typeof c.args.command === "string" && this.shellPaths) return this.shellPaths(c.args.command);
      return [];
    });
    return [...new Set(paths.reverse())];
  }

  /**
   * What is kept for the model when output is cleared: its working notes, the plan, and outlines of the turn's files
   * as they are on disk then. In Athena's words, so the model doesn't take it for the person's. "" when there's none.
   */
  private keptState(): string {
    const parts: string[] = [];
    if (this.notes.length) parts.push(`Your working notes (kept with working_notes; they last across turns):\n${renderNotes(this.notes, this.turn)}`);
    const plan = this.planView?.();
    if (plan) parts.push(`The plan:\n${plan}`);
    const files = this.outline?.(this.filesTouched(), Math.min(6000, Math.floor(this.opts.contextWindow * 0.06 * CHARS_PER_TOKEN)));
    if (files) parts.push(`The files of this turn as they were on disk at this point (outlines; read a file to see all of it):\n${files}`);
    if (!parts.length) return "";
    return `[Athena's working state at this point, when older output was cleared. Athena keeps this for you; it is not from the person. What you did and noted after this comes later in the conversation.\n\n${parts.join("\n\n")}]`;
  }

  /** The working notes as the turn began, to go with its request ("" without notes). The same all turn. */
  private notesAtTurnStart(): string {
    if (this.turnNotes?.turn !== this.turn) {
      this.turnNotes = { turn: this.turn, text: this.notes.length ? `[Athena: your working notes from earlier (kept with working_notes; not from the person):\n${renderNotes(this.notes, this.turn)}]` : "" };
    }
    return this.turnNotes.text;
  }

  private maxResultChars(): number {
    return Math.floor(this.opts.contextWindow * this.opts.policy.maxResultShare * CHARS_PER_TOKEN);
  }

  private assemble(limits: AssembleLimits = {}): Message[] {
    const top = this.nodes.filter((n) => n.coveredBy === undefined);
    const shortened = top.length > 0 || this.entries.some((e) => e.compacted || (e.turn < this.turn && e.message.role === "tool"));
    const out: Message[] = [{ role: "system", content: shortened ? `${this.systemPrompt}\n\n${MEMORY_NOTE}` : this.systemPrompt }];
    for (const n of top) out.push({ role: "system", content: `[Summary s${n.id} of earlier conversation]\n${n.summary}` });

    // Finished turns: request, final answer, tools used.
    const finishedTurns = [...new Set(this.entries.filter((e) => e.turn < this.turn && e.coveredBy === undefined).map((e) => e.turn))];
    for (const t of finishedTurns) {
      const es = this.entries.filter((e) => e.turn === t && e.coveredBy === undefined);
      const ask = es.find((e) => e.message.role === "user");
      const answer = [...es].reverse().find((e) => e.message.role === "assistant" && e.message.content.trim());
      const tools = toolsUsed(es);
      const first = es[0]!.seq;
      const last = es.at(-1)!.seq;
      // Athena's note on the turn goes with the request, never in the model's own words: a model copies what it
      // appears to have said, and answered with only this note.
      const note = tools ? `\n\n${TURN_NOTE} ${tools}. Details: recall ids m${first}-m${last}.]` : "";
      if (ask) {
        const m = this.withImages(ask);
        out.push(note ? { ...m, content: m.content + note } : m);
      }
      const said = answer?.message.content ?? "(no answer)";
      out.push({ role: "assistant", content: (answer && limits.answerChars ? clip(said, limits.answerChars, answer.seq) : said) + (ask ? "" : note) });
    }

    // Current turn, with stubs for compacted tool output.
    const notesBefore = this.notesAtTurnStart();
    const kept = this.kept && this.entries.some((e) => e.seq === this.kept!.seq && e.turn === this.turn && e.compacted) ? this.kept : undefined;
    const current = this.entries.filter((e) => e.turn === this.turn && !this.folded.has(e.seq));
    const compactedCalls = new Set(current.filter((e) => e.compacted && e.message.role === "tool").map((e) => (e.message as { toolCallId: string }).toolCallId));
    /** Calls whose long arguments are left out: where the whole call is. */
    const callAt = new Map<string, number>();
    for (const e of current) {
      if (e.message.role !== "assistant") continue;
      for (const c of e.message.toolCalls ?? []) if (compactedCalls.has(c.id) && Object.values(c.args).some(isLong)) callAt.set(c.id, e.seq);
    }
    const maxChars = limits.resultChars ?? this.maxResultChars();
    for (const e of current) {
      const m = e.message;
      if (m.role === "tool") {
        const content = e.compacted ? stub(e, callAt.get(m.toolCallId)) + (kept?.seq === e.seq ? `\n\n${kept.text}` : "") : clip(m.content, maxChars, e.seq);
        const { images, ...rest } = this.withImages(e) as typeof m;
        out.push({ ...rest, content, ...(images?.length && !e.compacted ? { images } : {}) });
      } else if (m.role === "assistant" && m.toolCalls?.some((c) => compactedCalls.has(c.id))) {
        // The thinking behind calls whose results are gone goes with them.
        out.push({ role: "assistant", content: m.content, toolCalls: m.toolCalls.map((c) => (compactedCalls.has(c.id) ? shrinkArgs(c) : c)) });
      } else if (m.role === "assistant" && m.thinking && limits.dropThinking) {
        const { thinking: _t, ...rest } = m;
        out.push(rest);
      } else if (m.role === "user" && notesBefore && e === current.find((x) => x.message.role === "user")) {
        const asked = this.withImages(e);
        out.push({ ...asked, content: `${asked.content}\n\n${notesBefore}` });
      } else out.push(this.withImages(e));
    }
    return out;
  }

  private open(id: string): string {
    const m = id.match(/^([ms])(\d+)$/i);
    if (!m) return `"${id}" is not an id. Ids look like m12 (a message) or s3 (a summary).`;
    const n = Number(m[2]);
    if (m[1]!.toLowerCase() === "m") {
      const e = this.entries.find((x) => x.seq === n);
      if (!e) return `There is no message m${n} in this conversation.`;
      const calls = e.message.role === "assistant" && e.message.toolCalls?.length ? `\nTool calls: ${JSON.stringify(e.message.toolCalls.map((c) => ({ name: c.name, args: c.args })))}` : "";
      return `m${n} (${describe(e.message)}, turn ${e.turn}):\n${clip(textOf(e.message, false), 20_000, n)}${calls}`;
    }
    const node = this.nodes.find((x) => x.id === n);
    if (!node) return `There is no summary s${n} in this conversation.`;
    const parts = [`s${n}: ${node.summary}`];
    if (node.coversNodes.length) parts.push(`It combines summaries ${node.coversNodes.map((x) => `s${x}`).join(", ")}; open those for more.`);
    if (node.coversSeqs.length) {
      parts.push("Covers these messages (open any id for the full text):");
      for (const seq of node.coversSeqs) {
        const e = this.entries.find((x) => x.seq === seq);
        if (e) parts.push(`m${seq} (${describe(e.message)}): ${clip(textOf(e.message), 300, seq)}`);
      }
    }
    return parts.join("\n");
  }
}

function textOf(m: Message, withCalls = true): string {
  if (m.role === "assistant" && withCalls && m.toolCalls?.length) {
    return `${m.content}\n${m.toolCalls.map((c) => `${c.name} ${JSON.stringify(c.args)}`).join("\n")}`.trim();
  }
  return m.content;
}

function describe(m: Message): string {
  if (m.role === "tool") return `${m.toolName} result${m.isError ? ", error" : ""}`;
  if (m.role === "assistant") return m.toolCalls?.length ? `Athena, calling ${m.toolCalls.map((c) => c.name).join(", ")}` : "Athena";
  return m.role === "user" ? "person" : m.role;
}

function toolsUsed(es: StoredMessage[]): string {
  const calls = es.flatMap((e) => (e.message.role === "assistant" ? (e.message.toolCalls ?? []) : [])).filter((c) => c.name !== REMINDER);
  if (!calls.length) return "";
  const labels = calls.map((c) => {
    const main = c.args.path ?? c.args.command ?? c.args.pattern ?? c.args.query ?? c.args.id;
    const s = typeof main === "string" ? main.replace(/\s+/g, " ") : "";
    return s ? `${c.name} ${s.length > 50 ? s.slice(0, 47) + "…" : s}` : c.name;
  });
  const unique = [...new Set(labels)];
  return unique.length > 12 ? `${unique.slice(0, 12).join(", ")} and ${unique.length - 12} more` : unique.join(", ");
}

function stub(e: StoredMessage, callSeq?: number): string {
  const m = e.message as { toolName: string; content: string; isError?: boolean };
  const lines = m.content.split("\n").length;
  return `[${m.toolName} output cleared to save space (${lines} line${lines === 1 ? "" : "s"}${m.isError ? ", it was an error" : ""}). recall id m${e.seq} shows it${callSeq ? `, m${callSeq} the whole call` : ""}.]`;
}

function renderNotes(notes: WorkingNote[], now?: number): string {
  return notes.map((n) => `n${n.id}${n.turn !== undefined && n.turn !== now ? ` (turn ${n.turn})` : ""}. ${n.text}`).join("\n");
}

/** The stand-ins above, as they'd look copied onto a line of their own. */
const STAND_INS = [
  /^\s*\[\d+ characters, cleared to save space; recall m(\d+) shows them\]\s*$/m,
  /^\s*\[\w+ output cleared to save space \([^)]*\)\. recall id m(\d+) shows it[^\]]*\]\s*$/m,
  /^\s*\[\.\.\. \d+ characters cut here to save space; recall id m(\d+) shows all of it \.\.\.\]\s*$/m,
];

const isLong = (v: unknown) => typeof v === "string" && v.length > 300;

/**
 * A cleared call keeps its short arguments. Long ones are left out altogether: a note in their place looks like the
 * argument itself, and models have sent it back as a file's content.
 */
function shrinkArgs(c: ToolCall): ToolCall {
  return { ...c, args: Object.fromEntries(Object.entries(c.args).filter(([, v]) => !isLong(v))) };
}

function clip(text: string, maxChars: number, seq: number): string {
  if (text.length <= maxChars) return text;
  const half = Math.floor(maxChars / 2);
  return `${text.slice(0, half)}\n[... ${text.length - maxChars} characters cut here to save space; recall id m${seq} shows all of it ...]\n${text.slice(-half)}`;
}

function snippet(text: string, term: string): string {
  const i = text.toLowerCase().indexOf(term);
  const start = Math.max(0, i - 80);
  const s = text.slice(start, start + 220).replace(/\s+/g, " ");
  return (start > 0 ? "…" : "") + s + (start + 220 < text.length ? "…" : "");
}

function tokensOf(messages: Message[]): number {
  return messages.reduce((n, m) => {
    const images = m.role === "user" || m.role === "tool" ? (m.images?.filter((i) => i.data).length ?? 0) : 0;
    const thinking = m.role === "assistant" && m.thinking ? estimateTokens(m.thinking) : 0;
    return n + estimateTokens(textOf(m)) + thinking + images * IMAGE_TOKENS;
  }, 0);
}

/** Tighter limits for when the prompt wouldn't fit the window otherwise. */
interface AssembleLimits {
  resultChars?: number;
  answerChars?: number;
  dropThinking?: boolean;
}
