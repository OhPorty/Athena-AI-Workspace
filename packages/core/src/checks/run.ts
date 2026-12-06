// What the person asked for, as short programs that find out whether it is so. Models work rules out in their heads,
// step by step, for many minutes, and get them wrong; running them takes a second. Each check runs on the project's
// own files, in the same jail as a page: nothing in there can be changed or reached.

import { spawn } from "node:child_process";
import { jailArgs, type BrowserSetup } from "../browser/jail.ts";
import type { Fault, PageCheck } from "../browser/check.ts";

export interface Check {
  /** What should be so, in the person's terms. */
  says: string;
  /** JavaScript (an ES module, run from the project's folder). */
  code: string;
  /** It has failed at least once: it can tell right from wrong. */
  failedOnce?: boolean;
}

export interface CheckResult {
  says: string;
  state: "holds" | "fails" | "broken";
  why: string;
}

const SECONDS = 15;
const AT_ONCE = 4;

/** What a page would have and node hasn't. */
const SHIM = `const m = new Map(); Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: (k) => (m.has(String(k)) ? m.get(String(k)) : null), setItem: (k, v) => void m.set(String(k), String(v)), removeItem: (k) => void m.delete(String(k)), clear: () => m.clear(), key: (i) => [...m.keys()][i] ?? null, get length() { return m.size; } } });`;

export async function runChecks(setup: BrowserSetup, workspace: string, checks: Check[], signal?: AbortSignal): Promise<CheckResult[]> {
  const out: CheckResult[] = [];
  let next = 0;
  const worker = async () => {
    for (let i = next++; i < checks.length && !signal?.aborted; i = next++) out[i] = await runCheck(setup, workspace, checks[i]!, signal);
  };
  await Promise.all(Array.from({ length: Math.min(AT_ONCE, checks.length) }, worker));
  return signal?.aborted ? [] : out;
}

function runCheck(setup: BrowserSetup, workspace: string, check: Check, signal?: AbortSignal): Promise<CheckResult> {
  if (!/\bassert\b|\bthrow\b/.test(check.code)) return Promise.resolve({ says: check.says, state: "broken", why: "it asserts nothing, so it can't fail" });
  const own = /\bimport\b[^;\n]*\bassert\b/.test(check.code) ? "" : 'import assert from "node:assert/strict"; ';
  const argv = [...jailArgs(setup, workspace), "/node", "--max-old-space-size=512", "--no-warnings", "--import", `data:text/javascript,${encodeURIComponent(SHIM)}`, "--input-type=module", "-e", own + check.code];
  return new Promise((resolve) => {
    const child = spawn(setup.bwrap, argv, { stdio: ["ignore", "pipe", "pipe"], detached: true });
    let err = "";
    let printed = "";
    let late = false;
    child.stdout.on("data", (d: Buffer) => (printed.length < 4000 ? (printed += d.toString()) : undefined));
    child.stderr.on("data", (d: Buffer) => (err.length < 20_000 ? (err += d.toString()) : undefined));
    const kill = () => {
      try {
        if (child.pid) process.kill(-child.pid, "SIGKILL");
      } catch {
        /* already gone */
      }
    };
    const timer = setTimeout(() => {
      late = true;
      kill();
    }, SECONDS * 1000);
    if (signal?.aborted) kill();
    signal?.addEventListener("abort", kill, { once: true });
    child.on("error", (e) => (err += e.message));
    child.on("close", (code) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", kill);
      const said = printed.trim() ? ` It printed: ${printed.trim().replace(/\s+/g, " ").slice(0, 200)}` : "";
      if (late) return resolve({ says: check.says, state: "fails", why: `it wasn't done after ${SECONDS} seconds (a loop that doesn't end?)${said}` });
      if (code === 0) return resolve({ says: check.says, state: "holds", why: "" });
      if (code === 13) return resolve({ says: check.says, state: "fails", why: `it waits for something that never comes${said}` });
      const { why, broken } = reason(err);
      resolve({ says: check.says, state: broken ? "broken" : "fails", why: why + (broken ? "" : said) });
    });
  });
}

