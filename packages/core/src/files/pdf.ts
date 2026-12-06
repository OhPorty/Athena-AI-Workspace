// PDF documents from blocks, laid out by pdfkit. A system Unicode font is used
// when there is one, since the built-in PDF fonts only cover Western text.

import { existsSync } from "node:fs";
import PDFDocument from "pdfkit";
import { runs, type Block } from "./content.ts";

const ACCENT = "#138A80";
const FONT_DIRS = ["/usr/share/fonts/truetype/dejavu", "/usr/share/fonts/dejavu", "/usr/share/fonts/TTF", "/Library/Fonts", "C:\\Windows\\Fonts"];
const FAMILIES: [string, string, string, string][] = [
  ["DejaVuSans.ttf", "DejaVuSans-Bold.ttf", "DejaVuSans-Oblique.ttf", "DejaVuSans-BoldOblique.ttf"],
  ["Arial.ttf", "Arial Bold.ttf", "Arial Italic.ttf", "Arial Bold Italic.ttf"],
  ["arial.ttf", "arialbd.ttf", "ariali.ttf", "arialbi.ttf"],
];

function fonts(): { regular: string; bold: string; italic: string; boldItalic: string } {
  for (const dir of FONT_DIRS) {
    for (const f of FAMILIES) {
      const paths = f.map((n) => `${dir}/${n}`);
      if (paths.every(existsSync)) return { regular: paths[0]!, bold: paths[1]!, italic: paths[2]!, boldItalic: paths[3]! };
    }
  }
  return { regular: "Helvetica", bold: "Helvetica-Bold", italic: "Helvetica-Oblique", boldItalic: "Helvetica-BoldOblique" };
}

export async function buildPdf(blocks: Block[], title?: string): Promise<Buffer> {
  const doc = new PDFDocument({ size: "A4", margin: 56, info: { Title: title ?? "", Creator: "Athena" }, bufferPages: true });
  const chunks: Buffer[] = [];
  doc.on("data", (c: Buffer) => chunks.push(c));
  const done = new Promise<Buffer>((resolve) => doc.on("end", () => resolve(Buffer.concat(chunks))));
  const f = fonts();
  doc.registerFont("r", f.regular).registerFont("b", f.bold).registerFont("i", f.italic).registerFont("bi", f.boldItalic);
  const width = doc.page.width - 112;

  /** One paragraph of runs, keeping bold and italic. */
  const write = (text: string, opts: { size?: number; indent?: number; color?: string; italic?: boolean; gap?: number } = {}) => {
    const rs = runs(text);
    doc.fontSize(opts.size ?? 11).fillColor(opts.color ?? "#222222");
    rs.forEach((r, i) => {
      doc.font(r.bold && (r.italic || opts.italic) ? "bi" : r.bold ? "b" : r.italic || opts.italic ? "i" : "r");
      doc.text(r.text, { continued: i < rs.length - 1, indent: i === 0 ? 0 : undefined, width: width - (opts.indent ?? 0), lineGap: 2 });
    });
    doc.moveDown(opts.gap ?? 0.5);
  };

  if (title) {
    doc.font("b").fontSize(24).fillColor("#1E2A30").text(title, { width });
    doc.moveTo(56, doc.y + 4).lineTo(156, doc.y + 4).lineWidth(3).strokeColor(ACCENT).stroke();
    doc.moveDown(1.2);
  }
  for (const b of blocks) {
    doc.x = 56;
    switch (b.type) {
      case "heading":
        doc.moveDown(0.4);
        doc.font("b").fontSize({ 1: 18, 2: 15, 3: 12.5 }[b.level]).fillColor(b.level === 1 ? "#1E2A30" : ACCENT).text(b.text, { width });
        doc.moveDown(0.4);
        break;
      case "paragraph":
        write(b.text);
        break;
      case "quote": {
        const top = doc.y;
        doc.x = 72;
        write(b.text, { indent: 16, color: "#555555", italic: true, gap: 0 });
        doc.moveTo(60, top).lineTo(60, doc.y).lineWidth(3).strokeColor(ACCENT).stroke();
        doc.moveDown(0.6);
        break;
      }
      case "bullets":
      case "numbered":
        b.items.forEach((item, i) => {
          const y = doc.y;
          doc.font("r").fontSize(11).fillColor(ACCENT).text(b.type === "bullets" ? "•" : `${i + 1}.`, 60, y, { width: 18 });
          doc.x = 80;
          doc.y = y;
          write(item, { indent: 24, gap: 0.2 });
        });
        doc.moveDown(0.3);
        break;
      case "table": {
        const cols = Math.max(b.header?.length ?? 0, ...b.rows.map((r) => r.length), 1);
        const pad = (r: string[]) => Array.from({ length: cols }, (_, i) => r[i] ?? "");
        doc.font("r").fontSize(10).fillColor("#222222");
        doc.table({
          width,
          data: [...(b.header ? [pad(b.header).map((text) => ({ text, font: { src: "b" }, textColor: "#FFFFFF", backgroundColor: ACCENT }))] : []), ...b.rows.map(pad)],
          defaultStyle: { border: 0.5, borderColor: "#BFC9CC", padding: 5 },
        } as never);
        doc.moveDown(0.8);
        break;
      }
      case "page_break":
        doc.addPage();
        break;
    }
  }
  // Page numbers.
  const range = doc.bufferedPageRange();
  if (range.count > 1) {
    for (let i = 0; i < range.count; i++) {
      doc.switchToPage(range.start + i);
      const bottom = doc.page.margins.bottom;
      doc.page.margins.bottom = 0;
      doc.font("r").fontSize(9).fillColor("#888888").text(`${i + 1} / ${range.count}`, 56, doc.page.height - 36, { width, align: "center" });
      doc.page.margins.bottom = bottom;
    }
  }
  doc.end();
  return done;
}
