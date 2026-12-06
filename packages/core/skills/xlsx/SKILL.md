---
name: xlsx
description: Excel workbooks with formatting, charts-ready layouts, number formats, merged cells or several linked sheets. For plain tables, make_file is simpler.
---
# Excel workbooks by script

Use `make_file` for plain sheets (a header and rows, formulas as "=SUM(...)"). Write a script for number formats, conditional colours, merged cells, column groups, data validation, or reading an existing workbook.

## How

1. Write the script beside the output, named after it: `budget.xlsx.cjs` makes `budget.xlsx`. Keep it as the source.
2. Use CommonJS and `exceljs`, which Athena provides (no install needed).
3. Run `node budget.xlsx.cjs`, then check the result (you can read it back with exceljs to confirm values).

```js
const ExcelJS = require("exceljs");
(async () => {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet("Budget", { views: [{ state: "frozen", ySplit: 1 }] });
  ws.columns = [
    { header: "Item", key: "item", width: 24 },
    { header: "Cost", key: "cost", width: 12, style: { numFmt: '"$"#,##0.00' } },
  ];
  ws.getRow(1).font = { bold: true };
  ws.addRows([{ item: "Rent", cost: 1200 }, { item: "Food", cost: 300 }]);
  ws.addRow({ item: "Total", cost: { formula: "SUM(B2:B3)" } }).font = { bold: true };
  await wb.xlsx.writeFile("budget.xlsx");
})();
```

Notes:
- Read a workbook: `await wb.xlsx.readFile("in.xlsx")`, then `wb.getWorksheet(name).eachRow(...)`.
- Keep numbers as numbers (not "1,200" strings) so formulas work.
- Formulas are not calculated by exceljs; Excel calculates them when the file opens.
