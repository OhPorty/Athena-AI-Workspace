// Word documents from blocks.

import { AlignmentType, BorderStyle, Document, HeadingLevel, LevelFormat, Packer, PageBreak, Paragraph, ShadingType, Table, TableCell, TableRow, TextRun, WidthType } from "docx";
import { runs, type Block } from "./content.ts";

const ACCENT = "138A80";
const text = (t: string, extra: { bold?: boolean; color?: string } = {}) => runs(t).map((r) => new TextRun({ text: r.text, bold: r.bold || extra.bold, italics: r.italic, color: extra.color }));
const HEADINGS = { 1: HeadingLevel.HEADING_1, 2: HeadingLevel.HEADING_2, 3: HeadingLevel.HEADING_3 } as const;

export async function buildDocx(blocks: Block[], title?: string): Promise<Buffer> {
  const children: (Paragraph | Table)[] = [];
  if (title) children.push(new Paragraph({ heading: HeadingLevel.TITLE, children: text(title) }));
  let list = 0;
  for (const b of blocks) {
    switch (b.type) {
      case "heading":
        children.push(new Paragraph({ heading: HEADINGS[b.level], children: text(b.text) }));
        break;
      case "paragraph":
        children.push(new Paragraph({ children: text(b.text), spacing: { after: 120 } }));
        break;
      case "bullets":
        for (const item of b.items) children.push(new Paragraph({ children: text(item), bullet: { level: 0 } }));
        break;
      case "numbered": {
        // Each numbered list starts again at 1.
        const reference = `n${list++}`;
        for (const item of b.items) children.push(new Paragraph({ children: text(item), numbering: { reference, level: 0 } }));
        break;
      }
      case "quote":
        children.push(
          new Paragraph({
            children: runs(b.text).map((r) => new TextRun({ text: r.text, bold: r.bold, italics: true, color: "555555" })),
            indent: { left: 540 },
            border: { left: { style: BorderStyle.SINGLE, size: 18, color: ACCENT, space: 12 } },
          }),
        );
        break;
      case "table": {
        const cols = Math.max(b.header?.length ?? 0, ...b.rows.map((r) => r.length), 1);
        const row = (cells: string[], header: boolean) =>
          new TableRow({
            tableHeader: header,
            children: Array.from({ length: cols }, (_, i) =>
              new TableCell({
                children: [new Paragraph({ children: text(cells[i] ?? "", header ? { bold: true, color: "FFFFFF" } : {}) })],
                shading: header ? { type: ShadingType.CLEAR, fill: ACCENT, color: "auto" } : undefined,
                margins: { top: 60, bottom: 60, left: 100, right: 100 },
              }),
            ),
          });
        children.push(
          new Table({ width: { size: 100, type: WidthType.PERCENTAGE }, rows: [...(b.header ? [row(b.header, true)] : []), ...b.rows.map((r) => row(r, false))] }),
          new Paragraph({ children: [] }),
        );
        break;
      }
      case "page_break":
        children.push(new Paragraph({ children: [new PageBreak()] }));
        break;
    }
  }
  const doc = new Document({
    creator: "Athena",
    title,
    styles: { default: { document: { run: { font: "Calibri", size: 22 } } } },
    numbering: {
      config: Array.from({ length: Math.max(list, 1) }, (_, i) => ({
        reference: `n${i}`,
        levels: [{ level: 0, format: LevelFormat.DECIMAL, text: "%1.", alignment: AlignmentType.START, style: { paragraph: { indent: { left: 720, hanging: 360 } } } }],
      })),
    },
    sections: [{ children }],
  });
  return Packer.toBuffer(doc);
}
