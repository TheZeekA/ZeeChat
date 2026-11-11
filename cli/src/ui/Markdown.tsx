// Markdown for a terminal: headings (`#` in the accent colour), **bold**, *italic*, `code`, links
// (underlined; real OSC 8 hyperlinks in Windows Terminal), block quotes, lists and task lists, GFM
// tables, and fenced code in a box with its language and highlighting. Everything else is shown as
// written. All text is cleaned of control characters first (round 1's `clean`), so nothing from the
// model reaches the terminal as an escape sequence.

import { StyledLines, clean, plain, safeUrl, seg, textWidth, truncate, wrapLine, type Line, type Seg } from "./lines";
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
  /** Prose (not code boxes or tables) wraps at the smaller of `width` and this; 0: the whole width. Default 100. */
  textWidth?: number;
  /**
   * Collects each fenced code block (with its raw text); its rows are then tagged with the block's
   * id, `blockPrefix` plus its number, for click-to-copy.
   */
  codes?: CodeBlock[];
  blockPrefix?: string;
  /** Dim words at the right end of a code block's header (`click to copy`); dropped when they don't fit. */
  copyHint?: string;
}

/** A fenced code block as written: its raw lines (tabs kept) joined with `\n`. */
export interface CodeBlock {
  id: string;
  lang?: string;
  code: string;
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
function codeBox(code: string, raw: string, lang: string | undefined, width: number, g: Glyphs, opts: MarkdownOptions, open: boolean): Line[] {
  const id = opts.codes ? `${opts.blockPrefix ?? ""}${opts.codes.length}` : undefined;
  if (id !== undefined) opts.codes!.push({ id, ...(lang ? { lang } : {}), code: raw });
  const own = id !== undefined ? { block: id } : {};
  const border = { role: "border", dim: true, ...own } as const;
  const label = lang ? truncate(lang, Math.max(1, width - 8), g.ellipsis) : "";
  const head = label ? ` ${label} ` : "";
  // The rule after the label; the hint sits at its right end when there is room for it and three dashes.
  const room = Math.max(0, width - 3 - textWidth(head));
  const hint = opts.copyHint ? ` ${opts.copyHint} ` : "";
  const showHint = hint !== "" && room >= textWidth(hint) + 3;
  const out: Line[] = [
    [
      seg(`  ${g.boxTop}`, border),
      ...(head ? [seg(head, { dim: true, ...own })] : []),
      seg(g.rule.repeat(showHint ? room - textWidth(hint) : room), border),
      ...(showHint ? [seg(hint, { dim: true, ...own })] : []),
    ],
  ];
  const { lines, pending } = codeLines(code, lang, open);
  if (pending && opts.pending) opts.pending.value = true;
  for (const l of lines) for (const row of wrapLine(l, width - 4)) out.push([seg(`  ${g.vbar} `, border), ...row]);
  out.push([seg(`  ${g.boxBottom}${g.rule.repeat(Math.max(0, width - 3))}`, border)]);
  return out;
}

const FENCE = /^\s*(`{3,}|~{3,})\s*([^\s`]*)/;
const closeFence = (open: string) => new RegExp(`^\\s*${open[0] === "`" ? "`" : "~"}{${open.length},}\\s*$`);

/** The fenced code blocks of `md` as `markdownLines` finds them, with their raw text (ids are their numbers from 0). */
export function codeBlocks(md: string): CodeBlock[] {
  const raw = md.replace(/\r\n?/g, "\n").split("\n");
  const out: CodeBlock[] = [];
  for (let i = 0; i < raw.length; i++) {
    const f = FENCE.exec(clean(raw[i]));
    if (!f) continue;
    const close = closeFence(f[1]);
    const start = i + 1;
    for (i++; i < raw.length && !close.test(clean(raw[i])); i++);
    out.push({ id: String(out.length), ...(f[2] ? { lang: f[2] } : {}), code: raw.slice(start, i).join("\n") });
  }
  return out;
}

