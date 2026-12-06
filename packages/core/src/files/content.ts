// What a generated file contains, independent of its format. The model gives
// content; Athena owns the layout. Input is read forgivingly, because small
// models rarely get nested structure exactly right: a plain string is
// Markdown, a bare list of strings is bullets, { heading: "x" } is a heading.

export type Block =
  | { type: "heading"; text: string; level: 1 | 2 | 3 }
  | { type: "paragraph"; text: string }
  | { type: "bullets"; items: string[] }
  | { type: "numbered"; items: string[] }
  | { type: "table"; header?: string[]; rows: string[][] }
  | { type: "quote"; text: string }
  | { type: "page_break" };

export type Cell = string | number | boolean | null;
export interface Sheet {
  name: string;
  header?: string[];
  rows: Cell[][];
}

export interface Slide {
  title?: string;
  subtitle?: string;
  bullets?: string[];
  text?: string;
  table?: { header?: string[]; rows: string[][] };
  notes?: string;
}

export interface Run {
  text: string;
  bold?: boolean;
  italic?: boolean;
}

const LIMITS = { blocks: 1000, sheets: 30, rows: 20000, cols: 100, slides: 100 };

const str = (v: unknown): string => (v === null || v === undefined ? "" : typeof v === "string" ? v : typeof v === "object" ? JSON.stringify(v) : String(v));

