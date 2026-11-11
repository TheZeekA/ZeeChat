// Markdown for a terminal: headings (`#` in the accent colour), **bold**, *italic*, `code`, links
// (underlined; real OSC 8 hyperlinks in Windows Terminal), block quotes, lists and task lists, GFM
// tables, and fenced code in a box with its language and highlighting. Everything else is shown as
// written. All text is cleaned of control characters first (round 1's `clean`), so nothing from the
// model reaches the terminal as an escape sequence.

import { StyledLines, clean, safeUrl, seg, textWidth, truncate, wrapLine, type Line, type Seg } from "./lines";
import { codeLines } from "./highlight";
import { alignRow, renderTable, splitRow } from "./MarkdownTable";
import { GLYPHS, useGlyphs, type Glyphs } from "./theme";

export interface MarkdownOptions {
  /** Columns available (code boxes and tables fit them). Default 80. */
  width?: number;
  /** Draw links as OSC 8 hyperlinks. Default: `hyperlinksEnabled()`. */
  hyperlinks?: boolean;
  /** Set to true when a code block is drawn before its highlighting is ready. */
  pending?: { value: boolean };
}

/** OSC 8 hyperlinks only in Windows Terminal; conhost would print the sequence's text. */
export const hyperlinksEnabled = (env: NodeJS.ProcessEnv = process.env): boolean => Boolean(env.WT_SESSION);

