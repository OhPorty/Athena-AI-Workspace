// Athena's HTML pages: reports and other documents meant to be read, shown in
// a sandboxed panel and saved as plain .html files. One stylesheet, light and
// dark, so every page looks like Athena; no scripts.

const STYLE = `
:root { --bg: #f6f8f8; --card: #ffffff; --fg: #1e2a30; --muted: #5d6b72; --line: #dde5e7; --teal: #138a80; --teal-soft: #e3f4f2; --gold: #c99a2e; --gold-soft: #fbf3df; --danger: #c4402f; --code: #f0f4f5; }
@media (prefers-color-scheme: dark) { :root { --bg: #0e1a20; --card: #13232b; --fg: #e3ecef; --muted: #93a6ad; --line: #24363f; --teal: #2bc0b4; --teal-soft: #13353a; --gold: #e3b94a; --gold-soft: #2e2817; --danger: #ec7564; --code: #0b1a23; } }
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--fg); font: 15.5px/1.6 Inter, "Segoe UI", system-ui, -apple-system, sans-serif; }
main { max-width: 820px; margin: 0 auto; padding: 32px 22px 64px; }
header { border-bottom: 3px solid var(--teal); padding-bottom: 14px; margin-bottom: 22px; }
.kicker { text-transform: uppercase; letter-spacing: 0.08em; font-size: 12px; font-weight: 700; color: var(--teal); margin: 0 0 6px; }
h1 { font-size: 28px; line-height: 1.25; margin: 0; }
.meta { color: var(--muted); font-size: 13px; margin-top: 8px; }
h2 { font-size: 19px; margin: 32px 0 10px; padding-top: 6px; }
h3 { font-size: 16px; margin: 22px 0 8px; }
p { margin: 0 0 12px; }
ul, ol { padding-left: 22px; margin: 0 0 12px; }
li { margin: 4px 0; }
a { color: var(--teal); }
a[href^="http"] { text-decoration: none; }
a[href^="http"]:hover { text-decoration: underline; }
code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.9em; background: var(--code); padding: 1px 5px; border-radius: 5px; }
pre { background: var(--code); padding: 12px 14px; border-radius: 10px; overflow-x: auto; }
table { border-collapse: collapse; width: 100%; margin: 12px 0; font-size: 14px; }
th, td { border: 1px solid var(--line); padding: 7px 10px; text-align: left; vertical-align: top; }
th { background: var(--teal-soft); }
.summary { background: var(--card); border: 1px solid var(--line); border-radius: 14px; padding: 16px 18px; }
.callout { background: var(--gold-soft); border-left: 4px solid var(--gold); border-radius: 8px; padding: 10px 14px; margin: 12px 0; }
.stats { display: flex; flex-wrap: wrap; gap: 10px; margin: 14px 0 0; padding: 0; list-style: none; }
.stats li { background: var(--card); border: 1px solid var(--line); border-radius: 999px; padding: 3px 12px; font-size: 13px; margin: 0; }
.sources { list-style: none; padding: 0; counter-reset: none; }
.sources li { display: grid; grid-template-columns: 34px 1fr; gap: 6px; padding: 8px 0; border-bottom: 1px solid var(--line); }
.sources .n { color: var(--muted); font-weight: 700; }
.sources .domain { color: var(--muted); font-size: 12.5px; }
.chips { display: flex; flex-wrap: wrap; gap: 8px; list-style: none; padding: 0; }
.chips li { background: var(--teal-soft); color: var(--fg); border-radius: 999px; padding: 4px 12px; font-size: 13.5px; margin: 0; }
em { color: var(--muted); }
footer { margin-top: 40px; color: var(--muted); font-size: 12.5px; border-top: 1px solid var(--line); padding-top: 12px; }
@media (max-width: 600px) { main { padding: 20px 16px 48px; } h1 { font-size: 23px; } }
`;

export const escapeHtml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/**
 * A complete, self-contained page. `body` is HTML from Athena's templates or a
 * model; pages are always shown isolated (sandboxed, no network), so a page can
 * hold scripts without reaching anything else. `script` is inline JavaScript.
 */
export function pageHtml(p: { title: string; kicker?: string; meta?: string; body: string; style?: string; script?: string }): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="generator" content="Athena">
<title>${escapeHtml(p.title)}</title>
<style>${STYLE}${p.style ?? ""}</style>
${p.script ? `<script>${p.script.replace(/<\/script/gi, "<\\/script")}</script>` : ""}
</head>
<body>
<main>
<header>
${p.kicker ? `<p class="kicker">${escapeHtml(p.kicker)}</p>` : ""}
<h1>${escapeHtml(p.title)}</h1>
${p.meta ? `<div class="meta">${escapeHtml(p.meta)}</div>` : ""}
</header>
${p.body}
<footer>Made by Athena.</footer>
</main>
</body>
</html>
`;
}
