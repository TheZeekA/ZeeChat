// Just enough Markdown for a terminal: headings and **bold** in bold, `code` and fenced code blocks
// in the code colour (`code_string`; scarlet: cyan), list items with a bullet. Everything else is
// shown as written.

import { StyledLines, clean, seg, type Line, type Seg } from "./lines";
import { GLYPHS, useGlyphs, type Glyphs } from "./theme";

/** Inline spans: **bold**, __bold__, `code`. */
export function inline(text: string, base: Omit<Seg, "text"> = {}): Seg[] {
  const out: Seg[] = [];
  const re = /(\*\*|__)(.+?)\1|`([^`]+)`/g;
  let last = 0;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    if (m.index > last) out.push(seg(text.slice(last, m.index), base));
    if (m[2] !== undefined) out.push(seg(m[2], { ...base, bold: true }));
    else out.push(seg(m[3], { ...base, role: "code_string" }));
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push(seg(text.slice(last), base));
  return out;
}

export function markdownLines(md: string, g: Glyphs = GLYPHS.fancy): Line[] {
  const out: Line[] = [];
  let fence: string | undefined;
  for (const raw of md.replace(/\r\n/g, "\n").split("\n")) {
    const line = clean(raw);
    const f = /^\s*(```|~~~)/.exec(line);
    if (f) {
      if (!fence) fence = f[1];
      else if (f[1] === fence) fence = undefined;
      continue;
    }
    if (fence) {
      out.push([seg("  " + line, { role: "code_string" })]);
      continue;
    }
    const h = /^(#{1,6})\s+(.*)$/.exec(line);
    if (h) {
      out.push(inline(h[2], { bold: true }));
      continue;
    }
    const li = /^(\s*)([-*+])\s+(.*)$/.exec(line);
    if (li) {
      out.push([seg(`${li[1]}${g.item} `), ...inline(li[3])]);
      continue;
    }
    if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
      out.push([seg(g.rule.repeat(8), { role: "border", dim: true })]);
      continue;
    }
    const quote = /^>\s?(.*)$/.exec(line);
    if (quote) {
      out.push([seg(g.rule === "-" ? "| " : "│ ", { role: "border", dim: true }), ...inline(quote[1], { italic: true })]);
      continue;
    }
    out.push(inline(line));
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

export function Markdown({ text }: { text: string }) {
  return <StyledLines lines={markdownLines(text, useGlyphs())} />;
}
