// Pages from structured content, for models that shouldn't have to write HTML
// (and for anyone who wants a consistent look): code reviews, comparisons,
// explainers and reports. Input is read forgivingly, like make_file's.

import { marked } from "marked";
import { escapeHtml } from "./page.ts";

export type PageKind = "review" | "comparison" | "explainer" | "report";
export const PAGE_KINDS: Record<PageKind, string> = { review: "Code review", comparison: "Comparison", explainer: "Explainer", report: "Report" };

const str = (v: unknown): string => (v === null || v === undefined ? "" : typeof v === "string" ? v : typeof v === "object" ? JSON.stringify(v) : String(v));
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : v === undefined || v === null || v === "" ? [] : [v]);
const strs = (v: unknown): string[] => list(v).map(str).filter(Boolean);

/** Markdown from the model, as HTML: no raw tags, no script links. */
export function mdHtml(text: string): string {
  const html = marked.parse(text.replace(/</g, "&lt;"), { async: false, gfm: true }) as string;
  return html.replace(/href="(?!https?:|#|mailto:)[^"]*"/gi, 'href="#"');
}
const inline = (text: string) => mdHtml(text).replace(/^<p>([\s\S]*)<\/p>\s*$/, "$1");

const SEVERITY = ["high", "medium", "low", "info"] as const;
type Severity = (typeof SEVERITY)[number];
function severity(v: unknown): Severity {
  const s = str(v).toLowerCase();
  if (/crit|high|severe|major|bug|error/.test(s)) return "high";
  if (/med|warn|moderate/.test(s)) return "medium";
  if (/low|minor|nit|style/.test(s)) return "low";
  return SEVERITY.includes(s as Severity) ? (s as Severity) : "info";
}

function review(c: Record<string, unknown>): string {
  const findings = list(c.findings ?? c.issues ?? c.items).map((f) => {
    const o = (typeof f === "string" ? { title: f } : f) as Record<string, unknown>;
    return { sev: severity(o.severity ?? o.level ?? o.priority), title: str(o.title ?? o.issue ?? o.summary), file: str(o.file ?? o.path), line: str(o.line ?? o.lines), detail: str(o.detail ?? o.description ?? o.why), fix: str(o.fix ?? o.suggestion ?? o.recommendation) };
  });
  findings.sort((a, b) => SEVERITY.indexOf(a.sev) - SEVERITY.indexOf(b.sev));
  const counts = SEVERITY.map((s) => [s, findings.filter((f) => f.sev === s).length] as const).filter(([, n]) => n);
  return [
    c.summary ? `<div class="summary">${mdHtml(str(c.summary))}</div>` : "",
    `<ul class="stats">${counts.map(([s, n]) => `<li class="sev-${s}">${n} ${s}</li>`).join("")}${findings.length ? "" : "<li>No findings</li>"}</ul>`,
    ...findings.map(
      (f) => `<section class="finding sev-${f.sev}">
<div class="finding-head"><span class="sev">${f.sev}</span><h3>${inline(f.title || "Finding")}</h3></div>
${f.file ? `<div class="where"><code>${escapeHtml(f.file)}${f.line ? `:${escapeHtml(f.line)}` : ""}</code></div>` : ""}
${f.detail ? mdHtml(f.detail) : ""}
${f.fix ? `<div class="fix"><strong>Suggested fix</strong>${mdHtml(f.fix)}</div>` : ""}
</section>`,
    ),
    strs(c.good ?? c.strengths).length ? `<h2>What's good</h2><ul>${strs(c.good ?? c.strengths).map((g) => `<li>${inline(g)}</li>`).join("")}</ul>` : "",
  ].join("\n");
}

