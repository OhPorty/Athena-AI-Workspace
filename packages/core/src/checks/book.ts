// The checks of a conversation: written once from what the person asked for, by a call of their own that sees only
// the request and the project's files, kept with the conversation, run whenever the program is.

import { promises as fs } from "node:fs";
import path from "node:path";
import type { BrowserSetup } from "../browser/jail.ts";
import { parseModule, scriptOutline } from "../tools/js.ts";
import { fail, ok, type Tool } from "../tools/types.ts";
import { describeChecks, runChecks, type Check, type CheckResult } from "./run.ts";

export interface BookState {
  /** They were written, or it was found that there is nothing to check. */
  asked: boolean;
  checks: Check[];
}

/** Less than this says too little to make checks of. */
const ENOUGH_SAID = 150;
const MOST = 10;
const SKIP = new Set(["node_modules", "dist", "build", "out", "coverage", "vendor"]);

export class CheckBook {
  private state: BookState;

  constructor(
    readonly setup: BrowserSetup,
    readonly workspace: string,
    saved: BookState | undefined,
    private readonly save: (s: BookState) => void,
  ) {
    this.state = saved ?? { asked: false, checks: [] };
  }

  get checks(): readonly Check[] {
    return this.state.checks;
  }

  async run(signal?: AbortSignal): Promise<CheckResult[]> {
    if (!this.state.checks.length) return [];
    const results = await runChecks(this.setup, this.workspace, this.state.checks, signal);
    let news = false;
    for (const r of results) {
      const c = this.state.checks.find((x) => x.says === r.says);
      if (c && r.state === "fails" && !c.failedOnce) news = c.failedOnce = true;
    }
    if (news) this.save(this.state);
    return results;
  }

  put(check: Check) {
    const rest = this.state.checks.filter((c) => c.says !== check.says);
    this.state = { asked: true, checks: [...rest, check].slice(-MOST) };
    this.save(this.state);
  }

  remove(says: string): boolean {
    const rest = this.state.checks.filter((c) => c.says !== says);
    const had = rest.length < this.state.checks.length;
    this.state = { ...this.state, checks: rest };
    this.save(this.state);
    return had;
  }

  /** Whether this is the time to write them: something was asked for, and there are files that can be run by themselves. */
  async wanted(said: string): Promise<boolean> {
    return !this.state.asked && said.length >= ENOUGH_SAID && (await runnable(this.workspace)).length > 0;
  }

  /** Write them. `complete` is the model, in a fresh context. Gives what they say. */
  async write(said: string, complete: (messages: { role: "user" | "assistant"; content: string }[]) => Promise<string>, signal?: AbortSignal): Promise<string[]> {
    const files = await runnable(this.workspace);
    this.state = { ...this.state, asked: true };
    this.save(this.state);
    if (!files.length) return [];
    const ask = task(said, files);
    const reply = await complete([{ role: "user", content: ask }]);
    let found = parseChecks(reply);
    if (!found.length || signal?.aborted) return [];
    // One chance to put right those that don't fit the files; what still doesn't is left out.
    const broken = (await runChecks(this.setup, this.workspace, found, signal)).filter((r) => r.state === "broken");
    if (broken.length && !signal?.aborted) {
      const again = await complete([
        { role: "user", content: ask },
        { role: "assistant", content: reply },
        { role: "user", content: `These can't be run as they are:\n${broken.map((b) => `- ${b.says}: ${b.why}`).join("\n")}\nWrite just these again, corrected, with the same first lines.` },
      ]).catch(() => "");
      const fixed = new Map(parseChecks(again).map((c) => [c.says, c]));
      found = found.map((c) => fixed.get(c.says) ?? c);
    }
    const results = await runChecks(this.setup, this.workspace, found, signal);
    const checks = found.filter((_, i) => results[i] && results[i]!.state !== "broken").map((c) => ({ ...c, ...(results[found.indexOf(c)]!.state === "fails" ? { failedOnce: true } : {}) }));
    this.state = { asked: true, checks: checks.slice(0, MOST) };
    this.save(this.state);
    return this.state.checks.map((c) => c.says);
  }
}

interface File {
  path: string;
  text: string;
}

