---
name: docx
description: Word documents with custom layout (styles, headers and footers, images, columns, tracked look). For plain reports, make_file is simpler.
---
# Word documents by script

Use `make_file` for ordinary documents (headings, paragraphs, lists, tables). Write a script only when the document needs more: images, headers and footers, custom fonts or colours, columns, a table of contents, landscape pages.

## How

1. Write the script beside the output, named after it: `report.docx.cjs` makes `report.docx`. Keep it; it is the source for later changes.
2. Use CommonJS (`require`) and the `docx` library, which Athena provides (no install needed).
3. Run it with `node report.docx.cjs`, then check the file exists and is not empty.

```js
const fs = require("fs");
const { Document, Packer, Paragraph, TextRun, HeadingLevel, Header, Footer, PageNumber, ImageRun, Table, TableRow, TableCell, WidthType } = require("docx");

const doc = new Document({
  styles: { default: { document: { run: { font: "Calibri", size: 22 } } } }, // size is in half-points
  sections: [{
    headers: { default: new Header({ children: [new Paragraph("Acme Ltd")] }) },
    footers: { default: new Footer({ children: [new Paragraph({ children: [new TextRun({ children: ["Page ", PageNumber.CURRENT] })] })] }) },
    children: [
      new Paragraph({ heading: HeadingLevel.HEADING_1, children: [new TextRun("Quarterly report")] }),
      new Paragraph({ children: [new TextRun({ text: "Revenue grew ", }), new TextRun({ text: "12%", bold: true })] }),
      // Images: new Paragraph({ children: [new ImageRun({ type: "png", data: fs.readFileSync("chart.png"), transformation: { width: 480, height: 280 } })] }),
    ],
  }],
});
Packer.toBuffer(doc).then((buf) => fs.writeFileSync("report.docx", buf));
```

Notes:
- Bullets: `new Paragraph({ text: "Item", bullet: { level: 0 } })`. Numbered lists need a `numbering` config on the Document.
- Tables: give widths with `width: { size: 100, type: WidthType.PERCENTAGE }`.
- Page breaks: `new Paragraph({ children: [new PageBreak()] })`.
