// GFM tables for the terminal: columns sized by display width (wide East Asian characters and emoji
// take two columns), shrunk and wrapped to fit, so no row is wider than the screen.
//
//   Name  │ Size │ Path
//   ──────┼──────┼─────────
//   a.ts  │   12 │ src/a.ts

import { clean, graphemes, graphemeWidth, seg, textWidth, truncate, type Line } from "./lines";
import { GLYPHS, type Glyphs } from "../theme/glyphs";

export type Align = "left" | "right" | "center";

/** Between two cells: ` │ `. */
const GAP = 3;

/**
 * Splits `s` into rows of at most `w` columns, breaking after spaces where it can and inside a
 * word where it must, never inside a grapheme (an emoji ZWJ sequence stays whole). A grapheme
 * wider than `w` (only when `w` is 1) becomes `?`.
 */
export function wrapText(s: string, w: number): string[] {
  const width = Math.max(1, w);
  const out: string[] = [];
  let row = "";
  let used = 0;
  let lastSpace = -1;
  const chars = graphemes(s);
  for (let i = 0; i < chars.length; i++) {
    let ch = chars[i];
    let cw = graphemeWidth(ch);
    if (cw > width) {
      ch = "?";
      cw = 1;
    }
    if (used + cw > width) {
      if (ch === " ") {
        out.push(row);
        row = "";
        used = 0;
        lastSpace = -1;
        continue;
      }
      if (lastSpace > 0) {
        out.push(row.slice(0, lastSpace).trimEnd());
        row = row.slice(lastSpace + 1);
        used = textWidth(row);
      } else {
        out.push(row);
        row = "";
        used = 0;
      }
      lastSpace = -1;
    }
    if (ch === " " && row.length > 0) lastSpace = row.length;
    if (ch === " " && row.length === 0 && out.length > 0) continue;
    row += ch;
    used += cw;
  }
  if (row !== "" || out.length === 0) out.push(row);
  return out;
}

function pad(text: string, w: number, align: Align): string {
  const room = Math.max(0, w - textWidth(text));
  if (align === "right") return " ".repeat(room) + text;
  if (align === "center") return " ".repeat(Math.floor(room / 2)) + text + " ".repeat(room - Math.floor(room / 2));
  return text + " ".repeat(room);
}

/**
 * Column widths for `natural` widths in `width` columns: as they are when they fit; else the widest
 * columns give up a column at a time until the row fits, but none narrower than `min` (its widest
 * character).
 */
function fitColumns(natural: number[], min: number[], width: number): number[] {
  const w = [...natural];
  const avail = width - GAP * (w.length - 1);
  let total = w.reduce((a, b) => a + b, 0);
  while (total > avail) {
    let widest = -1;
    for (let i = 0; i < w.length; i++) if (w[i] > min[i] && (widest < 0 || w[i] > w[widest])) widest = i;
    if (widest < 0) break;
    w[widest]--;
    total--;
  }
  return w;
}

/**
 * A table as lines no wider than `width`: the first row is the header (bold), then a rule, then the
 * rest. Cells are cleaned of control characters and wrapped within their column when the table
 * would be too wide.
 */
export function renderTable(rows: string[][], align: Align[], width: number, g: Glyphs = GLYPHS.fancy): Line[] {
  const cols = Math.max(0, ...rows.map((r) => r.length));
  if (cols === 0) return [];
  const cells = rows.map((r) => Array.from({ length: cols }, (_, i) => clean(r[i] ?? "").trim()));
  const natural = Array.from({ length: cols }, (_, i) => Math.max(1, ...cells.map((r) => textWidth(r[i]))));
  const min = Array.from({ length: cols }, (_, i) => Math.max(1, ...cells.map((r) => Math.max(0, ...graphemes(r[i]).map(graphemeWidth)))));
  const w = fitColumns(natural, min, width);
  const bar = { text: ` ${g.vbar} `, style: { role: "border", dim: true } as const };
  const out: Line[] = [];
  cells.forEach((r, ri) => {
    const wrapped = r.map((c, i) => wrapText(c, w[i]));
    const height = Math.max(...wrapped.map((c) => c.length));
    for (let k = 0; k < height; k++) {
      const line: Line = [];
      for (let i = 0; i < cols; i++) {
        if (i > 0) line.push(seg(bar.text, bar.style));
        const text = pad(wrapped[i][k] ?? "", w[i], align[i] ?? "left");
        line.push(ri === 0 ? seg(text, { bold: true }) : seg(text));
      }
      out.push(line);
    }
    if (ri === 0) out.push([seg(w.map((n) => g.rule.repeat(n)).join(`${g.rule}${g.cross}${g.rule}`), { role: "border", dim: true })]);
  });
  // Too many columns for the width even at their narrowest: cut, rather than overflow.
  return out.map((l) => (textWidth(l.map((s) => s.text).join("")) <= width ? l : cutLine(l, width, g)));
}

function cutLine(line: Line, width: number, g: Glyphs): Line {
  const out: Line = [];
  let used = 0;
  for (const s of line) {
    const sw = textWidth(s.text);
    if (used + sw <= width) {
      out.push(s);
      used += sw;
      continue;
    }
    out.push({ ...s, text: truncate(s.text, Math.max(0, width - used), g.ellipsis.length > width - used ? "" : g.ellipsis) });
    break;
  }
  return out;
}

/** The cells of a `| a | b |` row (outer pipes optional, `\|` an escaped pipe). */
export function splitRow(line: string): string[] {
  let s = line.trim();
  if (s.startsWith("|")) s = s.slice(1);
  if (s.endsWith("|") && !s.endsWith("\\|")) s = s.slice(0, -1);
  const cells: string[] = [];
  let cur = "";
  for (let i = 0; i < s.length; i++) {
    if (s[i] === "\\" && s[i + 1] === "|") {
      cur += "|";
      i++;
    } else if (s[i] === "|") {
      cells.push(cur.trim());
      cur = "";
    } else cur += s[i];
  }
  cells.push(cur.trim());
  return cells;
}

/** A GFM alignment row (`|:---|---:|:-:|`): each column's alignment, or undefined if it isn't one. */
export function alignRow(line: string): Align[] | undefined {
  if (!line.includes("-") || !/^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/.test(line)) return undefined;
  if (!line.includes("|")) return undefined;
  return splitRow(line).map((c) => (c.startsWith(":") && c.endsWith(":") ? "center" : c.endsWith(":") ? "right" : "left"));
}
