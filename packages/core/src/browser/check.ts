// Running a page the way a person would, and saying what happened in words a
// text model can use. A verdict with its evidence: "no" names what is wrong,
// "yes" says only what was seen, and what can't be told is never called a pass.

import { readFileSync, statSync } from "node:fs";
import path from "node:path";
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
}

interface Moment {
  frames: number;
  draws: number;
  vertices?: number;
  gl: number;
  canvases: number;
  picture?: Picture;
  text: string;
  controls?: string[];
}

interface Raw {
  faults: Fault[];
  notes: string[];
  steps: { step: Record<string, unknown>; failed?: string; value?: string; frames: number; draws: number; change?: number; text?: string; newFaults?: number; locked?: boolean }[];
  server?: { ok: boolean; port?: number; said?: string };
  loaded: boolean;
  start?: Moment;
  end?: Moment;
  broken?: string;
}

export interface PageCheck {
  verdict: "yes" | "no" | "unknown";
  faults: Fault[];
  /** For the model. */
  report: string;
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
  if (!/<script\b/i.test(readFileSync(path.join(workspace, page), "utf8"))) return undefined;
  const server = has("server.js") ? "node server.js" : has("server.mjs") ? "node server.mjs" : undefined;
  return { page, ...(server && page === "index.html" ? { command: server } : {}) };
}

export async function checkPage(setup: BrowserSetup, workspace: string, job: Job, signal?: AbortSignal): Promise<PageCheck> {
  const { result, said } = await runInJail(setup, workspace, job, signal);
  if (!result) return { verdict: "unknown", faults: [], report: `Couldn't tell: the check itself didn't work (${said}).` };
  return judge(result as Raw, job);
}

const KIND: Record<string, string> = {
  error: "Error", console: "Console error", shader: "Shader", webgl: "WebGL", request: "File", server: "Server", load: "Loading", stuck: "Stuck", stopped: "Stuck", blank: "Picture",
};

export function judge(raw: Raw, job: Job): PageCheck {
  const faults = [...raw.faults];
  const s = raw.start;
  const e = raw.end ?? s;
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
  if (e && s && e !== s && s.canvases && !dead) lines.push(`At the end: ${e.frames} frames, ${e.draws} draw calls, ${pic(e.picture)}.`);
  for (const n of raw.notes) lines.push(`Note: ${n}`);
  return { verdict, faults, report: lines.join("\n").slice(0, 4000) };
}

/** The same problems again, whatever else the report says. */
export const faultKey = (c: PageCheck) => c.faults.map((f) => `${f.kind}:${f.text.slice(0, 120)}:${f.where ?? ""}`).sort().join("\n");