/** **bold**, *italic* and __bold__ inside a line, as runs. Other Markdown stays as written. */
export function runs(text: string): Run[] {
  const out: Run[] = [];
  const re = /(\*\*|__)(.+?)\1|(?<![\w*])\*(?!\s)(.+?)(?<!\s)\*(?!\w)|`([^`]+)`/g;
  let last = 0;
  for (const m of text.matchAll(re)) {
    if (m.index! > last) out.push({ text: text.slice(last, m.index) });
    if (m[2] !== undefined) out.push({ text: m[2], bold: true });
    else if (m[3] !== undefined) out.push({ text: m[3], italic: true });
    else out.push({ text: m[4]! });
    last = m.index! + m[0].length;
  }
  if (last < text.length) out.push({ text: text.slice(last) });
  return out.length ? out : [{ text: "" }];
}

export const plain = (text: string) => runs(text).map((r) => r.text).join("");

/** Markdown text as blocks: #-headings, - and 1. lists, > quotes, | tables, --- page breaks, paragraphs. */
export function fromMarkdown(md: string): Block[] {
  const blocks: Block[] = [];
  const lines = md.replace(/\r\n/g, "\n").split("\n");
  let para: string[] = [];
  const flush = () => {
    if (para.length) blocks.push({ type: "paragraph", text: para.join(" ").trim() });
    para = [];
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const t = line.trim();
    let m: RegExpMatchArray | null;
    if (!t) {
      flush();
    } else if ((m = t.match(/^(#{1,6})\s+(.*)$/))) {
      flush();
      blocks.push({ type: "heading", text: m[2]!.replace(/\s*#+$/, ""), level: Math.min(3, m[1]!.length) as 1 | 2 | 3 });
    } else if (/^(-{3,}|\*{3,}|_{3,})$/.test(t)) {
      flush();
      blocks.push({ type: "page_break" });
    } else if (/^[-*+]\s+/.test(t) || /^\d+[.)]\s+/.test(t)) {
      flush();
      const numbered = /^\d/.test(t);
      const items: string[] = [];
      while (i < lines.length && (numbered ? /^\s*\d+[.)]\s+/ : /^\s*[-*+]\s+/).test(lines[i]!)) {
        items.push(lines[i]!.trim().replace(/^([-*+]|\d+[.)])\s+/, ""));
        i++;
      }
      i--;
      blocks.push(numbered ? { type: "numbered", items } : { type: "bullets", items });
    } else if (t.startsWith(">")) {
      flush();
      const q: string[] = [];
      while (i < lines.length && lines[i]!.trim().startsWith(">")) q.push(lines[i++]!.trim().replace(/^>\s?/, ""));
      i--;
      blocks.push({ type: "quote", text: q.join(" ") });
    } else if (t.startsWith("|")) {
      flush();
      const rows: string[][] = [];
      while (i < lines.length && lines[i]!.trim().startsWith("|")) {
        const cells = lines[i]!.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim());
        if (!cells.every((c) => /^:?-{2,}:?$/.test(c))) rows.push(cells);
        i++;
      }
      i--;
      const sep = lines.slice(0, i + 1).some((l) => /^\s*\|?\s*:?-{2,}/.test(l));
      blocks.push(sep && rows.length > 1 ? { type: "table", header: rows[0], rows: rows.slice(1) } : { type: "table", rows });
    } else para.push(t);
  }
  flush();
  return blocks;
}

const LIST_TYPES = new Set(["bullets", "bullet", "list", "ul", "numbered", "ol", "steps"]);

function block(raw: unknown): Block[] {
  if (typeof raw === "string") return fromMarkdown(raw);
  if (Array.isArray(raw)) return [{ type: "bullets", items: raw.map(str) }];
  if (!raw || typeof raw !== "object") return [];
  const b = raw as Record<string, unknown>;
  const type = str(b.type ?? Object.keys(b).find((k) => ["heading", "paragraph", "bullets", "numbered", "table", "quote", "text"].includes(k))).toLowerCase();
  const text = str(b.text ?? b.content ?? b[type] ?? "");
  const items = (Array.isArray(b.items) ? b.items : Array.isArray(b[type]) ? (b[type] as unknown[]) : text ? text.split("\n") : []).map(str);
  if (type === "heading" || /^h[1-6]$/.test(type) || type === "title") {
    const level = Number(b.level ?? (type.startsWith("h") && type.length === 2 ? type[1] : 1)) || 1;
    return [{ type: "heading", text, level: Math.min(3, Math.max(1, level)) as 1 | 2 | 3 }];
  }
  if (LIST_TYPES.has(type)) return [{ type: ["numbered", "ol", "steps"].includes(type) ? "numbered" : "bullets", items }];
  if (type === "table") {
    const t = table(b);
    return t ? [{ type: "table", ...t }] : [];
  }
  if (type === "quote") return [{ type: "quote", text }];
  if (type === "page_break" || type === "pagebreak" || type === "break") return [{ type: "page_break" }];
  return text ? fromMarkdown(text) : [];
}

/** A table from { header, rows } or rows of objects (their keys become the header). */
function table(b: Record<string, unknown>): { header?: string[]; rows: string[][] } | undefined {
  const rows = (Array.isArray(b.rows) ? b.rows : Array.isArray(b.data) ? b.data : Array.isArray(b.table) ? b.table : []) as unknown[];
  if (!rows.length) return undefined;
  if (rows.every((r) => r && typeof r === "object" && !Array.isArray(r))) {
    const header = [...new Set(rows.flatMap((r) => Object.keys(r as object)))];
    return { header, rows: rows.map((r) => header.map((h) => str((r as Record<string, unknown>)[h]))) };
  }
  const header = Array.isArray(b.header ?? b.headers ?? b.columns) ? ((b.header ?? b.headers ?? b.columns) as unknown[]).map(str) : undefined;
  return { header, rows: rows.map((r) => (Array.isArray(r) ? r.map(str) : [str(r)])) };
}

export function toBlocks(raw: unknown): Block[] {
  const list = Array.isArray(raw) && raw.every((x) => typeof x === "string") && raw.some((x) => /\n|^#/.test(x)) ? [raw.join("\n\n")] : raw;
  const blocks = (Array.isArray(list) ? list : [list]).flatMap(block);
  if (blocks.length > LIMITS.blocks) throw new Error(`At most ${LIMITS.blocks} blocks per document.`);
  return blocks;
}

const cell = (v: unknown): Cell => (v === null || v === undefined ? null : typeof v === "number" || typeof v === "boolean" ? v : str(v));

export function toSheets(raw: unknown): Sheet[] {
  const list = Array.isArray(raw) && raw.length && Array.isArray(raw[0]) ? [{ name: "Sheet1", rows: raw }] : Array.isArray(raw) ? raw : raw && typeof raw === "object" ? [raw] : [];
  const sheets = list.map((s, i): Sheet => {
    const o = (s ?? {}) as Record<string, unknown>;
    const t = table(o) ?? { rows: [] };
    const rawRows = (Array.isArray(o.rows) ? o.rows : Array.isArray(o.data) ? o.data : []) as unknown[];
    // Keep numbers as numbers when rows are plain arrays.
    const rows = rawRows.every(Array.isArray) ? (rawRows as unknown[][]).map((r) => r.map(cell)) : t.rows;
    const name = str(o.name ?? o.title ?? `Sheet${i + 1}`).replace(/[[\]:*?/\\]/g, " ").slice(0, 31).trim() || `Sheet${i + 1}`;
    return { name, header: t.header, rows };
  });
  if (!sheets.length) throw new Error('sheets must be a list like [{ "name": "Budget", "header": ["Item", "Cost"], "rows": [["Rent", 1200]] }].');
  if (sheets.length > LIMITS.sheets) throw new Error(`At most ${LIMITS.sheets} sheets.`);
  for (const s of sheets) {
    if (s.rows.length > LIMITS.rows) throw new Error(`At most ${LIMITS.rows} rows per sheet.`);
    if (s.rows.some((r) => r.length > LIMITS.cols)) throw new Error(`At most ${LIMITS.cols} columns.`);
  }
  // Two sheets can't share a name.
  const seen = new Map<string, number>();
  for (const s of sheets) {
    const n = seen.get(s.name.toLowerCase()) ?? 0;
    seen.set(s.name.toLowerCase(), n + 1);
    if (n) s.name = `${s.name.slice(0, 28)} ${n + 1}`;
  }
  return sheets;
}

export function toSlides(raw: unknown): Slide[] {
  const list = typeof raw === "string" ? raw.split(/\n-{3,}\n/) : Array.isArray(raw) ? raw : [];
  const slides = list.map((s): Slide => {
    if (typeof s === "string") {
      const blocks = fromMarkdown(s);
      const heading = blocks.find((b) => b.type === "heading");
      const bullets = blocks.flatMap((b) => (b.type === "bullets" || b.type === "numbered" ? b.items : []));
      const text = blocks.filter((b) => b.type === "paragraph").map((b) => (b as { text: string }).text).join("\n");
      return { title: heading?.type === "heading" ? heading.text : undefined, bullets: bullets.length ? bullets : undefined, text: text || undefined };
    }
    const o = (s ?? {}) as Record<string, unknown>;
    const bullets = Array.isArray(o.bullets ?? o.points ?? o.items) ? ((o.bullets ?? o.points ?? o.items) as unknown[]).map(str) : undefined;
    const t = o.table && typeof o.table === "object" ? table(Array.isArray(o.table) ? { rows: o.table } : (o.table as Record<string, unknown>)) : undefined;
    return {
      title: o.title !== undefined ? str(o.title) : undefined,
      subtitle: o.subtitle !== undefined ? str(o.subtitle) : undefined,
      bullets,
      text: o.text !== undefined || o.body !== undefined ? str(o.text ?? o.body) : undefined,
      table: t,
      notes: o.notes !== undefined ? str(o.notes) : undefined,
    };
  });
  if (!slides.length) throw new Error('slides must be a list like [{ "title": "Plan", "bullets": ["First", "Second"] }].');
  if (slides.length > LIMITS.slides) throw new Error(`At most ${LIMITS.slides} slides.`);
  return slides;
}
