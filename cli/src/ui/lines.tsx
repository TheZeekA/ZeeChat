// Styled lines: the transcript is flattened into these, wrapped to the screen width, so it can be
// scrolled and virtualised (only the rows on screen are rendered).

import { Box, Text } from "ink";
import { useTheme, type ThemeColors } from "../theme/context";
import type { Glyphs } from "../theme/glyphs";
import type { Role } from "../theme/roles";
import type { ReactNode } from "react";

export interface Seg {
  text: string;
  /** The theme role it is drawn in (none: the terminal's own colour). */
  role?: Role;
  /** A status marker (`Error:`, `!`, `✗`): keeps its role's colour even when status text is plain. */
  marker?: boolean;
  bold?: boolean;
  dim?: boolean;
  italic?: boolean;
  inverse?: boolean;
  underline?: boolean;
  /** The background's theme role (none: the terminal's own background). */
  bg?: Role;
  /**
   * A hyperlink target, drawn as an OSC 8 link around the text. Only set it to a URL from `safeUrl`
   * (and only where the terminal supports links): it is written to the terminal as is.
   */
  link?: string;
  /** The code block this row belongs to (its id in the transcript's block map), so a click on it can copy the block. */
  block?: string;
}
export type Line = Seg[];

export const seg = (text: string, style: Omit<Seg, "text"> = {}): Seg => ({ text, ...style });
export const plain = (line: Line) => line.map((s) => s.text).join("");

/** Terminal columns of one code point: 0 for combining marks, 2 for wide East Asian and emoji. */
export function charWidth(cp: number): number {
  if (cp < 32 || (cp >= 0x7f && cp < 0xa0)) return 0;
  if ((cp >= 0x300 && cp <= 0x36f) || (cp >= 0x200b && cp <= 0x200f) || (cp >= 0xfe00 && cp <= 0xfe0f)) return 0;
  if (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe30 && cp <= 0xfe4f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1faff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  ) {
    return 2;
  }
  return 1;
}

const segmenter = typeof Intl !== "undefined" && "Segmenter" in Intl ? new Intl.Segmenter(undefined, { granularity: "grapheme" }) : undefined;

/**
 * The user-perceived characters of `s` (grapheme clusters: an emoji ZWJ sequence, a flag, a letter
 * with its combining marks, each one), so none is split across rows or cells.
 */
export function graphemes(s: string): string[] {
  if (/^[\x20-\x7e]*$/.test(s) || !segmenter) return [...s];
  return Array.from(segmenter.segment(s), (x) => x.segment);
}

/**
 * Terminal columns of one grapheme: as its widest code point, but 2 for an emoji sequence (joined
 * with ZWJ, with VS16 or a skin tone, a keycap, a flag), as terminals and Ink draw them.
 */
export function graphemeWidth(g: string): number {
  const cps = [...g].map((c) => c.codePointAt(0)!);
  if (cps.length === 1) return charWidth(cps[0]);
  if (cps.some((c) => c === 0x200d || c === 0xfe0f || c === 0x20e3 || (c >= 0x1f3fb && c <= 0x1f3ff))) return 2;
  if (cps.filter((c) => c >= 0x1f1e6 && c <= 0x1f1ff).length >= 2) return 2;
  return Math.max(0, ...cps.map(charWidth));
}

export function textWidth(s: string): number {
  if (/^[\x20-\x7e]*$/.test(s)) return s.length;
  let w = 0;
  for (const g of graphemes(s)) w += graphemeWidth(g);
  return w;
}

/** Cuts `s` to at most `width` columns, ending with `ellipsis` (pass the glyph set's) when cut. */
export function truncate(s: string, width: number, ellipsis = "…"): string {
  if (textWidth(s) <= width) return s;
  let out = "";
  let w = 0;
  for (const ch of graphemes(s)) {
    const cw = graphemeWidth(ch);
    if (w + cw > width - textWidth(ellipsis)) break;
    out += ch;
    w += cw;
  }
  return out + ellipsis;
}

/** Tabs to spaces and control characters (C0, DEL, C1) dropped, so widths are what the terminal shows. */
export const clean = (s: string) => s.replace(/\t/g, "  ").replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");

/**
 * Wraps one styled line to `width` columns, breaking after the last space that fits (or mid-word
 * when a word is longer than the line). Continuation rows are indented by `indent` spaces.
 */
