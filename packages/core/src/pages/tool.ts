// The page tool: Athena shows longer, structured work as a page (in a panel
// beside the conversation, saved as pages/<name>.html in the project) instead
// of a wall of Markdown in the chat. Small models fill in a kind's fields and
// a template lays it out; larger models may write the page's HTML themselves.
// Pages only ever go in pages/, so making one never needs a yes.

import { promises as fs } from "node:fs";
import path from "node:path";
import type { Tool } from "../tools/types.ts";
import { pageHtml } from "./page.ts";
import { HELPERS, PAGE_KINDS, renderKind, TEMPLATE_STYLE, type PageKind } from "./templates.ts";

const MAX_HTML = 2_000_000;

export const pageName = (s: string) =>
  s
    .toLowerCase()
    .replace(/\.html?$/, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60) || "page";

/** A model's own HTML: just the body part, whole documents included. */
function bodyOf(html: string): { body: string; script?: string; style?: string } {
  const doc = html.match(/<body[^>]*>([\s\S]*?)<\/body>/i)?.[1] ?? html.replace(/<!doctype[^>]*>|<\/?html[^>]*>|<head>[\s\S]*?<\/head>/gi, "");
  const styles = [...html.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/gi)].map((m) => m[1]).join("\n");
  return { body: doc.replace(/<style[^>]*>[\s\S]*?<\/style>/gi, ""), style: styles || undefined };
}

export function makePageTool(opts: { workspace: string; large: boolean }): Tool {
  const kinds = Object.entries(PAGE_KINDS)
    .map(([k, label]) => `${k} (${label.toLowerCase()})`)
    .join(", ");
  return {
    name: "page",
    readOnly: true,
    description: [
      "Show longer, structured work as a page beside the conversation instead of in the chat: code reviews, comparisons of options, explanations of how something works, and reports on finished work. Short answers stay in the chat.",
      `kind: ${kinds}. content is an object with that kind's fields:`,
      '- review: {"summary": "...", "findings": [{"severity": "high|medium|low", "title": "...", "file": "src/x.ts", "line": "42", "detail": "...", "fix": "..."}], "good": ["..."]}',
      '- comparison: {"summary": "...", "recommendation": "...", "options": [{"name": "...", "summary": "...", "pros": ["..."], "cons": ["..."]}], "criteria": [{"name": "Speed", "values": {"<option name>": "..."}}]}',
      '- explainer: {"summary": "...", "sections": [{"heading": "...", "body": "Markdown"}], "terms": [{"term": "...", "meaning": "..."}]}',
      '- report: {"summary": "...", "done": ["..."], "changes": [{"file": "...", "what": "..."}], "checks": [{"name": "tests", "result": "pass|fail|skip", "detail": "..."}], "problems": ["..."], "next": ["..."]}',
      ...(opts.large
        ? [
            "Or give html instead of content: your own page body (headings, tables, SVG; inline <script> is allowed). Pages run isolated with no network, so use the built-in helpers rather than libraries: Athena.chart('#el', {type: 'bar'|'line'|'pie', labels: [...], series: [{name, values: [...]}]}), and <table class=\"sortable\">.",
          ]
        : []),
      "Using the same name again replaces that page. After making a page, reply with a short summary; the person sees the page itself.",
    ].join("\n"),
    parameters: {
      type: "object",
      properties: {
        title: { type: "string", description: "The page's title" },
        kind: { type: "string", enum: Object.keys(PAGE_KINDS), description: "What kind of page" },
        content: { description: "The kind's fields (see above)" },
        ...(opts.large ? { html: { type: "string", description: "Instead of content: the page body as HTML" } } : {}),
        name: { type: "string", description: "File name under pages/ (default: from the title)" },
      },
      required: ["title"],
    },
    async run(args) {
      const title = String(args.title ?? "").trim() || "Untitled";
      const kind = (Object.keys(PAGE_KINDS).includes(String(args.kind)) ? args.kind : "explainer") as PageKind;
      let content = args.content;
      if (typeof content === "string" && /^\s*[[{]/.test(content)) {
        try {
          content = JSON.parse(content);
        } catch {
          /* treated as text */
        }
      }
      let html: string;
      if (opts.large && typeof args.html === "string" && args.html.trim()) {
        if (args.html.length > MAX_HTML) return { content: "That page is too large.", isError: true };
        const own = bodyOf(args.html);
        html = pageHtml({ title, kicker: PAGE_KINDS[kind], body: own.body, style: TEMPLATE_STYLE + (own.style ?? ""), script: HELPERS });
      } else {
        if (content === undefined || content === null || content === "") return { content: `Give content: the ${kind} fields.`, isError: true };
        html = pageHtml({ title, kicker: PAGE_KINDS[kind], meta: new Date().toLocaleString([], { dateStyle: "medium", timeStyle: "short" }), body: renderKind(kind, content), style: TEMPLATE_STYLE, script: HELPERS });
      }
      const rel = `pages/${pageName(String(args.name ?? title))}.html`;
      await fs.mkdir(path.join(opts.workspace, "pages"), { recursive: true });
      await fs.writeFile(path.join(opts.workspace, rel), html);
      return { content: `Made the page ${rel} ("${title}"); the person sees it now. Reply with a short summary, not the page again.`, page: { path: rel, title } };
    },
  };
}
