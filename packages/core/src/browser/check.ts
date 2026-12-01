// Running a page the way a person would, and saying what happened in words a
// text model can use. A verdict with its evidence: "no" names what is wrong,
// "yes" says only what was seen, and what can't be told is never called a pass.

import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { misfits, shown } from "../tools/fit.ts";
import { aboutMatrix } from "./matrix.ts";
import { runInJail, type BrowserSetup, type Job } from "./jail.ts";

export interface Fault {
  kind: string;
  text: string;
  where?: string;
}

interface Picture {
  size: string;
  colours: number;
  oneColour: number;
  rows: string[];
  /** 48 by 27 dots, three hex digits each. */
  dots?: string;
}

interface Moment {
  frames: number;
  draws: number;
  vertices?: number;
  gl: number;
  canvases: number;
  /** Drawing contexts any script asked for. */
  contexts?: number;
  picture?: Picture;
  text: string;
  controls?: string[];
}

/** Where the points of a draw call land: what its vertex shader gives for them. */
export interface Landing {
  what: string;
  n: number;
  c: Record<"inside" | "behind" | "left" | "right" | "below" | "above" | "near" | "far" | "nan", number>;
  w: [number, number];
  matrices: { name: string; v: number[] }[];
  hides: string[];
  arrays: string[];
}

interface Raw {
  screen?: string;
  probe?: Landing[];
  faults: Fault[];
  notes: string[];
  steps: { step: Record<string, unknown>; failed?: string; value?: string; frames: number; draws: number; change?: number; text?: string; newFaults?: number; locked?: boolean }[];
  server?: { ok: boolean; port?: number; said?: string };
  loaded: boolean;
  start?: Moment;
  end?: Moment;
  broken?: string;
  console?: { where?: string; n: number; first: string; last?: string }[];
  printed?: number;
}

export interface PageCheck {
  verdict: "yes" | "no" | "unknown";
  faults: Fault[];
  /** For the model. */
  report: string;
  start?: Moment;
  end?: Moment;
  /** What it looked like at the end (a jpeg, base64). */
  screen?: string;
  /** How much of the picture differs from the run it is compared with, in percent. */
  differs?: number;
  /** The model has heard of this run: the next one is compared with it. */
  told?: () => void;
}