export function wrapLine(line: Line, width: number, indent = 0): Line[] {
  const w = Math.max(4, width);
  const cells: Array<{ ch: string; w: number; s: Seg }> = [];
  for (const s of line) for (const ch of graphemes(clean(s.text))) cells.push({ ch, w: graphemeWidth(ch), s });
  const rows: Line[] = [];
  let start = 0;
  let first = true;
  while (start < cells.length || first) {
    const avail = first ? w : Math.max(1, w - indent);
    let used = 0;
    let end = start;
    let lastSpace = -1;
    while (end < cells.length && used + cells[end].w <= avail) {
      if (cells[end].ch === " ") lastSpace = end;
      used += cells[end].w;
      end++;
    }
    if (end < cells.length && cells[end].ch !== " " && lastSpace > start) end = lastSpace;
    if (end === start && start < cells.length) end = start + 1;
    const row: Line = first || indent === 0 ? [] : [{ text: " ".repeat(indent) }];
    for (let i = start; i < end; i++) {
      const last = row[row.length - 1];
      if (last && last.text !== "" && sameStyle(last, cells[i].s) && i > start) last.text += cells[i].ch;
      else row.push({ ...cells[i].s, text: cells[i].ch });
    }
    rows.push(row);
    start = end;
    // The space a row was broken at is not carried to the next row.
    if (start < cells.length && cells[start].ch === " ") start++;
    first = false;
  }
  return rows;
}

function sameStyle(a: Seg, b: Seg): boolean {
  return (
    a.role === b.role &&
    a.marker === b.marker &&
    a.bold === b.bold &&
    a.dim === b.dim &&
    a.italic === b.italic &&
    a.inverse === b.inverse &&
    a.underline === b.underline &&
    a.bg === b.bg &&
    a.link === b.link &&
    a.block === b.block
  );
}

/** The characters a link target may keep as they are (what Ink's ANSI parsing accepts in OSC 8). */
const URL_SAFE = /^[-a-zA-Z0-9/#&.:=?%@~_]$/;

/**
 * A link target fit to write into an OSC 8 sequence, or undefined to draw no link: only http(s)
 * and mailto, never with a control character (ESC or BEL would end the sequence early and let the
 * rest of the URL drive the terminal), whitespace or anything a terminal could read as a
 * sequence. Other characters are percent-encoded.
 */
export function safeUrl(url: string): string | undefined {
  if (/[\x00-\x20\x7f-\x9f]/.test(url)) return undefined;
  if (!/^(https?:\/\/[^/]|mailto:)/i.test(url)) return undefined;
  let out = "";
  for (const ch of url) {
    if (URL_SAFE.test(ch)) out += ch;
    else if (ch.charCodeAt(0) < 0x80) out += "%" + ch.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0");
    else out += encodeURIComponent(ch);
  }
  return out.length <= 2000 ? out : undefined;
}

const OSC8 = (url: string) => `\x1b]8;;${url}\x1b\\`;

export function wrapLines(lines: Line[], width: number): Line[] {
  return lines.flatMap((l) => wrapLine(l, width));
}

/**
 * How a segment is coloured: its role's colour; else a dim segment takes the theme's `muted` colour
 * (drawn faint only when the theme leaves `muted` to the terminal, as scarlet does), and any other
 * segment the theme's `text` colour.
 */
export function segColor(s: Omit<Seg, "text">, t: ThemeColors): { color?: string; dimColor?: boolean } {
  const own = s.role ? t(s.role, { marker: s.marker }) : undefined;
  if (own !== undefined) return { color: own };
  if (!s.dim) return { color: t("text") };
  const muted = t("muted");
  return muted !== undefined ? { color: muted } : { dimColor: true };
}

/** One row on screen. */
export function StyledLine({ line }: { line: Line }) {
  const t = useTheme();
  if (line.length === 0 || plain(line) === "") return <Text> </Text>;
  return (
    <Text wrap="truncate">
      {line.map((s, i) => {
        const bg = s.bg ? t(s.bg) : undefined;
        // `safeUrl` again: a Seg's link is written to the terminal raw.
        const url = s.link !== undefined ? safeUrl(s.link) : undefined;
        return (
          <Text
            key={i}
            {...segColor(s, t)}
            bold={s.bold}
            italic={s.italic}
            inverse={s.inverse}
            underline={s.underline}
            {...(bg !== undefined ? { backgroundColor: bg } : {})}
          >
            {url !== undefined ? OSC8(url) + s.text + OSC8("") : s.text}
          </Text>
        );
      })}
    </Text>
  );
}

/** Text in the theme's muted colour (faint when the theme leaves it to the terminal). */
export function Muted({ children, role = "muted", wrap }: { children?: ReactNode; role?: Role; wrap?: "truncate" }) {
  const t = useTheme();
  return (
    <Text {...segColor({ role, dim: true }, t)} wrap={wrap}>
      {children}
    </Text>
  );
}

export function StyledLines({ lines }: { lines: Line[] }) {
  return (
    <Box flexDirection="column">
      {lines.map((l, i) => (
        <StyledLine key={i} line={l} />
      ))}
    </Box>
  );
}

/**
 * The coloured, bold marker that leads a warning (`!`) or error (`✗`) line, so the status still
 * shows when the status text itself is drawn plain (background only assumed; see theme/context).
 */
export function statusMark(tone: "warn" | "error", g: Glyphs): Seg {
  return tone === "warn"
    ? seg(`${g.warn} `, { role: "warning", bold: true, marker: true })
    : seg(`${g.fail} `, { role: "error", bold: true, marker: true });
}