function comparison(c: Record<string, unknown>): string {
  const options = list(c.options ?? c.choices ?? c.items).map((o) => {
    const x = (typeof o === "string" ? { name: o } : o) as Record<string, unknown>;
    return { name: str(x.name ?? x.title ?? x.option), summary: str(x.summary ?? x.description), pros: strs(x.pros ?? x.advantages), cons: strs(x.cons ?? x.disadvantages), values: (x.values ?? x.scores ?? {}) as Record<string, unknown> };
  });
  const criteria = list(c.criteria ?? c.dimensions).map((k) => {
    const x = (typeof k === "string" ? { name: k } : k) as Record<string, unknown>;
    return { name: str(x.name ?? x.criterion), values: (x.values ?? {}) as Record<string, unknown> };
  });
  const cell = (crit: { name: string; values: Record<string, unknown> }, opt: (typeof options)[number]) => str(crit.values[opt.name] ?? opt.values[crit.name] ?? "");
  const rec = str(c.recommendation ?? c.verdict ?? c.conclusion);
  return [
    c.summary ? `<div class="summary">${mdHtml(str(c.summary))}</div>` : "",
    rec ? `<div class="callout"><strong>Recommendation:</strong> ${inline(rec)}</div>` : "",
    criteria.length && options.length
      ? `<table class="sortable"><thead><tr><th>Criterion</th>${options.map((o) => `<th>${escapeHtml(o.name)}</th>`).join("")}</tr></thead><tbody>${criteria
          .map((k) => `<tr><th>${escapeHtml(k.name)}</th>${options.map((o) => `<td>${inline(cell(k, o))}</td>`).join("")}</tr>`)
          .join("")}</tbody></table>`
      : "",
    `<div class="options">${options
      .map(
        (o) => `<section class="option"><h3>${escapeHtml(o.name)}</h3>${o.summary ? mdHtml(o.summary) : ""}
${o.pros.length ? `<div class="pros"><strong>For</strong><ul>${o.pros.map((p) => `<li>${inline(p)}</li>`).join("")}</ul></div>` : ""}
${o.cons.length ? `<div class="cons"><strong>Against</strong><ul>${o.cons.map((p) => `<li>${inline(p)}</li>`).join("")}</ul></div>` : ""}</section>`,
      )
      .join("")}</div>`,
  ].join("\n");
}

function explainer(c: Record<string, unknown>): string {
  const sections = list(c.sections ?? c.parts).map((s) => {
    const x = (typeof s === "string" ? { body: s } : s) as Record<string, unknown>;
    return { heading: str(x.heading ?? x.title), body: str(x.body ?? x.text ?? x.content) };
  });
  const terms = list(c.terms ?? c.glossary).map((t) => {
    const x = (typeof t === "string" ? { term: t } : t) as Record<string, unknown>;
    return { term: str(x.term ?? x.name), meaning: str(x.meaning ?? x.definition) };
  });
  return [
    c.summary ? `<div class="summary">${mdHtml(str(c.summary))}</div>` : "",
    ...sections.map((s) => `${s.heading ? `<h2>${escapeHtml(s.heading)}</h2>` : ""}${mdHtml(s.body)}`),
    terms.length ? `<h2>Terms</h2><dl class="terms">${terms.map((t) => `<dt>${escapeHtml(t.term)}</dt><dd>${inline(t.meaning)}</dd>`).join("")}</dl>` : "",
  ].join("\n");
}

const RESULT = (v: unknown) => {
  const s = str(v).toLowerCase();
  return /pass|ok|success|green|yes|done/.test(s) ? "pass" : /fail|error|red|no|broken/.test(s) ? "fail" : "skip";
};

function report(c: Record<string, unknown>): string {
  const changes = list(c.changes ?? c.changed ?? c.files).map((x) => {
    const o = (typeof x === "string" ? { what: x } : x) as Record<string, unknown>;
    return { file: str(o.file ?? o.path), what: str(o.what ?? o.change ?? o.description) };
  });
  const checks = list(c.checks ?? c.tests).map((x) => {
    const o = (typeof x === "string" ? { name: x } : x) as Record<string, unknown>;
    return { name: str(o.name ?? o.check ?? o.test), result: RESULT(o.result ?? o.status ?? "skip"), detail: str(o.detail ?? o.output) };
  });
  return [
    c.summary ? `<div class="summary">${mdHtml(str(c.summary))}</div>` : "",
    strs(c.done ?? c.completed).length ? `<h2>Done</h2><ul class="checklist">${strs(c.done ?? c.completed).map((d) => `<li>${inline(d)}</li>`).join("")}</ul>` : "",
    changes.length ? `<h2>Changes</h2><table><thead><tr><th>File</th><th>What changed</th></tr></thead><tbody>${changes.map((x) => `<tr><td>${x.file ? `<code>${escapeHtml(x.file)}</code>` : ""}</td><td>${inline(x.what)}</td></tr>`).join("")}</tbody></table>` : "",
    checks.length
      ? `<h2>Checks</h2><ul class="checks">${checks.map((x) => `<li class="${x.result}"><span class="mark">${{ pass: "✓", fail: "✕", skip: "–" }[x.result]}</span> ${inline(x.name)}${x.detail ? `<div class="detail">${inline(x.detail)}</div>` : ""}</li>`).join("")}</ul>`
      : "",
    strs(c.problems ?? c.issues).length ? `<h2>Problems</h2><ul>${strs(c.problems ?? c.issues).map((d) => `<li>${inline(d)}</li>`).join("")}</ul>` : "",
    strs(c.next ?? c.next_steps).length ? `<h2>Next</h2><ul>${strs(c.next ?? c.next_steps).map((d) => `<li>${inline(d)}</li>`).join("")}</ul>` : "",
  ].join("\n");
}