// `code` | **bold** __bold__ | *italic* | _italic_ | [text](url "title") | <https://autolink>
const INLINE =
  /`([^`]+)`|(\*\*|__)(?=\S)(.+?)(?<=\S)\2|(?<![\w*])\*(?=[^\s*])(.+?)(?<=[^\s*])\*(?!\*)|(?<![\w_])_(?=[^\s_])(.+?)(?<=[^\s_])_(?![\w_])|\[([^\]]+)\]\(\s*<?([^\s)>]+)>?(?:\s+"[^"]*")?\s*\)|<((?:https?:\/\/|mailto:)[^\s>]+)>/g;

/** Inline spans of already-cleaned text: code, bold, italic and links, nested where it makes sense. */
export function inline(text: string, base: Omit<Seg, "text"> = {}, hyperlinks = false): Seg[] {
  const out: Seg[] = [];
  const re = new RegExp(INLINE.source, "g");
  let last = 0;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    if (m.index > last) out.push(seg(text.slice(last, m.index), base));
    if (m[1] !== undefined) out.push(seg(m[1], { ...base, role: "code_string" }));
    else if (m[3] !== undefined) out.push(...inline(m[3], { ...base, bold: true }, hyperlinks));
    else if (m[4] !== undefined || m[5] !== undefined) out.push(...inline(m[4] ?? m[5], { ...base, italic: true }, hyperlinks));
    else out.push(...linkSegs(m[6] ?? m[8], m[7] ?? m[8], base, hyperlinks));
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push(seg(text.slice(last), base));
  return out.filter((s) => s.text !== "");
}

function linkSegs(text: string, url: string, base: Omit<Seg, "text">, hyperlinks: boolean): Seg[] {
  const target = hyperlinks ? safeUrl(url) : undefined;
  const style = { ...base, underline: true, ...(target ? { link: target } : {}) };
  const segs = inline(text, style, false).map((s) => ({ ...s, ...(target ? { link: target } : {}) }));
  // No hyperlink to follow: show where it goes.
  if (!target && text !== url) segs.push(seg(` (${url})`, { ...base, dim: true }));
  return segs;
}

const plainInline = (text: string) =>
  inline(text)
    .map((s) => s.text)
    .join("");

/**
 * A fenced code block: `┌ lang ───`, `│ ` before each (wrapped) line, `└───`; indented two.
 * `open`: no closing fence yet (still streaming in), so it is highlighted less often.
 */
function codeBox(code: string, lang: string | undefined, width: number, g: Glyphs, opts: MarkdownOptions, open: boolean): Line[] {
  const border = { role: "border", dim: true } as const;
  const label = lang ? truncate(lang, Math.max(1, width - 8), g.ellipsis) : "";
  const head = label ? ` ${label} ` : "";
  const out: Line[] = [[seg(`  ${g.boxTop}`, border), ...(head ? [seg(head, { dim: true })] : []), seg(g.rule.repeat(Math.max(0, width - 3 - textWidth(head))), border)]];
  const { lines, pending } = codeLines(code, lang, open);
  if (pending && opts.pending) opts.pending.value = true;
  for (const l of lines) for (const row of wrapLine(l, width - 4)) out.push([seg(`  ${g.vbar} `, border), ...row]);
  out.push([seg(`  ${g.boxBottom}${g.rule.repeat(Math.max(0, width - 3))}`, border)]);
  return out;
}

export function markdownLines(md: string, g: Glyphs = GLYPHS.fancy, opts: MarkdownOptions = {}): Line[] {
  const width = Math.max(10, opts.width ?? 80);
  const links = opts.hyperlinks ?? hyperlinksEnabled();
  const src = md
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((l) => clean(l));
  const out: Line[] = [];
  for (let i = 0; i < src.length; i++) {
    const line = src[i];
    const f = /^\s*(`{3,}|~{3,})\s*([^\s`]*)/.exec(line);
    if (f) {
      // A block still streaming in has no closing fence yet: it runs to the end.
      const close = new RegExp(`^\\s*${f[1][0] === "`" ? "`" : "~"}{${f[1].length},}\\s*$`);
      const body: string[] = [];
      for (i++; i < src.length && !close.test(src[i]); i++) body.push(src[i]);
      out.push(...codeBox(body.join("\n"), f[2] || undefined, width, g, opts, i >= src.length));
      continue;
    }
    const aligns = line.includes("|") && i + 1 < src.length ? alignRow(src[i + 1]) : undefined;
    if (aligns) {
      const rows = [splitRow(line)];
      for (i += 2; i < src.length && src[i].includes("|") && src[i].trim() !== ""; i++) rows.push(splitRow(src[i]));
      i--;
      out.push(...renderTable(rows.map((r) => r.map(plainInline)), aligns, width, g));
      continue;
    }
    const h = /^(#{1,6})\s+(.*)$/.exec(line);
    if (h) {
      out.push(inline(h[2], h[1].length === 1 ? { role: "accent", bold: true } : { bold: true }, links));
      continue;
    }
    const task = /^(\s*)[-*+]\s+\[([ xX])\]\s+(.*)$/.exec(line);
    if (task) {
      out.push([seg(`${task[1]}${task[2] === " " ? g.taskOpen : g.taskDone} `), ...inline(task[3], {}, links)]);
      continue;
    }
    if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
      out.push([seg(g.rule.repeat(8), { role: "border", dim: true })]);
      continue;
    }
    const li = /^(\s*)([-*+])\s+(.*)$/.exec(line);
    if (li) {
      out.push([seg(`${li[1]}${g.item} `), ...inline(li[3], {}, links)]);
      continue;
    }
    const quote = /^>\s?(.*)$/.exec(line);
    if (quote) {
      out.push([seg(`${g.vbar} `, { role: "muted", dim: true }), ...inline(quote[1], { italic: true }, links)]);
      continue;
    }
    out.push(inline(line, {}, links));
  }
  // No run of blank lines longer than one, none at either end.
  const tidy: Line[] = [];
  for (const l of out) {
    const blank = l.every((s) => s.text.trim() === "");
    if (blank && (tidy.length === 0 || tidy[tidy.length - 1].every((s) => s.text.trim() === ""))) continue;
    tidy.push(blank ? [] : l);
  }
  while (tidy.length && tidy[tidy.length - 1].length === 0) tidy.pop();
  return tidy;
}

export function Markdown({ text, width }: { text: string; width?: number }) {
  return <StyledLines lines={markdownLines(text, useGlyphs(), width !== undefined ? { width } : {})} />;
}
