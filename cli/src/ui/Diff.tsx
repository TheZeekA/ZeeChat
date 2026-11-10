// A unified diff as coloured lines: added green, removed red, hunk headers cyan. File headers
// (`Index:`, `===`, `---`, `+++`) are dropped; the prompt or tool line already names the file.

import { StyledLines, clean, seg, type Line } from "./lines";
import { COLOR } from "./theme";

export function diffLines(diff: string, maxLines = Infinity): Line[] {
  const out: Line[] = [];
  const src = diff.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n");
  for (const raw of src) {
    if (/^(Index: |={10,}|--- |\+\+\+ )/.test(raw)) continue;
    if (raw === "\\ No newline at end of file") continue;
    const text = clean(raw);
    if (raw.startsWith("@@")) out.push([seg(text, { color: COLOR.hunk })]);
    else if (raw.startsWith("+")) out.push([seg(text, { color: COLOR.added })]);
    else if (raw.startsWith("-")) out.push([seg(text, { color: COLOR.removed })]);
    else out.push([seg(text)]);
  }
  if (out.length > maxLines) {
    const more = out.length - (maxLines - 1);
    return [...out.slice(0, maxLines - 1), [seg(`… ${more} more lines`, { dim: true })]];
  }
  return out;
}

/** Content of a new file, shown as added lines. */
export function addedLines(content: string, maxLines = Infinity): Line[] {
  const body = content.replace(/\r\n/g, "\n").replace(/\n$/, "");
  return diffLines(body.split("\n").map((l) => "+" + l).join("\n"), maxLines);
}

export function Diff({ diff, maxLines }: { diff: string; maxLines?: number }) {
  return <StyledLines lines={diffLines(diff, maxLines)} />;
}