export function renderKind(kind: PageKind, content: unknown): string {
  const c = (content && typeof content === "object" && !Array.isArray(content) ? content : kind === "explainer" ? { sections: [str(content)] } : { summary: str(content) }) as Record<string, unknown>;
  return { review, comparison, explainer, report }[kind](c);
}

/** Extra styles for the templates (added to the base page style). */
export const TEMPLATE_STYLE = `
.summary > :last-child { margin-bottom: 0; }
.finding { background: var(--card); border: 1px solid var(--line); border-left: 4px solid var(--muted); border-radius: 10px; padding: 12px 16px; margin: 12px 0; }
.finding h3 { margin: 0; font-size: 15.5px; }
.finding-head { display: flex; gap: 10px; align-items: baseline; margin-bottom: 6px; }
.sev { text-transform: uppercase; font-size: 11px; font-weight: 800; letter-spacing: 0.06em; border-radius: 6px; padding: 2px 7px; background: var(--line); }
.sev-high { border-left-color: var(--danger); } .sev-high .sev, .stats .sev-high { background: var(--danger); color: #fff; }
.sev-medium { border-left-color: var(--gold); } .sev-medium .sev, .stats .sev-medium { background: var(--gold); color: #1b1405; }
.sev-low { border-left-color: var(--teal); } .sev-low .sev, .stats .sev-low { background: var(--teal-soft); }
.where { margin-bottom: 6px; font-size: 13px; }
.fix { background: var(--teal-soft); border-radius: 8px; padding: 8px 12px; margin-top: 8px; }
.fix strong { display: block; font-size: 12.5px; margin-bottom: 4px; }
.options { display: grid; grid-template-columns: repeat(auto-fit, minmax(240px, 1fr)); gap: 12px; margin-top: 14px; }
.option { background: var(--card); border: 1px solid var(--line); border-radius: 12px; padding: 12px 16px; }
.option h3 { margin-top: 0; }
.pros strong, .cons strong { font-size: 12.5px; text-transform: uppercase; letter-spacing: 0.05em; }
.pros strong { color: var(--teal); } .cons strong { color: var(--danger); }
.terms dt { font-weight: 700; margin-top: 8px; } .terms dd { margin: 2px 0 0 0; color: var(--muted); }
.checks { list-style: none; padding: 0; }
.checks li { padding: 6px 0; border-bottom: 1px solid var(--line); }
.checks .mark { display: inline-block; width: 20px; font-weight: 800; }
.checks .pass .mark { color: var(--teal); } .checks .fail .mark { color: var(--danger); } .checks .skip .mark { color: var(--muted); }
.checks .detail { color: var(--muted); font-size: 13px; margin-left: 24px; }
.checklist li::marker { content: "✓  "; color: var(--teal); }
table.sortable th { cursor: pointer; user-select: none; }
.chart { margin: 14px 0; }
.chart svg { width: 100%; height: auto; overflow: visible; }
.chart .legend { display: flex; flex-wrap: wrap; gap: 12px; font-size: 13px; color: var(--muted); margin-top: 6px; }
.chart .legend i { display: inline-block; width: 10px; height: 10px; border-radius: 2px; margin-right: 5px; }
`;

/**
 * Helpers for pages with scripts. Pages run isolated (no network, no access to
 * Athena), so instead of chart libraries they get these:
 *   Athena.chart(element or selector, { type: "bar" | "line" | "pie", labels: [...], series: [{ name, values: [...] }] })
 *   <table class="sortable"> sorts by a column when its header is clicked.
 */
