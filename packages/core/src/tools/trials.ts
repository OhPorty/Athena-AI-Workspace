// Changes made while the same fault stayed: attempts that made no difference to it. When the fault is gone at last,
// they are still in the files, and nobody remembers which ones they were; so they are kept, and offered once.

import { promises as fs } from "node:fs";
import path from "node:path";

export interface Trial {
  path: string;
  /** For an edit: what it replaced, and with what. A file written whole has neither. */
  from?: string;
  to?: string;
}

export interface TrialState {
  /** The fault seen last. */
  fault: string;
  /** Since it was seen: nobody knows yet what they did. */
  open: Trial[];
  /** The same fault was still there after these. */
  tried: Trial[];
}

const MOST = 24;
const LONGEST = 4000;

export class Trials {
  private state?: TrialState;

  constructor(
    state: TrialState | undefined,
    private readonly save: (s: TrialState | undefined) => void,
  ) {
    this.state = state;
  }

  changed(t: Trial) {
    if (!this.state) return;
    if ((t.from?.length ?? 0) > LONGEST || (t.to?.length ?? 0) > LONGEST) t = { path: t.path };
    this.state.open = [...this.state.open, t].slice(-MOST);
    this.save(this.state);
  }

  /** What a run showed: its fault, or undefined when it works. Gives what was tried in vain, once it works. */
  saw(fault: string | undefined): Trial[] {
    const s = this.state;
    if (fault === undefined) {
      this.state = undefined;
      if (s) this.save(undefined);
      return s?.tried ?? [];
    }
    // Another fault (one may hide the other): what was changed since did something; what did nothing before, still did nothing.
    const tried = s ? (s.fault === fault ? [...s.tried, ...s.open] : s.tried) : [];
    this.state = { fault, open: [], tried: tried.slice(-MOST) };
    this.save(this.state);
    return [];
  }
}

/** Those that are still in the files, put as something to decide about. Empty when there are none. */
export async function leftover(root: string, tried: Trial[]): Promise<string> {
  const lines: string[] = [];
  const short = (s: string) => {
    const one = s.trim().replace(/\s+/g, " ");
    return one.length > 160 ? `${one.slice(0, 160)}…` : one || "nothing";
  };
  for (const t of tried) {
    if (t.from === undefined || t.to === undefined) continue; // a whole file: too much to say anything of use
    const text = await fs.readFile(path.resolve(root, t.path), "utf8").catch(() => undefined);
    if (text === undefined || !t.to.trim() || !text.includes(t.to)) continue;
    // Taken back since: what was there before is there again.
    if (t.from.trim() && t.from.includes(t.to) && text.includes(t.from)) continue;
    const line = `- ${t.path}: "${differs(t.from, t.to).map(short).join('" became "')}"`;
    if (!lines.includes(line)) lines.push(line);
  }
  if (!lines.length) return "";
  return `[The page runs now. These earlier changes were made while it showed the same fault before and after them, so they were not what fixed it, and they are still in the files:\n${lines.slice(-8).join("\n")}\nUndo the ones that were only guesses at it (a guess may have broken something that was right); keep what is right for its own reasons. Say in your answer which.]`;
}

/** The lines that differ, without the ones around them. */
function differs(from: string, to: string): [string, string] {
  const a = from.split("\n");
  const b = to.split("\n");
  while (a.length && b.length && a[0] === b[0]) {
    a.shift();
    b.shift();
  }
  while (a.length && b.length && a.at(-1) === b.at(-1)) {
    a.pop();
    b.pop();
  }
  return [a.join("\n"), b.join("\n")];
}