/** What went wrong, where in the project; and whether it is the check that doesn't fit, not the program. */
export function reason(err: string): { why: string; broken: boolean } {
  const lines = err.split("\n");
  const at = lines.findIndex((l) => /^(\w*Error)\b/.test(l.trim()) || /^Uncaught|^\w+Error \[/.test(l.trim()));
  const head = (at === -1 ? (lines.find((l) => l.trim()) ?? "it ended with an error") : lines[at]!).trim().replace(/^Uncaught\s+/, "");
  // An assertion's text can go on for a few lines, up to the stack.
  const more: string[] = [];
  for (let i = at + 1; at !== -1 && i < lines.length && !/^\s+at /.test(lines[i]!) && more.length < 12; i++) if (lines[i]!.trim()) more.push(lines[i]!.trim());
  const frames = lines.filter((l) => /^\s+at /.test(l));
  const place = frames.map((l) => l.match(/\/ws\/(?!\[eval)([^\s()]+?:\d+)(?::\d+)?/)?.[1]).find(Boolean) ?? lines.map((l) => l.match(/^file:\/\/\/ws\/(?!\[eval)([^\s]+?:\d+)/)?.[1]).find(Boolean);
  const inCheck = /\[eval\d*\]/.test(frames[0] ?? "") || /^(file:\/\/\/ws\/)?\[eval\d*\]/.test(lines[0] ?? "");
  const broken = (/ERR_MODULE_NOT_FOUND|does not provide an export named/.test(err) && !place) || (!place && inCheck && /^(ReferenceError|SyntaxError)/.test(head)) || (!place && inCheck && /is not a (function|constructor)/.test(head));
  const text = [head.replace(/^AssertionError \[ERR_ASSERTION\]: /, ""), ...more].join(" ").replace(/\s+/g, " ").replace(/file:\/\/\/ws\//g, "").replace(/\{ generatedMessage.*$/, "").trim();
  return { why: `${text.slice(0, 400)}${place ? ` (${place})` : ""}`, broken };
}

/** For the model: those that don't hold first. */
export function describeChecks(results: CheckResult[], checks: Check[]): string {
  const of = (s: CheckResult["state"]) => results.filter((r) => r.state === s);
  const [fails, broken, holds] = [of("fails"), of("broken"), of("holds")];
  const lines = [`Checks of what the person asked for, run on the project's own files: ${holds.length} of ${results.length} hold.`];
  for (const r of fails) lines.push(`- Doesn't hold: ${r.says}: ${r.why}`);
  for (const r of broken) lines.push(`- Couldn't be checked (the check doesn't fit the files: ${r.why}): ${r.says}. The checks tool can change it.`);
  if (holds.length) lines.push(`- Holds: ${holds.map((r) => r.says).join("; ")}`);
  const never = holds.filter((r) => checks.some((c) => c.says === r.says && !c.failedOnce));
  if (never.length) lines.push(`(Never seen to fail, so these may prove nothing: ${never.map((r) => r.says).join("; ")})`);
  return lines.join("\n");
}

/** The page's run and the checks' as one: what the program did. */
export function together(page: PageCheck | undefined, results: CheckResult[], checks: Check[]): PageCheck | undefined {
  if (!results.length) return page;
  const faults: Fault[] = results.filter((r) => r.state === "fails").map((r) => ({ kind: "check", text: `${r.says}: ${r.why}` }));
  const text = describeChecks(results, checks);
  if (!page) return { verdict: faults.length ? "no" : results.some((r) => r.state === "holds") ? "yes" : "unknown", faults, report: text };
  const verdict = faults.length ? "no" : page.verdict;
  return { ...page, verdict, faults: [...page.faults, ...faults], report: page.verdict === "no" ? `${page.report}\n${text}` : `${text}\n${page.report}` };
}
