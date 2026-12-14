// Noticing a reply that is stuck: the same passage word for word again and again, or a thought going over the same
// ground in other words. Both only fire on output that has stopped going anywhere, never on long thinking as such.

/** Ends what is kept of a thought that went in circles. */
export const STOPPED_THOUGHT = "\n[…the same thought repeated; stopped]";

/**
 * Notices a reply going round in circles: the same passage, word for word, again and again. (Thinking models do
 * this when they write a tool call inside their thinking, where it never runs, and start the thought over.)
 */
export class RepeatWatch {
  private buf = "";
  private sinceCheck = 0;
  /** Where the repeating stretch starts, once it's noticed. */
  start = -1;

  constructor(
    private readonly passage = 300,
    private readonly times = 4,
  ) {}

  add(chunk: string): boolean {
    this.buf += chunk;
    this.sinceCheck += chunk.length;
    if (this.sinceCheck < 400 || this.buf.length < this.passage * this.times) return false;
    this.sinceCheck = 0;
    const tail = this.buf.slice(-this.passage);
    const windowStart = Math.max(0, this.buf.length - 12_000);
    const found: number[] = [];
    for (let i = this.buf.indexOf(tail, windowStart); i !== -1 && found.length < this.times; i = this.buf.indexOf(tail, i + 1)) found.push(i);
    if (found.length < this.times) return false;
    this.start = found[0]!;
    return true;
  }
}

/**
 * Notices a thought that goes over the same ground again and again in slightly other words: how much of each stretch
 * this thought has already said (runs of six words, whatever the numbers in them). Ordinary thinking, however long,
 * stays far below this; measured on 317 long thoughts of ten models, only ones that were really stuck came above.
 */
export class CircleWatch {
  private rest = "";
  private words: string[] = [];
  private seen = new Set<string>();
  private said = 0;
  private count = 0;
  private inARow = 0;

  constructor(
    private readonly stretch = 700,
    private readonly share = 0.45,
    private readonly times = 3,
  ) {}

  add(chunk: string): boolean {
    const text = this.rest + chunk;
    // The last word may go on in the next chunk.
    const cut = text.search(/[\p{L}\p{N}_.#-]+$/u);
    this.rest = cut === -1 ? "" : text.slice(cut);
    const whole = cut === -1 ? text : text.slice(0, cut);
    for (const w of whole.toLowerCase().replace(/-?\d+(\.\d+)?/g, "#").match(/[\p{L}_#]+/gu) ?? []) {
      this.words.push(w);
      if (this.words.length > 6) this.words.shift();
      if (this.words.length < 6) continue;
      const run = this.words.join(" ");
      if (this.seen.has(run)) this.said++;
      this.seen.add(run);
      if (++this.count < this.stretch) continue;
      this.inARow = this.said / this.count >= this.share ? this.inARow + 1 : 0;
      this.said = this.count = 0;
      if (this.inARow >= this.times) return true;
    }
    return false;
  }
}

/** A thought that went in circles, each sentence once, and of a long one the end. */
export function withoutRepeats(text: string, keep = 1500): string {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const s of text.split(/(?<=[.!?:]\s)|\n+/)) {
    const key = s.trim().toLowerCase().replace(/\s+/g, " ");
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(s.trim());
  }
  let n = 0;
  const from = out.findLastIndex((s) => (n += s.length + 1) > keep) + 1;
  return (from < out.length ? out.slice(from) : out.slice(-1)).join(" ").slice(0, keep);
}
