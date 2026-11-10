// PowerPoint decks from slides: 16:9, a title slide first when the first slide has a subtitle or nothing else.

import pptxgen from "pptxgenjs";

// The package's types describe a namespace; at runtime the default export is the class.
const PptxGenJS = pptxgen as unknown as typeof pptxgen.default;
import { runs, type Slide } from "./content.ts";

const ACCENT = "138A80";
const DARK = "1E2A30";
const textRuns = (t: string, opts: Record<string, unknown> = {}) => runs(t).map((r) => ({ text: r.text, options: { bold: r.bold, italic: r.italic, ...opts } }));

export async function buildPptx(slides: Slide[], title?: string): Promise<Buffer> {
  const pptx = new PptxGenJS();
  pptx.layout = "LAYOUT_WIDE"; // 13.33 x 7.5 in
  pptx.title = title ?? slides[0]?.title ?? "Presentation";
  pptx.author = "Athena";
  slides.forEach((s, i) => {
    const slide = pptx.addSlide();
    const isTitle = i === 0 && (s.subtitle !== undefined || (!s.bullets && !s.text && !s.table));
    if (isTitle) {
      slide.background = { color: DARK };
      slide.addShape("rect", { x: 0.8, y: 3.55, w: 1.6, h: 0.08, fill: { color: ACCENT }, line: { color: ACCENT } });
      slide.addText(textRuns(s.title ?? pptx.title), { x: 0.8, y: 1.6, w: 11.7, h: 1.8, fontSize: 40, bold: true, color: "FFFFFF", valign: "bottom", fontFace: "Calibri" });
      if (s.subtitle) slide.addText(textRuns(s.subtitle), { x: 0.8, y: 3.8, w: 11.7, h: 1.2, fontSize: 20, color: "C9D6DA", valign: "top", fontFace: "Calibri" });
    } else {
      slide.addShape("rect", { x: 0, y: 0, w: 0.18, h: 7.5, fill: { color: ACCENT }, line: { color: ACCENT } });
      if (s.title) slide.addText(textRuns(s.title), { x: 0.6, y: 0.35, w: 12.1, h: 1.0, fontSize: 30, bold: true, color: DARK, fontFace: "Calibri", valign: "middle" });
      let y = s.title ? 1.5 : 0.6;
      const h = 7.0 - y;
      if (s.text) {
        const share = s.bullets || s.table ? 1.1 : h;
        slide.addText(textRuns(s.text), { x: 0.6, y, w: 12.1, h: share, fontSize: 18, color: "333333", fontFace: "Calibri", valign: "top" });
        y += share + 0.1;
      }
      if (s.bullets?.length) {
        const share = s.table ? (7.0 - y) / 2 : 7.0 - y;
        slide.addText(
          s.bullets.flatMap((b, j) => textRuns(b, { bullet: { indent: 18 }, breakLine: j < s.bullets!.length - 1 })),
          { x: 0.6, y, w: 12.1, h: share, fontSize: s.bullets.length > 7 ? 16 : 20, color: "333333", fontFace: "Calibri", valign: "top", paraSpaceAfter: 6 },
        );
        y += share + 0.1;
      }
      if (s.table) {
        const rows = [
          ...(s.table.header ? [s.table.header.map((c) => ({ text: c, options: { bold: true, color: "FFFFFF", fill: { color: ACCENT } } }))] : []),
          ...s.table.rows.map((r) => r.map((c) => ({ text: c }))),
        ];
        slide.addTable(rows, { x: 0.6, y, w: 12.1, fontSize: 14, fontFace: "Calibri", border: { type: "solid", pt: 0.5, color: "BFC9CC" }, autoPage: false });
      }
    }
    if (s.notes) slide.addNotes(s.notes);
  });
  return (await pptx.write({ outputType: "nodebuffer" })) as Buffer;
}
