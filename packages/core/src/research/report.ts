// A research run as an HTML page: the checked answer with numbered source
// links, disagreements, what wasn't found, how it was checked, the sources
// read, and follow-up questions.

import { marked } from "marked";
import { escapeHtml, pageHtml } from "../pages/page.ts";
import type { ResearchRun } from "./pipeline.ts";

/** Markdown from the pipeline: page text in it is already inert (no raw tags); links only to pages that were read. */
function md(text: string): string {
  const html = marked.parse(text, { async: false, gfm: true }) as string;
  // Belt and braces: nothing script-like survives into a report.
  return html.replace(/<(script|style|iframe|object|embed)[\s\S]*?<\/\1>/gi, "").replace(/\son\w+="[^"]*"/gi, "").replace(/href="(?!https?:|#)[^"]*"/gi, 'href="#"');
}

export function reportHtml(run: ResearchRun): string {
  const read = run.sources.filter((s) => s.status === "read");
  const used = new Set(run.claims.filter((c) => c.supported && (run.usedClaimIds ?? []).includes(c.id)).map((c) => c.source));
  const listed = read.filter((s) => used.has(s.id));
  const date = new Date(run.finishedAt ?? run.createdAt).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
  const verified = run.claims.filter((c) => c.supported && !c.inherited).length;
  const corroborated = run.claims.filter((c) => c.supported && c.verdict === "corroborated").length;
  const body = [
    `<ul class="stats"><li>${read.length} pages read</li><li>${verified} claims verified</li><li>${corroborated} confirmed by a second site</li>${run.disputes.length ? `<li>${run.disputes.length} disagreement${run.disputes.length === 1 ? "" : "s"}</li>` : ""}</ul>`,
    run.status === "done" ? `<section class="answer">${md(run.report)}</section>` : `<p class="callout">${escapeHtml(run.status === "error" ? `This research stopped: ${run.error ?? "unknown error"}` : run.status === "cancelled" ? "This research was cancelled." : run.detail)}</p>`,
    listed.length
      ? `<h2>Sources</h2><ol class="sources">${listed
          .map((s) => `<li><span class="n">[${s.n}]</span><span><a href="${escapeHtml(s.url)}" rel="noopener noreferrer" target="_blank">${escapeHtml(s.title)}</a><br><span class="domain">${escapeHtml(s.domain)}${s.partlyRead ? " · partly read" : ""}</span></span></li>`)
          .join("")}</ol>`
      : "",
    run.suggestions.length ? `<h2>Worth asking next</h2><ul class="chips">${run.suggestions.map((q) => `<li>${escapeHtml(q)}</li>`).join("")}</ul>` : "",
  ].join("\n");
  return pageHtml({ title: run.question, kicker: "Research", meta: `${date} · ${run.depth} depth${run.model ? ` · ${run.model.replace(/^[^:]+:/, "")}` : ""}`, body });
}

/** A short version for the conversation: the answer's first paragraph, without links. */
export function reportSummary(run: ResearchRun): string {
  if (run.status !== "done") return run.status === "error" ? `Research stopped: ${run.error}` : `Research ${run.status}.`;
  const first = run.report.split(/\n\s*\n/).find((p) => p.trim() && !p.startsWith("#")) ?? "";
  return first.replace(/\[\\\[\d+\\\]\]\([^)]*\)/g, "").replace(/\s+/g, " ").trim();
}
