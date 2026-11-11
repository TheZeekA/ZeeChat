// A unified diff as coloured lines with old and new line numbers: added lines `diff_add` on
// `diff_add_bg`, removed `diff_remove` on `diff_remove_bg`, the words that changed between a removed
// line and the added line that replaced it drawn inverse, hunk headers `code_comment`. File headers
// (`Index:`, `===`, `---`, `+++`) are dropped; the prompt or tool line already names the file.
// With `width` given, long lines wrap under their own gutter and changed lines are filled to the
// width with their background; side by side when the width allows it and `tui.diff_style` asks.
// Background roles are left out in 16 colours (theme/context BACKGROUND_ROLES).

import { diffWordsWithSpace } from "diff";
import { StyledLines, clean, seg, textWidth, wrapLine, type Line, type Seg } from "./lines";
import { GLYPHS, useGlyphs, type Glyphs } from "./theme";

export type DiffStyle = "unified" | "split";

export interface DiffOptions {
  /** Columns available. Without it lines are neither wrapped nor filled. */
  width?: number;
  /** `tui.diff_style`; split applies from SPLIT_MIN_WIDTH columns. */
  style?: DiffStyle;
}

/** The narrowest screen a side-by-side diff is drawn on. */
export const SPLIT_MIN_WIDTH = 140;

interface Row {
  kind: "hunk" | "ctx" | "add" | "del";
  /** The content after the sign, cleaned. */
  text: string;
  old?: number;
  new?: number;
  /** Content segments with the changed words marked (paired -/+ lines). */
  words?: Seg[];
}

const STYLE = {
  add: { role: "diff_add", bg: "diff_add_bg" },
  del: { role: "diff_remove", bg: "diff_remove_bg" },
  ctx: {},
} as const;
const SIGN = { add: "+", del: "-", ctx: " " } as const;

function parse(diff: string): Row[] {
  const rows: Row[] = [];
  const src = diff.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n");
  let oldNo = 1;
  let newNo = 1;
  // Lines left in the current hunk (by its header); outside a hunk, file headers are skipped.
  let leftOld = 0;
  let leftNew = 0;
  for (const raw of src) {
    if (raw === "\\ No newline at end of file") continue;
    const inHunk = leftOld > 0 || leftNew > 0;
    if (!inHunk && /^(Index: |={10,}|--- |\+\+\+ )/.test(raw)) continue;
    const h = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(raw);
    if (h && !inHunk) {
      oldNo = Number(h[1]);
      newNo = Number(h[3]);
      leftOld = h[2] === undefined ? 1 : Number(h[2]);
      leftNew = h[4] === undefined ? 1 : Number(h[4]);
      // `-0,0` (a new file): its first line is line 1.
      if (leftOld === 0) oldNo = Math.max(1, oldNo + 1);
      if (leftNew === 0) newNo = Math.max(1, newNo + 1);
      rows.push({ kind: "hunk", text: clean(raw) });
      continue;
    }
    if (raw.startsWith("@@") && !inHunk) {
      rows.push({ kind: "hunk", text: clean(raw) });
      continue;
    }
    const text = clean(raw.slice(1));
    if (raw.startsWith("+")) {
      rows.push({ kind: "add", text, new: newNo++ });
      leftNew--;
    } else if (raw.startsWith("-")) {
      rows.push({ kind: "del", text, old: oldNo++ });
      leftOld--;
    } else {
      rows.push({ kind: "ctx", text, old: oldNo++, new: newNo++ });
      leftOld--;
      leftNew--;
    }
    leftOld = Math.max(0, leftOld);
    leftNew = Math.max(0, leftNew);
  }
  markWords(rows);
  return rows;
}

/** Pairs each run of removed lines with the added lines after it, and marks the words that changed. */
function markWords(rows: Row[]): void {
  for (let i = 0; i < rows.length; ) {
    if (rows[i].kind !== "del") {
      i++;
      continue;
    }
    let j = i;
    while (j < rows.length && rows[j].kind === "del") j++;
    let k = j;
    while (k < rows.length && rows[k].kind === "add") k++;
    for (let p = 0; p < Math.min(j - i, k - j); p++) {
      const del = rows[i + p];
      const add = rows[j + p];
      const parts = diffWordsWithSpace(del.text, add.text);
      // Nothing in common but spaces: the whole line changed, so no word stands out.
      if (!parts.some((x) => !x.added && !x.removed && x.value.trim() !== "")) continue;
      del.words = parts.filter((x) => !x.added).map((x) => seg(x.value, { ...STYLE.del, ...(x.removed ? { inverse: true } : {}) }));
      add.words = parts.filter((x) => !x.removed).map((x) => seg(x.value, { ...STYLE.add, ...(x.added ? { inverse: true } : {}) }));
    }
    i = k;
  }
}

/** A row's content: its sign, then its text (or marked words). */
function content(r: Row): Line {
  if (r.kind === "hunk") return [seg(r.text, { role: "code_comment" })];
  const style = STYLE[r.kind];
  if (r.words) return [seg(SIGN[r.kind], style), ...r.words.filter((s) => s.text !== "")];
  return [seg(SIGN[r.kind] + r.text, style)];
}