/** Scripts that offer functions and don't touch a page: they can be run by themselves. */
export async function runnable(root: string): Promise<File[]> {
  const out: File[] = [];
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > 5 || out.length > 40) return;
    for (const e of await fs.readdir(dir, { withFileTypes: true }).catch(() => [])) {
      if (e.name.startsWith(".")) continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (!SKIP.has(e.name)) await walk(p, depth + 1);
      } else if (/\.m?js$/.test(e.name) && !/\.(test|spec|config)\.m?js$/.test(e.name)) {
        const text = await fs.readFile(p, "utf8").catch(() => "");
        if (text.length > 60_000 || !/^\s*export\b/m.test(text) || /\b(document|window|canvas|navigator)\s*[.[(]/.test(text) || !parseModule(text).program) continue;
        if (scriptOutline(text).some((l) => l.includes("("))) out.push({ path: path.relative(root, p).split(path.sep).join("/"), text });
      }
    }
  };
  await walk(root, 0);
  return out;
}

function task(said: string, files: File[]): string {
  let room = 40_000;
  const shown = files.map((f) => {
    const whole = f.text.length <= room;
    if (whole) room -= f.text.length;
    return `### ${f.path}\n${whole ? f.text : `It offers:\n${scriptOutline(f.text).join("\n")}`}`;
  });
  return `A person asked for this program:

${said.slice(-8000)}

These of its files can be run by themselves with node. They may be wrong; what the person asked for is what counts.

${shown.join("\n\n")}

Write short checks that find out whether the program does what the person asked for, as a person would test it: set something up, run it, look at what came of it. Where time passes, call the function that moves it on, in small steps, for as long as it may reasonably take. Each check holds for a right program and fails for a wrong one, and its assertion's message says what was found instead, with the values that show it. Check what comes out of the program, not how it does it. Three to eight of them, only for what can be found out from these files. If the person didn't ask for anything that can be checked so, reply with just: none.

Each is a module of its own, run from the project's folder: import what it needs ("./js/rules.js"); assert (node:assert/strict) is there already. Write each like this:

## one sentence, in the person's words, of what should be so
\`\`\`js
import { thing } from "./js/rules.js";
...
assert.ok(result, \`what was found instead: \${...}\`);
\`\`\``;
}

export function parseChecks(text: string): Check[] {
  const out: Check[] = [];
  for (const m of text.matchAll(/^#{1,4}[ \t]+(.+?)[ \t]*\n+```(?:js|javascript|mjs)?[ \t]*\n([\s\S]*?)```/gm)) {
    const says = m[1]!.replace(/^(check\s*)?\d+[.:)]\s*/i, "").replace(/[*`]/g, "").replace(/[.:]$/, "").trim().slice(0, 200);
    if (says && !out.some((c) => c.says === says)) out.push({ says, code: m[2]! });
  }
  return out.slice(0, MOST);
}

/** Lets the model run them, and put right one that is wrong. */
export function makeChecksTool(book: CheckBook): Tool {
  return {
    name: "checks",
    description:
      "Checks of what the person asked for: short programs run on the project's own files with node, each saying in a sentence what should be so. They are run by themselves after changes; this runs them now, adds or corrects one (say + code, a module that imports the project's files and uses assert), or removes one that is wrong. A quick way to find out what some code does with certain values, instead of working it out.",
    readOnly: true,
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["run", "set", "remove"] },
        says: { type: "string", description: "For set and remove: what should be so, in one sentence" },
        code: { type: "string", description: 'For set: e.g. import { step } from "./js/sim.js"; ... assert.ok(x > 1, `x was ${x}`)' },
        why: { type: "string", description: "For changing or removing one: what is wrong with it" },
      },
      required: ["action"],
    },
    async run(args, ctx) {
      const says = String(args.says ?? "").trim();
      if (args.action === "set") {
        if (!says || !String(args.code ?? "").trim()) return fail("Give says and code.");
        book.put({ says, code: String(args.code) });
      } else if (args.action === "remove" && !book.remove(says)) return fail(`There is no check that says exactly that. There are: ${book.checks.map((c) => c.says).join("; ") || "none"}`);
      const results = await book.run(ctx.signal);
      if (!results.length) return ok("There are no checks.");
      return results.some((r) => r.state === "fails") ? fail(describeChecks(results, [...book.checks])) : ok(describeChecks(results, [...book.checks]));
    },
  };
}