/** Reading width: prose wraps at this many columns on a wide screen (`tui.text_width`; 0 = the whole width). */
export const DEFAULT_TEXT_WIDTH = 100;

interface ListItem {
  indent: number;
  marker: string;
  text: string;
}
interface ListNode {
  item: ListItem;
  children: ListNode[];
}

const BOLD_ONLY = /^(\*\*|__)(?=\S)(.+?)(?<=\S)\1(:?)$/;

/** The text of a line that is one bold span (`**Core features**`, `**Core features:**`), else undefined. */
function boldOnly(line: string): string | undefined {
  const m = BOLD_ONLY.exec(line.trim());
  if (!m || m[2].includes(m[1])) return undefined;
  return m[2] + m[3];
}

/** A list (items by their indent, nested under the item before them) drawn with hanging indents. */
function listLines(items: ListItem[], width: number, links: boolean): Line[] {
  const roots: ListNode[] = [];
  const stack: ListNode[] = [];
  for (const item of items) {
    while (stack.length && stack[stack.length - 1].item.indent >= item.indent) stack.pop();
    const node: ListNode = { item, children: [] };
    (stack.length ? stack[stack.length - 1].children : roots).push(node);
    stack.push(node);
  }
  const draw = (nodes: ListNode[], offset: number): Line[] => {
    const rows = nodes.map((n) => {
      const markerWidth = textWidth(n.item.marker) + 1;
      const line: Line = [...(offset ? [seg(" ".repeat(offset))] : []), seg(n.item.marker, { role: "accent" }), seg(" "), ...inline(n.item.text, {}, links)];
      return { own: wrapLine(line, width, offset + markerWidth), below: n.children.length ? draw(n.children, offset + markerWidth) : [] };
    });
    // A list with an item that wraps gets a blank line between its items.
    const loose = rows.some((r) => r.own.length > 1);
    const out: Line[] = [];
    rows.forEach((r, i) => {
      if (loose && i > 0) out.push([]);
      out.push(...r.own, ...r.below);
    });
    return out;
  };
  return draw(roots, 0);
}

