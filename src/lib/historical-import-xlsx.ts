/**
 * v2.0.17 — Bulk historical-season importer: workbook file → cell grids.
 *
 * The only file that touches the spreadsheet library (SheetJS). Runs in the
 * browser from the file-picker handler; nothing is uploaded or written.
 */

import type { Cell, Grid } from "./historical-import-parse";

export interface WorkbookSheet { name: string; grid: Grid }
export interface LoadedWorkbook { fileName: string; sheets: WorkbookSheet[] }

export async function readWorkbookGrids(data: ArrayBuffer, fileName: string): Promise<LoadedWorkbook> {
  const XLSX = await import("xlsx");
  const isCsv = /\.(csv|txt|tsv)$/i.test(fileName);
  // CSV cells stay text so "3-4" is never turned into a date; numeric text
  // is accepted by the parser. Excel date cells arrive as Date objects.
  const book = isCsv
    ? XLSX.read(new TextDecoder("utf-8").decode(data), { type: "string", raw: true })
    : XLSX.read(data, { type: "array", cellDates: true });
  const sheets: WorkbookSheet[] = [];
  for (const name of book.SheetNames) {
    const sheet = book.Sheets[name];
    if (!sheet) continue;
    const grid = XLSX.utils.sheet_to_json<Cell[]>(sheet, { header: 1, raw: true, defval: null, blankrows: true });
    sheets.push({ name, grid });
  }
  if (sheets.length === 0) throw new Error(`${fileName}: no worksheets found.`);
  return { fileName, sheets };
}