const fill = (n: number, kind: Row["kind"]): Seg[] => (n > 0 ? [seg(" ".repeat(n), kind === "add" || kind === "del" ? { bg: STYLE[kind].bg } : {})] : []);
const lineWidth = (l: Line) => textWidth(l.map((s) => s.text).join(""));

/**
 * One side's lines for a row: `gutter` before the first, blanks of its width before the rest,
 * wrapped to `width` (when given) and filled to it with the row's background.
 */
function block(r: Row, gutter: string, width: number | undefined): Line[] {
  const g: Seg[] = gutter ? [seg(gutter, { dim: true })] : [];
  if (width === undefined) return [[...g, ...content(r)]];
  const room = width - textWidth(gutter);
  const rows = wrapLine(content(r), room, r.kind === "hunk" ? 0 : 1);
  return rows.map((row, i) => {
    const lead: Seg[] = i === 0 ? g : gutter ? [seg(" ".repeat(textWidth(gutter)))] : [];
    const line = [...lead, ...row];
    return [...line, ...fill(width - lineWidth(line), r.kind === "hunk" ? "ctx" : r.kind)];
  });
}

const num = (n: number | undefined, w: number) => (n === undefined ? " ".repeat(w) : String(n).padStart(w));

function unified(rows: Row[], width: number | undefined): Line[] {
  const hasOld = rows.some((r) => r.old !== undefined);
  const hasNew = rows.some((r) => r.new !== undefined);
  const w = String(Math.max(0, ...rows.map((r) => Math.max(r.old ?? 0, r.new ?? 0)))).length;
  const gutter = (r: Row) => (r.kind === "hunk" ? "" : [hasOld ? num(r.old, w) : undefined, hasNew ? num(r.new, w) : undefined].filter((x) => x !== undefined).join(" ") + " ");
  return rows.flatMap((r) => block(r, gutter(r), width));
}

function split(rows: Row[], width: number, g: Glyphs): Line[] {
  const leftW = Math.floor((width - 1) / 2);
  const rightW = width - 1 - leftW;
  const w = String(Math.max(0, ...rows.map((r) => Math.max(r.old ?? 0, r.new ?? 0)))).length;
  const side = (r: Row | undefined, n: number | undefined, sw: number): Line[] => (r ? block(r, num(n, w) + " ", sw) : [[seg(" ".repeat(sw))]]);
  const out: Line[] = [];
  const pair = (l: Row | undefined, r: Row | undefined) => {
    const a = side(l, l?.old, leftW);
    const b = side(r, r?.new, rightW);
    for (let i = 0; i < Math.max(a.length, b.length); i++) {
      out.push([...(a[i] ?? [seg(" ".repeat(leftW))]), seg(g.vbar, { role: "border", dim: true }), ...(b[i] ?? [seg(" ".repeat(rightW))])]);
    }
  };
  for (let i = 0; i < rows.length; ) {
    const r = rows[i];
    if (r.kind === "hunk") {
      out.push(...block(r, "", width));
      i++;
    } else if (r.kind === "ctx") {
      pair(r, r);
      i++;
    } else {
      const dels: Row[] = [];
      const adds: Row[] = [];
      while (i < rows.length && rows[i].kind === "del") dels.push(rows[i++]);
      while (i < rows.length && rows[i].kind === "add") adds.push(rows[i++]);
      for (let p = 0; p < Math.max(dels.length, adds.length); p++) pair(dels[p], adds[p]);
    }
  }
  return out;
}

function render(rows: Row[], maxLines: number, g: Glyphs, opts: DiffOptions): Line[] {
  const cut = rows.length > maxLines;
  const shown = cut ? rows.slice(0, Math.max(0, maxLines - 1)) : rows;
  const width = opts.width !== undefined ? Math.max(10, opts.width) : undefined;
  const lines = width !== undefined && width >= SPLIT_MIN_WIDTH && opts.style === "split" ? split(shown, width, g) : unified(shown, width);
  if (cut) lines.push([seg(`${g.ellipsis} ${rows.length - shown.length} more lines`, { dim: true })]);
  return lines;
}

export function diffLines(diff: string, maxLines = Infinity, g: Glyphs = GLYPHS.fancy, opts: DiffOptions = {}): Line[] {
  return render(parse(diff), maxLines, g, opts);
}

/** Content of a new file, shown as added lines numbered from 1. */
export function addedLines(content: string, maxLines = Infinity, g: Glyphs = GLYPHS.fancy, opts: DiffOptions = {}): Line[] {
  const body = content.replace(/\r\n/g, "\n").replace(/\n$/, "");
  const rows: Row[] = body.split("\n").map((l, i) => ({ kind: "add", text: clean(l), new: i + 1 }));
  return render(rows, maxLines, g, opts);
}

export function Diff({ diff, maxLines, width, diffStyle }: { diff: string; maxLines?: number; width?: number; diffStyle?: DiffStyle }) {
  return <StyledLines lines={diffLines(diff, maxLines, useGlyphs(), { ...(width !== undefined ? { width } : {}), ...(diffStyle ? { style: diffStyle } : {}) })} />;
}