export const HELPERS = `
(() => {
  const C = ["#138a80", "#c99a2e", "#c4402f", "#2b6cb0", "#6b46c1", "#2f855a", "#b83280", "#718096"];
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
  function chart(target, spec) {
    const el = typeof target === "string" ? document.querySelector(target) : target;
    if (!el) return;
    const labels = spec.labels || [], series = spec.series || [{ name: "", values: spec.values || [] }];
    const W = 640, H = 300, P = 40;
    let svg = "";
    if (spec.type === "pie") {
      const vals = series[0].values, total = vals.reduce((a, b) => a + (+b || 0), 0) || 1;
      let a0 = -Math.PI / 2;
      vals.forEach((v, i) => {
        const a1 = a0 + (2 * Math.PI * (+v || 0)) / total, big = a1 - a0 > Math.PI ? 1 : 0, r = 120, cx = W / 2, cy = H / 2;
        svg += '<path d="M' + cx + "," + cy + " L" + (cx + r * Math.cos(a0)) + "," + (cy + r * Math.sin(a0)) + " A" + r + "," + r + " 0 " + big + " 1 " + (cx + r * Math.cos(a1)) + "," + (cy + r * Math.sin(a1)) + ' Z" fill="' + C[i % C.length] + '"><title>' + esc(labels[i]) + ": " + esc(v) + "</title></path>";
        a0 = a1;
      });
    } else {
      const all = series.flatMap((s) => s.values.map(Number)), max = Math.max(0, ...all) || 1, min = Math.min(0, ...all);
      const y = (v) => H - P - ((v - min) / (max - min || 1)) * (H - 2 * P), n = labels.length || 1, bw = (W - 2 * P) / n;
      for (let t = 0; t <= 4; t++) {
        const v = min + ((max - min) * t) / 4, yy = y(v);
        svg += '<line x1="' + P + '" x2="' + (W - P / 2) + '" y1="' + yy + '" y2="' + yy + '" stroke="currentColor" opacity=".12"/><text x="' + (P - 6) + '" y="' + (yy + 4) + '" font-size="11" text-anchor="end" fill="currentColor" opacity=".6">' + esc(+v.toFixed(2)) + "</text>";
      }
      labels.forEach((l, i) => (svg += '<text x="' + (P + bw * i + bw / 2) + '" y="' + (H - P + 16) + '" font-size="11" text-anchor="middle" fill="currentColor" opacity=".7">' + esc(l) + "</text>"));
      series.forEach((s, k) => {
        if (spec.type === "line") {
          const pts = s.values.map((v, i) => P + bw * i + bw / 2 + "," + y(+v)).join(" ");
          svg += '<polyline points="' + pts + '" fill="none" stroke="' + C[k % C.length] + '" stroke-width="2.5"/>';
          s.values.forEach((v, i) => (svg += '<circle cx="' + (P + bw * i + bw / 2) + '" cy="' + y(+v) + '" r="3.5" fill="' + C[k % C.length] + '"><title>' + esc(s.name) + " " + esc(labels[i]) + ": " + esc(v) + "</title></circle>"));
        } else {
          const gw = (bw * 0.8) / series.length;
          s.values.forEach((v, i) => {
            const x = P + bw * i + bw * 0.1 + gw * k, top = Math.min(y(+v), y(0)), h = Math.abs(y(+v) - y(0));
            svg += '<rect x="' + x + '" y="' + top + '" width="' + Math.max(1, gw - 2) + '" height="' + h + '" rx="3" fill="' + C[k % C.length] + '"><title>' + esc(s.name) + " " + esc(labels[i]) + ": " + esc(v) + "</title></rect>";
          });
        }
      });
    }
    const legend = (spec.type === "pie" ? labels.map((l, i) => [l, C[i % C.length]]) : series.filter((s) => s.name).map((s, k) => [s.name, C[k % C.length]])).map(([n, c]) => '<span><i style="background:' + c + '"></i>' + esc(n) + "</span>").join("");
    el.classList.add("chart");
    el.innerHTML = (spec.title ? "<h3>" + esc(spec.title) + "</h3>" : "") + '<svg viewBox="0 0 ' + W + " " + H + '" role="img">' + svg + "</svg>" + (legend ? '<div class="legend">' + legend + "</div>" : "");
  }
  function sortable(table) {
    table.querySelectorAll("thead th").forEach((th, col) => {
      let asc = true;
      th.addEventListener("click", () => {
        const body = table.tBodies[0], rows = [...body.rows];
        const val = (r) => { const t = r.cells[col]?.textContent.trim() ?? ""; const n = parseFloat(t.replace(/[^0-9.-]/g, "")); return isNaN(n) ? t.toLowerCase() : n; };
        rows.sort((a, b) => (val(a) > val(b) ? 1 : val(a) < val(b) ? -1 : 0) * (asc ? 1 : -1));
        asc = !asc;
        rows.forEach((r) => body.appendChild(r));
      });
    });
  }
  window.Athena = { chart };
  document.addEventListener("DOMContentLoaded", () => document.querySelectorAll("table.sortable").forEach(sortable));
})();
`;