export function markdownLines(md: string, g: Glyphs = GLYPHS.fancy, opts: MarkdownOptions = {}): Line[] {
  const width = Math.max(10, opts.width ?? 80);
  const textCols = opts.textWidth ?? DEFAULT_TEXT_WIDTH;
  const prose = textCols > 0 ? Math.max(10, Math.min(width, textCols)) : width;
  const links = opts.hyperlinks ?? hyperlinksEnabled();
  const rawSrc = md.replace(/\r\n?/g, "\n").split("\n");
  const src = rawSrc.map((l) => clean(l));
  const blocks: Line[][] = [];
  // The paragraph, quote or list being read, until something else (or a blank line) ends it.
  let pend: { kind: "para" | "quote"; lines: Line[] } | { kind: "list"; items: ListItem[] } | undefined;
  const flush = () => {
    if (pend?.kind === "list") blocks.push(listLines(pend.items, prose, links));
    else if (pend) blocks.push(pend.lines);
    pend = undefined;
  };
  const heading = (text: string, style: Omit<Seg, "text">, rule: boolean) => {
    flush();
    const rows = wrapLine(inline(text, style, links), prose);
    const own = Math.max(...rows.map((r) => textWidth(plain(r))));
    blocks.push([...rows, ...(rule ? [[seg(g.rule.repeat(Math.min(prose, Math.max(1, own))), { role: "border", dim: true })]] : [])]);
  };
  const item = (marker: string, indent: number, text: string) => {
    if (pend?.kind !== "list") {
      flush();
      pend = { kind: "list", items: [] };
    }
    pend.items.push({ indent, marker, text });
  };
  for (let i = 0; i < src.length; i++) {
    const line = src[i];
    if (line.trim() === "") {
      // A blank line inside a list does not end it when more items follow.
      if (pend?.kind === "list") {
        const next = src.slice(i + 1).find((l) => l.trim() !== "");
        if (next !== undefined && /^\s*([-*+]|\d{1,9}[.)])\s+\S/.test(next) && !/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(next)) continue;
      }
      flush();
      continue;
    }
    const f = FENCE.exec(line);
    if (f) {
      flush();
      // A block still streaming in has no closing fence yet: it runs to the end.
      const close = closeFence(f[1]);
      const body: string[] = [];
      const start = i + 1;
      for (i++; i < src.length && !close.test(src[i]); i++) body.push(src[i]);
      blocks.push(codeBox(body.join("\n"), rawSrc.slice(start, i).join("\n"), f[2] || undefined, width, g, opts, i >= src.length));
      continue;
    }
    const aligns = line.includes("|") && i + 1 < src.length ? alignRow(src[i + 1]) : undefined;
    if (aligns) {
      flush();
      const rows = [splitRow(line)];
      for (i += 2; i < src.length && src[i].includes("|") && src[i].trim() !== ""; i++) rows.push(splitRow(src[i]));
      i--;
      blocks.push(renderTable(rows.map((r) => r.map(plainInline)), aligns, width, g));
      continue;
    }
    // A heading still streaming in, with no text yet, draws nothing.
    if (/^#{1,6}\s*$/.test(line)) {
      flush();
      continue;
    }
    const h = /^(#{1,6})\s+(\S.*)$/.exec(line);
    if (h) {
      heading(h[2], h[1].length <= 3 ? { role: "accent", bold: true } : { bold: true }, h[1].length === 1);
      continue;
    }
    const task = /^(\s*)[-*+]\s+\[([ xX])\]\s+(.*)$/.exec(line);
    if (task) {
      item(task[2] === " " ? g.taskOpen : g.taskDone, task[1].length, task[3]);
      continue;
    }
    if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
      flush();
      blocks.push([[seg(g.rule.repeat(8), { role: "border", dim: true })]]);
      continue;
    }
    const li = /^(\s*)([-*+])\s+(.*)$/.exec(line);
    if (li) {
      item(g.item, li[1].length, li[3]);
      continue;
    }
    const ol = /^(\s*)(\d{1,9}[.)])\s+(.*)$/.exec(line);
    if (ol) {
      item(ol[2], ol[1].length, ol[3]);
      continue;
    }
    const quote = /^>\s?(.*)$/.exec(line);
    if (quote) {
      if (pend?.kind !== "quote") {
        flush();
        pend = { kind: "quote", lines: [] };
      }
      const bar = seg(`${g.vbar} `, { role: "muted", dim: true });
      pend.lines.push(...wrapLine(inline(quote[1], { italic: true }, links), Math.max(1, prose - textWidth(bar.text))).map((row) => [bar, ...row]));
      continue;
    }
    // An indented line under a list item goes on with that item.
    if (pend?.kind === "list" && /^\s/.test(line)) {
      pend.items[pend.items.length - 1].text += ` ${line.trim()}`;
      continue;
    }
    const bold = boldOnly(line);
    if (bold !== undefined) {
      heading(bold, { role: "accent", bold: true }, false);
      continue;
    }
    if (pend?.kind !== "para") {
      flush();
      pend = { kind: "para", lines: [] };
    }
    pend.lines.push(...wrapLine(inline(line, {}, links), prose));
  }
  flush();
  // One blank line between blocks; none at either end.
  const out: Line[] = [];
  for (const b of blocks) {
    if (!b.length) continue;
    if (out.length) out.push([]);
    out.push(...b);
  }
  return out;
}

export function Markdown({ text, width, textWidth }: { text: string; width?: number; textWidth?: number }) {
  return <StyledLines lines={markdownLines(text, useGlyphs(), { ...(width !== undefined ? { width } : {}), ...(textWidth !== undefined ? { textWidth } : {}) })} />;
}
