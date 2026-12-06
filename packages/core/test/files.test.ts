import { mkdtempSync, readFileSync } from "node:fs";
import { inflateRawSync } from "node:zlib";
import os from "node:os";
import path from "node:path";
import ExcelJS from "exceljs";
import { describe, expect, it } from "vitest";
import { fromMarkdown, runs, toBlocks, toSheets, toSlides } from "../src/files/content.ts";
import { makeFileTool } from "../src/files/tool.ts";
import type { ToolContext } from "../src/tools/types.ts";

/** Text of one file inside a zip (docx/pptx are zips), enough to check content. */
function unzip(buf: Buffer, name: string): string {
  for (let i = 0; i < buf.length - 30; i++) {
    if (buf.readUInt32LE(i) !== 0x04034b50) continue;
    const method = buf.readUInt16LE(i + 8);
    const size = buf.readUInt32LE(i + 18);
    const nameLen = buf.readUInt16LE(i + 26);
    const extra = buf.readUInt16LE(i + 28);
    const n = buf.subarray(i + 30, i + 30 + nameLen).toString();
    const start = i + 30 + nameLen + extra;
    if (n === name) {
      const data = buf.subarray(start, start + size);
      return (method === 8 ? inflateRawSync(data) : data).toString();
    }
  }
  throw new Error(`${name} not in zip`);
}

const ctx = (): ToolContext => ({ cwd: mkdtempSync(path.join(os.tmpdir(), "athena-files-")), readFiles: new Map(), allowedRoots: [], ask: async () => true });

describe("file content", () => {
  it("reads Markdown into blocks", () => {
    const b = fromMarkdown("# Title\n\nSome **bold** text\nwrapped.\n\n- one\n- two\n\n1. a\n2. b\n\n> quoted\n\n| A | B |\n|---|---|\n| 1 | 2 |\n\n---\nEnd");
    expect(b.map((x) => x.type)).toEqual(["heading", "paragraph", "bullets", "numbered", "quote", "table", "page_break", "paragraph"]);
    expect(b[1]).toEqual({ type: "paragraph", text: "Some **bold** text wrapped." });
    expect(b[5]).toEqual({ type: "table", header: ["A", "B"], rows: [["1", "2"]] });
    expect(runs("a **b** *c* `d`")).toEqual([{ text: "a " }, { text: "b", bold: true }, { text: " " }, { text: "c", italic: true }, { text: " " }, { text: "d" }]);
  });

  it("forgives the shapes small models send", () => {
    expect(toBlocks([{ heading: "Intro" }, "Plain text", ["x", "y"], { type: "h2", text: "Sub" }])).toEqual([
      { type: "heading", text: "Intro", level: 1 },
      { type: "paragraph", text: "Plain text" },
      { type: "bullets", items: ["x", "y"] },
      { type: "heading", text: "Sub", level: 2 },
    ]);
    expect(toBlocks([{ type: "table", rows: [{ name: "a", n: 1 }] }])).toEqual([{ type: "table", header: ["name", "n"], rows: [["a", "1"]] }]);
    expect(toSheets([["a", 1], ["b", 2]])).toEqual([{ name: "Sheet1", header: undefined, rows: [["a", 1], ["b", 2]] }]);
    expect(toSheets([{ name: "x" }, { name: "X" }]).map((s) => s.name)).toEqual(["x", "X 2"]);
    expect(toSlides("# One\n- a\n---\n# Two\nHello")).toEqual([{ title: "One", bullets: ["a"] }, { title: "Two", text: "Hello" }]);
  });
});

