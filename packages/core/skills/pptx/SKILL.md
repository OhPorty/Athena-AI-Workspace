---
name: pptx
description: PowerPoint decks with custom design, images, charts or two-column layouts. For simple title-and-bullets decks, make_file is simpler.
---
# PowerPoint decks by script

Use `make_file` for simple decks (title slide, slides with bullets, text, a table, speaker notes). Write a script for images, charts, custom colours and fonts, or layouts with several boxes.

## How

1. Write the script beside the output, named after it: `deck.pptx.cjs` makes `deck.pptx`. Keep it as the source.
2. Use CommonJS and `pptxgenjs`, which Athena provides (no install needed).
3. Run `node deck.pptx.cjs` and check the file exists.

```js
const PptxGenJS = require("pptxgenjs");
const pptx = new PptxGenJS();
pptx.layout = "LAYOUT_WIDE"; // 13.33 x 7.5 inches; positions are in inches

const s1 = pptx.addSlide();
s1.background = { color: "1E2A30" };
s1.addText("Q3 Review", { x: 0.8, y: 2.2, w: 11.7, h: 1.4, fontSize: 40, bold: true, color: "FFFFFF" });

const s2 = pptx.addSlide();
s2.addText("Revenue", { x: 0.6, y: 0.4, w: 12, h: 0.9, fontSize: 30, bold: true });
s2.addChart(pptx.ChartType.bar, [{ name: "2025", labels: ["Q1", "Q2", "Q3"], values: [12, 15, 19] }], { x: 0.6, y: 1.5, w: 7, h: 5 });
s2.addText([{ text: "Up 27%", options: { bullet: true } }, { text: "Best quarter yet", options: { bullet: true } }], { x: 8, y: 1.5, w: 4.7, h: 5, fontSize: 20, valign: "top" });
// Images: s2.addImage({ path: "photo.png", x: 1, y: 1, w: 4, h: 3 });
s2.addNotes("Mention the new region.");

pptx.writeFile({ fileName: "deck.pptx" });
```

Notes:
- Keep text within the 13.33 x 7.5 inch slide; around 6 bullets per slide at most.
- Colours are hex without "#".