/** Which page to run, and what starts it, when nobody says: the page written last, else the project's own. */
export function defaultTarget(workspace: string, written: string[] = []): Job | undefined {
  const has = (f: string) => {
    try {
      return statSync(path.join(workspace, f)).isFile();
    } catch {
      return false;
    }
  };
  const page = [...written].reverse().find((f) => /\.html?$/i.test(f) && has(f)) ?? ["index.html", "public/index.html"].find(has);
  if (!page) return undefined;
  // A page alone in a folder of documents has nothing to run.
  const html = readFileSync(path.join(workspace, page), "utf8");
  if (!/<script\b/i.test(html)) return undefined;
  // One that has to be built first can't be run as it is.
  if (/<script\b[^>]*\ssrc\s*=\s*["']?[^"'\s>]+\.(tsx?|jsx|mts|vue|svelte)\b/i.test(html)) return undefined;
  const server = has("server.js") ? "node server.js" : has("server.mjs") ? "node server.mjs" : undefined;
  return { page, ...(server && page === "index.html" ? { command: server } : {}) };
}

export async function checkPage(setup: BrowserSetup, workspace: string, job: Job, signal?: AbortSignal): Promise<PageCheck> {
  const { result, said } = await runInJail(setup, workspace, job, signal);
  if (!result) return { verdict: "unknown", faults: [], report: `Couldn't tell: the check itself didn't work (${said}).` };
  const check = judge(result as Raw, job);
  if (check.verdict !== "no") return check;
  // What reading the files shows belongs to it: a page where nothing happens doesn't say why.
  const found = await misfits(workspace).catch(() => []);
  if (!found.length) return check;
  const lines = check.report.split("\n");
  const at = lines.findIndex((l, i) => i > 0 && !l.startsWith("- "));
  lines.splice(at === -1 ? lines.length : at, 0, "And from reading the files, which is probably why:", shown(found));
  return { ...check, report: lines.join("\n").slice(0, 6000) };
}

const KIND: Record<string, string> = {
  error: "Error", console: "Console error", shader: "Shader", webgl: "WebGL", request: "File", server: "Server", load: "Loading", stuck: "Stuck", stopped: "Stuck", blank: "Picture", control: "Buttons",
};

export function judge(raw: Raw, job: Job): PageCheck {
  const faults = [...raw.faults];
  const s = raw.start;
  const e = raw.end ?? s;
  if (e?.canvases && e.contexts === 0) faults.push({ kind: "blank", text: "The page has a canvas, but no script ever asked for its drawing context, so nothing is drawn on it." });
  if (s && e && s.canvases) {
    const gl = e.gl > 0;
    if (gl && e.draws === 0) faults.push({ kind: "blank", text: `It has a WebGL canvas but drew nothing: 0 draw calls in ${e.frames} frames.` });
    else if (e.frames === 0 && gl) faults.push({ kind: "blank", text: "Nothing is animated: requestAnimationFrame was never called." });
    else if (e.picture && e.picture.oneColour >= 99 && e.draws > 0) faults.push({ kind: "blank", text: `It draws (${e.draws} draw calls), but the whole picture is one colour (${e.picture.rows[1]}).` });
  }
  const lines: string[] = [];
  const what = `${job.command ? `"${job.command}", ` : ""}${job.page ?? "index.html"}`;
  const verdict: PageCheck["verdict"] = raw.broken && !faults.length ? "unknown" : faults.length ? "no" : raw.loaded ? "yes" : "unknown";
  if (verdict === "no") lines.push(`It doesn't work (${what}). What went wrong, first things first:`, ...faults.slice(0, 10).map((f) => `- ${KIND[f.kind] ?? f.kind}: ${f.text.trim().replace(/\s+/g, " ")}${f.where ? ` (${f.where})` : ""}`));
  else if (verdict === "yes") lines.push(`It ran without errors (${what}). Whether it looks and plays right can only partly be told from this:`);
  else lines.push(`Couldn't tell (${what}): ${raw.broken ?? "the page didn't load"}.`);
  if (raw.probe?.length && verdict === "no") lines.push(...landings(raw.probe));
  const pic = (p?: Picture) => (p ? `${p.size}, ${p.colours} colours, top ${p.rows[0]}, middle ${p.rows[1]}, bottom ${p.rows[2]}` : "no picture");
  if (s) {
    lines.push(`At the start: ${s.canvases ? `${s.canvases} canvas${s.canvases > 1 ? "es" : ""}, ${s.frames} frames, ${s.draws} draw calls (${s.vertices ?? 0} vertices), ${pic(s.picture)}` : "no canvas"}.${s.text ? ` Text: "${s.text.slice(0, 300)}"` : ""}${s.controls?.length ? ` Controls: ${s.controls.slice(0, 12).join(", ")}` : ""}`);
  }
  // Nothing at all came of the steps: one line says it.
  const dead = raw.steps.length > 1 && raw.steps.every((st) => !st.failed && st.value === undefined && !st.frames && !st.draws && !st.change && st.text === undefined && !st.newFaults);
  if (dead) lines.push(`Then: ${raw.steps.map((st) => String(st.step.do)).join(", ")}. Nothing changed.`);
  for (const st of dead ? [] : raw.steps) {
    const { do: act, ...rest } = st.step;
    const args = Object.entries(rest).map(([k, v]) => `${k} ${String(v).slice(0, 80)}`).join(", ");
    const saw = [
      st.failed ? `couldn't: ${st.failed}` : "",
      st.value !== undefined ? `= ${st.value}` : "",
      s?.canvases && !st.failed && act !== "read" ? `${st.frames} frames, ${st.draws} draw calls${st.change !== undefined ? `, ${st.change}% of the picture changed` : ""}${st.locked ? ", pointer locked" : ""}` : "",
      st.text !== undefined ? `text now: "${st.text}"` : "",
      st.newFaults ? `${st.newFaults} new problem${st.newFaults > 1 ? "s" : ""}` : "",
    ].filter(Boolean);
    lines.push(`- ${String(act)}${args ? ` (${args})` : ""}: ${saw.join("; ") || "nothing changed"}`);
  }
  if (raw.console?.length) {
    lines.push("What it printed to the console:");
    for (const c of raw.console) lines.push(`  ${c.where ? `${c.where}: ` : ""}${c.first}${c.n > 1 ? ` (${c.n} times${c.last && c.last !== c.first ? `; last: ${c.last}` : ""})` : ""}`);
  } else if (s) lines.push("It printed nothing to the console.");
  if (e && s && e !== s && s.canvases && !dead) lines.push(`At the end: ${e.frames} frames, ${e.draws} draw calls, ${pic(e.picture)}.`);
  for (const n of raw.notes) lines.push(`Note: ${n}`);
  return { verdict, faults, report: lines.join("\n").slice(0, 5000), start: s, end: e, ...(raw.screen ? { screen: raw.screen } : {}) };
}

/** What became of what was drawn, as numbers: a model can't see the picture, but it can read these. */
export function landings(probe: Landing[]): string[] {
  const num = (x: number) => String(Number(x.toPrecision(4)));
  const said: Record<string, string> = { inside: "inside the view", behind: "with gl_Position.w <= 0 (behind the camera)", left: "off to the left", right: "off to the right", below: "below the view", above: "above the view", near: "before the near plane", far: "beyond the far plane", nan: "not a number" };
  const lines = ["Where the biggest draw calls of a frame put their points (from running the vertex shader on the same data):"];
  let shown = "";
  for (const p of probe) {
    const parts = Object.entries(p.c).filter(([k, v]) => v || k === "inside").map(([k, v]) => `${v} ${said[k]}`);
    lines.push(`- ${p.what}: of ${p.n} points ${parts.join(", ")}; w is ${p.w[0] === p.w[1] ? `${num(p.w[0])} for every point` : `${num(p.w[0])} to ${num(p.w[1])}`}.${p.hides.length ? ` (${p.hides.join("; ")})` : ""}${p.arrays.length ? ` (${p.arrays.join("; ")})` : ""}`);
    if (shown) continue;
    // The matrices as the shader has them, row by row (so that M * vec4(x, y, z, 1) can be read off).
    for (const m of p.matrices) {
      const about = aboutMatrix(m.v);
      if (about) lines.push(`  ${m.name} ${about}.`);
    }
    for (const m of p.matrices) lines.push(`  ${m.name}, as rows: ${[0, 1, 2, 3].map((r) => `[${[0, 4, 8, 12].map((c) => num(m.v[c + r] ?? 0)).join(", ")}]`).join(" ")}`);
    shown = "yes";
  }
  if (probe.every((p) => p.c.inside === 0)) lines.push("  So none of their points is in the view: what is drawn can't be seen, whatever its colour.");
  else lines.push("  So some points are in the view: what hides them comes after the vertex shader (colour, culling, depth, blending).");
  return lines;
}

/**
 * Remembers how each page ran, so a run can say what changed since the last one the model heard of (not one that ran
 * in between and was dropped): the difference a change made is often what gives it away. (One for a conversation; the
 * tool and the check before a turn's end share it.)
 */
export class PageRuns {
  private last = new Map<string, Run>();
  private heard = new Map<string, Run>();

  /** With reuse, a page nothing was changed around since its last run isn't run again. */
  async run(setup: BrowserSetup, workspace: string, job: Job, signal?: AbortSignal, reuse = false): Promise<PageCheck> {
    const at = Date.now();
    const key = `${job.page ?? ""}|${job.command ?? ""}`;
    const had = this.last.get(key);
    if (reuse && had && !had.steps && !job.steps && untouched(workspace, had.at)) return this.compared(key, had, workspace);
    const check = await checkPage(setup, workspace, job, signal);
    // (One that was stopped, or didn't work, tells nothing to compare with.)
    if (check.verdict === "unknown") return check;
    const run = { check, at, steps: !!job.steps };
    this.last.set(key, run);
    return this.compared(key, run, workspace);
  }

  private compared(key: string, run: Run, workspace: string): PageCheck {
    const before = this.heard.get(key);
    const since = before && before !== run && whatChanged(before.check, run.check, changedFiles(workspace, before.at));
    return { ...run.check, ...(before && before !== run ? { differs: pictureChange(before.check, run.check) } : {}), ...(since ? { report: run.check.report.replace("\n", `\n${since}\n`) } : {}), told: () => void this.heard.set(key, run) };
  }
}

interface Run {
  check: PageCheck;
  at: number;
  steps: boolean;
}

/** More than this much of a picture differs only when something was changed (the same page run twice stays below it). */
const PICTURE_NOISE = 4;
const pictureDiffers = (n?: number) => n !== undefined && n > PICTURE_NOISE;
export const looksDifferent = (c: PageCheck) => pictureDiffers(c.differs);

/** How much of the picture differs between two runs, at the start or after the steps, whichever is more. */
export function pictureChange(before: PageCheck, now: PageCheck): number | undefined {
  const one = (a?: Picture, b?: Picture) => {
    if (!a?.dots || !b?.dots || a.dots.length !== b.dots.length) return undefined;
    let d = 0;
    const n = a.dots.length / 3;
    for (let i = 0; i < n; i++) {
      let off = 0;
      for (let k = 0; k < 3; k++) off += Math.abs(Number.parseInt(a.dots[i * 3 + k]!, 16) - Number.parseInt(b.dots[i * 3 + k]!, 16));
      if (off > 2) d++;
    }
    return Math.round((d / n) * 100);
  };
  const [s, e] = [one(before.start?.picture, now.start?.picture), one(before.end?.picture, now.end?.picture)];
  return s === undefined ? e : Math.max(s, e ?? 0);
}

export function whatChanged(before: PageCheck, now: PageCheck, files: string[]): string {
  const name = (f: Fault) => f.text.trim().replace(/\s+/g, " ").slice(0, 90);
  const had = new Set(before.faults.map(name));
  const has = new Set(now.faults.map(name));
  const parts: string[] = [];
  const [a, b] = [before.start, now.start];
  if (a && b) {
    if (a.draws !== b.draws && (a.draws === 0 || b.draws === 0 || Math.max(a.draws, b.draws) > Math.min(a.draws, b.draws) * 1.5)) parts.push(`draw calls at the start ${a.draws}, now ${b.draws}`);
    if ((a.frames === 0) !== (b.frames === 0)) parts.push(`frames ${a.frames}, now ${b.frames}`);
    const [pa, pb] = [a.picture, b.picture];
    if (pa && pb && (pa.rows.join() !== pb.rows.join() || Math.abs(pa.colours - pb.colours) > 3)) parts.push(`picture was ${pa.colours} colours (${pa.rows.join(", ")}), now ${pb.colours} (${pb.rows.join(", ")})`);
  }
  const differs = pictureChange(before, now);
  if (pictureDiffers(differs)) parts.push(`${differs}% of the picture looks different (whether better or worse can't be told from here)`);
  const gone = [...had].filter((x) => !has.has(x) && !/drew nothing|one colour/.test(x));
  const fresh = [...has].filter((x) => !had.has(x) && !/drew nothing|one colour/.test(x));
  if (gone.length) parts.push(`gone: ${gone.slice(0, 3).join(" / ")}`);
  if (fresh.length) parts.push(`new: ${fresh.slice(0, 3).join(" / ")}`);
  const what = files.length ? ` (changed since: ${files.slice(0, 8).join(", ")})` : " (no file changed since)";
  if (!parts.length) return `Since the last run${what}: the same faults${differs === undefined ? "" : differs ? `, and the picture is about the same (${differs}% of it differs; that little can also be by chance)` : ", and the same picture"}.`;
  const worse = a && b && a.draws > 0 && b.draws === 0;
  return `Since the last run${what}: ${parts.join("; ")}.${worse ? " It drew before: one of these changes stopped it." : ""}`;
}

function changedFiles(root: string, since: number): string[] {
  const out: string[] = [];
  const walk = (dir: string, depth: number) => {
    if (depth > 5 || out.length > 20) return;
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.name.startsWith(".") || e.name === "node_modules") continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p, depth + 1);
      else if (e.isFile() && statSync(p).mtimeMs > since) out.push(path.relative(root, p));
    }
  };
  try {
    walk(root, 0);
  } catch {
    /* gone while looking */
  }
  return out;
}

/** Nothing in the workspace was written, added or removed since then. When it can't be told: touched. */
function untouched(root: string, time: number): boolean {
  const since = time - 20; // clocks of filesystems are a little coarse
  let seen = 0;
  const walk = (dir: string): boolean => {
    if (statSync(dir).mtimeMs >= since) return false;
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.name.startsWith(".") || e.name === "node_modules") continue;
      if (++seen > 5000) return false;
      const p = path.join(dir, e.name);
      if (e.isDirectory() ? !walk(p) : statSync(p).mtimeMs >= since) return false;
    }
    return true;
  };
  try {
    return walk(root);
  } catch {
    return false;
  }
}

/** The same problems again, whatever else the report says. */
export const faultKey = (c: PageCheck) => c.faults.map((f) => `${f.kind}:${f.text.slice(0, 120).replace(/\d+/g, "#")}:${f.where ?? ""}`).sort().join("\n");
