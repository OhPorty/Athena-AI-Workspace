// Excel workbooks from sheets. Text starting with "=" is a formula.

import ExcelJS from "exceljs";
import type { Cell, Sheet } from "./content.ts";

/** "1,200.50" and "$3" stay text in the model's output; make plain numbers numbers. */
function value(v: Cell): ExcelJS.CellValue {
  if (typeof v !== "string") return v;
  if (v.startsWith("=") && v.length > 1) return { formula: v.slice(1) };
  if (/^-?\d+(\.\d+)?$/.test(v.trim()) && v.trim().length < 16) return Number(v);
  return v;
}

export async function buildXlsx(sheets: Sheet[]): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  wb.creator = "Athena";
  for (const s of sheets) {
    const ws = wb.addWorksheet(s.name);
    if (s.header) {
      const h = ws.addRow(s.header);
      h.font = { bold: true, color: { argb: "FFFFFFFF" } };
      h.eachCell((c) => (c.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF138A80" } }));
      ws.views = [{ state: "frozen", ySplit: 1 }];
    }
    for (const r of s.rows) ws.addRow(r.map(value));
    // Columns as wide as their longest value, within reason.
    const cols = Math.max(s.header?.length ?? 0, ...s.rows.map((r) => r.length), 0);
    for (let i = 1; i <= cols; i++) {
      const lens = [s.header?.[i - 1], ...s.rows.map((r) => r[i - 1])].map((v) => (v === null || v === undefined ? 0 : String(v).length));
      ws.getColumn(i).width = Math.min(60, Math.max(8, ...lens) + 2);
    }
    if (s.header && s.rows.length) ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: Math.max(1, s.header.length) } };
  }
  return Buffer.from(await wb.xlsx.writeBuffer());
}
