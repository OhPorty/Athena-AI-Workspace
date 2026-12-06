// make_file: Word, Excel, PowerPoint and PDF files from content. The model
// says what goes in; Athena lays it out. The content is saved beside the file
// (report.docx -> report.docx.json) so a later turn can change it and rebuild.

import { promises as fs } from "node:fs";
import path from "node:path";
import { allowWrite } from "../tools/files.ts";
import { displayPath, isInside, resolvePath } from "../tools/paths.ts";
import { fail, ok, type Tool } from "../tools/types.ts";
import { toBlocks, toSheets, toSlides } from "./content.ts";

export const FILE_KINDS = { ".docx": "Word document", ".xlsx": "Excel workbook", ".pptx": "PowerPoint deck", ".pdf": "PDF" } as const;
type Ext = keyof typeof FILE_KINDS;

/**
 * Build a file's bytes from its content; also returns a one-line description.
 * Each format's library loads on first use, so sessions that never make a file don't pay for them.
 */
export async function buildFile(ext: Ext, content: unknown, title?: string): Promise<{ data: Buffer; about: string }> {
  switch (ext) {
    case ".docx":
    case ".pdf": {
      const blocks = toBlocks(content);
      if (!blocks.length) throw new Error("The document has no content.");
      const data = ext === ".docx" ? await (await import("./docx.ts")).buildDocx(blocks, title) : await (await import("./pdf.ts")).buildPdf(blocks, title);
      const headings = blocks.filter((b) => b.type === "heading").length;
      const tables = blocks.filter((b) => b.type === "table").length;
      return { data, about: `${blocks.length} blocks${headings ? `, ${headings} headings` : ""}${tables ? `, ${tables} tables` : ""}` };
    }
    case ".xlsx": {
      const sheets = toSheets(content);
      return { data: await (await import("./xlsx.ts")).buildXlsx(sheets), about: sheets.map((s) => `${s.name} (${s.rows.length} rows)`).join(", ") };
    }
    case ".pptx": {
      const slides = toSlides(content);
      return { data: await (await import("./pptx.ts")).buildPptx(slides, title), about: `${slides.length} slides` };
    }
  }
}

export const makeFileTool: Tool = {
  name: "make_file",
  readOnly: false,
  description: [
    "Make a Word (.docx), Excel (.xlsx), PowerPoint (.pptx) or PDF (.pdf) file. You give the content; Athena does the layout.",
    "content by type:",
    '- .docx / .pdf: Markdown text ("# Heading", paragraphs, "- bullets", "1. steps", "> quote", | tables |, "---" for a page break), or a list of blocks like {"type":"heading","text":"Intro","level":1}, {"type":"table","header":["A","B"],"rows":[["1","2"]]}.',
    '- .xlsx: a list of sheets: [{"name":"Budget","header":["Item","Cost"],"rows":[["Rent",1200],["Total","=SUM(B2:B2)"]]}]. Text starting with = is a formula.',
    '- .pptx: a list of slides: [{"title":"Q3 plan","subtitle":"Team review"}, {"title":"Goals","bullets":["Ship v2","Hire two"],"notes":"Speaker notes"}]. A slide can also have "text" or a "table".',
  ].join("\n"),
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "Where to save, e.g. report.docx, data/budget.xlsx, deck.pptx, summary.pdf" },
      title: { type: "string", description: "Document title (title slide for decks)" },
      content: { description: "What goes in the file; its shape depends on the file type (see above)" },
      source: { type: "string", description: "To change a file made earlier: the .json source its make_file result named, after editing it" },
      // Names models often use instead of content.
      blocks: { description: "Same as content" },
      sheets: { description: "Same as content" },
      slides: { description: "Same as content" },
    },
    required: ["path"],
  },
  async run(args, ctx) {
    let title = args.title === undefined ? undefined : String(args.title);
    let content = args.content ?? args.blocks ?? args.sheets ?? args.slides;
    let target = args.path ? String(args.path) : args.source ? String(args.source).replace(/\.json$/, "") : "";
    if (args.source) {
      const src = resolvePath(ctx.cwd, String(args.source));
      try {
        const saved = JSON.parse(await fs.readFile(src, "utf8")) as { title?: string; content?: unknown };
        content ??= saved.content;
        title ??= saved.title;
      } catch (e) {
        return fail(`Couldn't read the source ${displayPath(ctx.cwd, src)}: ${(e as Error).message}`);
      }
    }
    const ext = path.extname(target).toLowerCase() as Ext;
    if (!(ext in FILE_KINDS)) return fail("path must end in .docx, .xlsx, .pptx or .pdf. For text files (Markdown, CSV, HTML, code) use write.");
    if (content === undefined || content === null || content === "") return fail("Give the file's content (or a source to rebuild from).");
    // Structured content sent as a JSON string.
    if (typeof content === "string" && /^\s*[[{]/.test(content)) {
      try {
        content = JSON.parse(content);
      } catch {
        /* treated as text below */
      }
    }
    let abs = resolvePath(ctx.cwd, target);
    // Files made here are for the person, so they go in the workspace, where they can be downloaded, not the scratch folder.
    let moved = "";
    if (ctx.scratchDir && isInside(ctx.scratchDir, abs) && !isInside(ctx.cwd, abs)) {
      abs = path.join(ctx.cwd, path.basename(abs));
      moved = " (saved in the workspace rather than the scratch folder, so the person can get it)";
    }
    if (!(await allowWrite(ctx, "make_file", abs, "Make"))) return fail(`The person declined writing ${abs}.`);
    let built;
    try {
      built = await buildFile(ext, content, title);
    } catch (e) {
      return fail(`Couldn't make the ${FILE_KINDS[ext]}: ${(e as Error).message}`);
    }
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, built.data);
    const source = `${abs}.json`;
    await fs.writeFile(source, `${JSON.stringify({ title, content }, null, 2)}\n`);
    const kb = Math.max(1, Math.round(built.data.length / 1024));
    return ok(
      `Made ${displayPath(ctx.cwd, abs)}${moved} (${FILE_KINDS[ext]}, ${built.about}, ${kb} KB). It is ready; the person can download it. ` +
        `Its content was saved as ${displayPath(ctx.cwd, source)}; to change the file later, edit that and call make_file with source.`,
    );
  },
};
