---
name: pdf
description: PDFs with custom layout (forms, letterheads, images, precise positioning, multi-column), or filling and reading existing PDFs. For plain documents, make_file is simpler.
---
# PDFs by script

Use `make_file` for ordinary documents (headings, paragraphs, lists, tables). Write a script for exact positioning, images, letterheads, custom fonts, or drawing.

## How

1. Write the script beside the output, named after it: `invoice.pdf.cjs` makes `invoice.pdf`. Keep it as the source.
2. Use CommonJS and `pdfkit`, which Athena provides (no install needed).
3. Run `node invoice.pdf.cjs` and check the file exists.

```js
const fs = require("fs");
const PDFDocument = require("pdfkit");
const doc = new PDFDocument({ size: "A4", margin: 56 }); // points: A4 is 595 x 842
doc.pipe(fs.createWriteStream("invoice.pdf"));

doc.font("Helvetica-Bold").fontSize(22).text("Invoice #1042");
doc.moveDown().font("Helvetica").fontSize(11).text("Billed to: Ada Lovelace", { width: 300 });
// doc.image("logo.png", 450, 40, { width: 90 });
doc.table({ data: [["Item", "Qty", "Price"], ["Design", "1", "$900"], ["Hosting", "12", "$120"]] });
doc.moveTo(56, doc.y + 10).lineTo(539, doc.y + 10).stroke();
doc.end();
```

Notes:
- The built-in fonts (Helvetica, Times-Roman, Courier) only cover Western characters. For other scripts, register a TrueType font: `doc.registerFont("body", "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf")`.
- To read text from a PDF, use `pdftotext file.pdf -` if it is installed.