describe("make_file", () => {
  it("makes a Word document and saves its source", async () => {
    const c = ctx();
    const r = await makeFileTool.run({ path: "out/report.docx", title: "Report", content: "# Findings\n\nAll **good**.\n\n- one\n- two" }, c);
    expect(r.isError).toBeFalsy();
    expect(r.content).toMatch(/Made out\/report\.docx \(Word document, 3 blocks, 1 headings/);
    const xml = unzip(readFileSync(path.join(c.cwd, "out/report.docx")), "word/document.xml");
    expect(xml).toContain("Findings");
    expect(xml).toContain("<w:b/>");
    expect(JSON.parse(readFileSync(path.join(c.cwd, "out/report.docx.json"), "utf8"))).toMatchObject({ title: "Report" });
  });

  it("makes a workbook with numbers, formulas and a header", async () => {
    const c = ctx();
    await makeFileTool.run({ path: "b.xlsx", content: [{ name: "Budget", header: ["Item", "Cost"], rows: [["Rent", 1200], ["Food", "300"], ["Total", "=SUM(B2:B3)"]] }] }, c);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.readFile(path.join(c.cwd, "b.xlsx"));
    const ws = wb.getWorksheet("Budget")!;
    expect(ws.getCell("A1").value).toBe("Item");
    expect(ws.getCell("B3").value).toBe(300);
    expect(ws.getCell("B4").value).toMatchObject({ formula: "SUM(B2:B3)" });
  });

  it("makes a deck, and rebuilds from an edited source", async () => {
    const c = ctx();
    await makeFileTool.run({ path: "d.pptx", content: JSON.stringify([{ title: "Plan", subtitle: "Q3" }, { title: "Goals", bullets: ["Ship"], notes: "say hi" }]) }, c);
    const file = path.join(c.cwd, "d.pptx");
    expect(unzip(readFileSync(file), "ppt/slides/slide2.xml")).toContain("Ship");
    const src = JSON.parse(readFileSync(`${file}.json`, "utf8"));
    src.content[1].bullets = ["Ship v2"];
    const { writeFileSync } = await import("node:fs");
    writeFileSync(`${file}.json`, JSON.stringify(src));
    const r = await makeFileTool.run({ path: "d.pptx", source: "d.pptx.json" }, c);
    expect(r.content).toContain("2 slides");
    expect(unzip(readFileSync(file), "ppt/slides/slide2.xml")).toContain("Ship v2");
  });

  it("makes a PDF", async () => {
    const c = ctx();
    const r = await makeFileTool.run({ path: "s.pdf", title: "Summary", content: "# Héllo — ünïcode\n\nText.\n\n| A | B |\n|---|---|\n| 1 | 2 |\n\n---\n\nPage two." }, c);
    expect(r.isError).toBeFalsy();
    const pdf = readFileSync(path.join(c.cwd, "s.pdf"));
    expect(pdf.subarray(0, 5).toString()).toBe("%PDF-");
    expect(pdf.toString("latin1")).toMatch(/\/Count 2/);
  });

  it("refuses other types and empty content, and asks before writing outside the workspace", async () => {
    const c = ctx();
    expect((await makeFileTool.run({ path: "a.txt", content: "x" }, c)).content).toContain("use write");
    expect((await makeFileTool.run({ path: "a.docx" }, c)).isError).toBe(true);
    let asked = "";
    const outside = { ...c, ask: async (q: { summary: string }) => ((asked = q.summary), false) };
    const r = await makeFileTool.run({ path: path.join(os.tmpdir(), "elsewhere.pdf"), content: "x" }, outside);
    expect(asked).toContain("elsewhere.pdf");
    expect(r.isError).toBe(true);
  });
});

describe("files a turn made", () => {
  it("finds new documents and images, skipping code and dependency folders", async () => {
    const { findMadeFiles } = await import("../src/files/made.ts");
    const { mkdirSync, writeFileSync, utimesSync } = await import("node:fs");
    const cwd = mkdtempSync(path.join(os.tmpdir(), "athena-made-"));
    mkdirSync(path.join(cwd, "out"));
    mkdirSync(path.join(cwd, "node_modules/x"), { recursive: true });
    writeFileSync(path.join(cwd, "old.pdf"), "x");
    utimesSync(path.join(cwd, "old.pdf"), new Date(2000, 0, 1), new Date(2000, 0, 1));
    const since = Date.now() - 1000;
    for (const f of ["out/report.docx", "chart.png", "main.ts", "node_modules/x/a.pdf"]) writeFileSync(path.join(cwd, f), "data");
    const found = await findMadeFiles(cwd, since);
    expect(found.map((f) => f.path).sort()).toEqual(["chart.png", "out/report.docx"]);
    expect(found[0]!.bytes).toBe(4);
  });

  it("offers Athena's file skills to larger models only", async () => {
    const { loadSkills } = await import("../src/extensions/skills.ts");
    const cwd = mkdtempSync(path.join(os.tmpdir(), "athena-sk-"));
    expect((await loadSkills(cwd, cwd, { builtin: true })).map((s) => s.name)).toEqual(["docx", "pdf", "pptx", "prompt-builder", "xlsx"]);
    expect((await loadSkills(cwd, cwd, { builtin: true, smallModel: true })).map((s) => s.name)).toEqual(["prompt-builder"]);
    expect(await loadSkills(cwd, cwd)).toEqual([]);
  });
});

describe("deliverables", () => {
  it("make_file saves into the workspace, not the scratch folder; write refuses binary formats", async () => {
    const c = ctx();
    const scratch = mkdtempSync(path.join(os.tmpdir(), "athena-scr-"));
    const r = await makeFileTool.run({ path: path.join(scratch, "b.pdf"), content: "Hi" }, { ...c, scratchDir: scratch });
    expect(r.content).toContain("Made b.pdf (saved in the workspace");
    expect(readFileSync(path.join(c.cwd, "b.pdf")).subarray(0, 4).toString()).toBe("%PDF");
    const { writeTool } = await import("../src/tools/files.ts");
    const w = await writeTool.run({ path: "x.xlsx", content: "[]" }, c);
    expect(w.isError).toBe(true);
    expect(w.content).toContain("make_file");
  });
});
