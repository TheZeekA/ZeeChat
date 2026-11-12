// JSON sheets -> .xlsx bytes via exceljs (loaded lazily).

export type SheetSpec = { name: string; rows: (string | number | boolean | null)[][] };

const MAX_COL_WIDTH = 60;
const MAX_SHEET_NAME = 31;

/** Excel forbids \ / ? * : [ ] in sheet names, caps them at 31 chars, and needs them unique (case-insensitive). */
function sheetName(raw: string, taken: Set<string>): string {
  let base = (raw || "").replace(/[\\/?*:[\]]/g, "_").replace(/^'+|'+$/g, "").trim() || "Sheet";
  base = base.slice(0, MAX_SHEET_NAME);
  let name = base;
  for (let n = 2; taken.has(name.toLowerCase()); n++) {
    const suffix = ` (${n})`;
    name = base.slice(0, MAX_SHEET_NAME - suffix.length) + suffix;
  }
  taken.add(name.toLowerCase());
  return name;
}

export async function renderXlsx(sheets: SheetSpec[]): Promise<Uint8Array> {
  if (!sheets.length) throw new Error("xlsx needs at least one sheet");
  const ExcelJS = (await import("exceljs")).default;
  const wb = new ExcelJS.Workbook();
  const taken = new Set<string>();

  for (const spec of sheets) {
    const ws = wb.addWorksheet(sheetName(spec.name, taken));
    const widths: number[] = [];
    spec.rows.forEach((row, r) => {
      ws.addRow(row.map((v) => (v === undefined ? null : v)));
      row.forEach((v, c) => {
        const len = v === null || v === undefined ? 0 : String(v).length;
        widths[c] = Math.max(widths[c] ?? 0, len);
      });
      if (r === 0) ws.getRow(1).font = { bold: true };
    });
    widths.forEach((w, c) => {
      ws.getColumn(c + 1).width = Math.min(MAX_COL_WIDTH, w + 2);
    });
    if (spec.rows.length) ws.views = [{ state: "frozen", ySplit: 1 }];
  }

  const buf = await wb.xlsx.writeBuffer();
  return new Uint8Array(buf as ArrayBuffer);
}
