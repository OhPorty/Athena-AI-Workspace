#!/usr/bin/env node
// Turns a prompt written as Markdown (prompts/<name>.md, with a title/target/summary header) into a page to read and
// copy it from: prompts/<name>.html beside it, from this skill's assets/page.html. The .md is removed once the page
// is written, so only the page is left. Node alone, nothing to install.
//
//   node make-html.mjs prompts/sales-report.md

import { readFileSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const file = process.argv[2];
if (!file) {
  console.error("Usage: node make-html.mjs <prompt.md>");
  process.exit(1);
}
let source;
try {
  source = readFileSync(file, "utf8").replace(/^﻿/, "").replace(/\r\n/g, "\n");
} catch (e) {
  console.error(`Can't read ${file}: ${e.message}`);
  process.exit(1);
}

// The header: simple "key: value" lines between --- lines. Everything after it is the prompt, unchanged.
const meta = {};
let prompt = source;
const m = source.match(/^---\n([\s\S]*?)\n---[ \t]*\n?([\s\S]*)$/);
if (m) {
  for (const line of m[1].split("\n")) {
    const kv = line.match(/^(\w+):\s*(.*)$/);
    if (kv) meta[kv[1].toLowerCase()] = kv[2].trim().replace(/^["']|["']$/g, "");
  }
  prompt = m[2];
}
prompt = prompt.trim();
if (!prompt) {
  console.error(`${file} has no prompt after its header.`);
  process.exit(1);
}

const name = path.basename(file).replace(/\.(prompt\.)?md$/i, "");
const escape = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const title = meta.title || name.replace(/[-_]+/g, " ");
const date = new Date().toLocaleDateString("en", { year: "numeric", month: "long", day: "numeric" });

const template = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "assets", "page.html"), "utf8");
const [before, after] = template.split("{{PROMPT}}");
const fill = (s) =>
  s
    .replaceAll("{{TITLE}}", escape(title))
    .replaceAll("{{TARGET}}", escape(meta.target || "any model"))
    .replaceAll("{{SUMMARY}}", escape(meta.summary || ""))
    .replaceAll("{{DATE}}", escape(date));
// Inside <script type="text/plain"> only "</script" would end the block early; the page turns it back.
const html = fill(before) + prompt.replace(/<\/script/gi, "<\\/script") + fill(after);

const out = path.join(path.dirname(file), `${name}.html`);
writeFileSync(out, html);
if (path.resolve(out) !== path.resolve(file)) unlinkSync(file);
console.log(`Wrote ${out} (${prompt.split(/\s+/).length} words). Open it with show_file.`);
