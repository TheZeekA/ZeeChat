// The conversation, flattened to wrapped lines (cached per entry), of which only the rows in the
// viewport are rendered, so long sessions stay cheap. `top` null follows the bottom.

import { Box } from "ink";
import type { Message } from "../../../src/engine/types";
import { StyledLine, clean, seg, statusMark, wrapLine, type Line } from "./lines";
import { markdownLines } from "./Markdown";
import { toolLines } from "./ToolLine";
import { GLYPHS, type Glyphs } from "./theme";

export type Entry =
  | { kind: "user"; id: string; text: string; attachments?: string[] }
  | { kind: "assistant"; id: string; msg: Message }
  | { kind: "notice"; id: string; text: string; tone?: "info" | "warn" | "error" };

/** The user's line, then one `📎 src/app.ts (312 lines)` line per `@file` attached to it. */
function userLines(text: string, attachments: string[], g: Glyphs): Line[] {
  return [
    ...text.split("\n").map((l, i) => [i === 0 ? seg(`${g.marker} `, { role: "accent", bold: true }) : seg("  "), seg(clean(l), { role: "user", bold: true })]),
    ...attachments.map((a) => [seg(`  ${g.attachment} ${clean(a)}`, { dim: true })]),
  ];
}

function assistantLines(m: Message, width: number, details: boolean, g: Glyphs): Line[] {
  const out: Line[] = [];
  for (const n of m.meta?.notices ?? []) out.push([statusMark("warn", g), seg(n, { role: "warning" })]);
  let prev: "text" | "tool" | undefined;
  const block = (kind: "text" | "tool") => {
    if (prev && prev !== kind) out.push([]);
    prev = kind;
  };
  for (const p of m.parts) {
    if (p.type === "reasoning") {
      if (!p.text.trim()) continue;
      block("text");
      if (details) out.push(...p.text.trim().split("\n").map((l) => [seg(clean(l), { role: "thinking", dim: true, italic: true })]));
      else out.push([seg(`Thinking${g.ellipsis}`, { role: "thinking", dim: true, italic: true })]);
    } else if (p.type === "text") {
      if (!p.text.trim()) continue;
      block("text");
      out.push(...markdownLines(p.text, g).map((l) => l.map((s) => (s.role || s.dim ? s : { ...s, role: "assistant" as const }))));
    } else if (p.type === "tool_call") {
      block("tool");
      out.push(...toolLines(p, details, width, g));
    }
  }
  if (m.meta?.error) out.push([seg("Error:", { role: "error", bold: true, marker: true }), seg(` ${m.meta.error}`, { role: "error" })]);
  return out;
}

const TONE = { info: { dim: true }, warn: { role: "warning" }, error: { role: "error" } } as const;

const cache = new WeakMap<Entry, { width: number; details: boolean; g: Glyphs; lines: Line[] }>();

/** One entry's wrapped lines, followed by a blank line. */
export function entryLines(e: Entry, width: number, details: boolean, g: Glyphs = GLYPHS.fancy): Line[] {
  const hit = cache.get(e);
  if (hit && hit.width === width && hit.details === details && hit.g === g) return hit.lines;
  const raw =
    e.kind === "user"
      ? userLines(e.text, e.attachments ?? [], g)
      : e.kind === "assistant"
        ? assistantLines(e.msg, width, details, g)
        : e.text.split("\n").map((l, i) => [...(i === 0 && e.tone && e.tone !== "info" ? [statusMark(e.tone, g)] : []), seg(clean(l), TONE[e.tone ?? "info"])]);
  const lines = raw.length ? [...raw.flatMap((l) => wrapLine(l, width, e.kind === "user" ? 2 : 0)), []] : [];
  cache.set(e, { width, details, g, lines });
  return lines;
}

export function transcriptLines(entries: Entry[], width: number, details: boolean, g: Glyphs = GLYPHS.fancy): Line[] {
  return entries.flatMap((e) => entryLines(e, width, details, g));
}

/** First row shown: `top` when scrolled up, else the bottom page. */
export function firstRow(total: number, height: number, top: number | null): number {
  const bottom = Math.max(0, total - height);
  return top === null ? bottom : Math.max(0, Math.min(top, bottom));
}

export function Transcript({ lines, height, top, width }: { lines: Line[]; height: number; top: number | null; width: number }) {
  const first = firstRow(lines.length, height, top);
  const rows = lines.slice(first, first + height);
  return (
    <Box flexDirection="column" height={height} width={width} overflow="hidden">
      {rows.map((l, i) => (
        <StyledLine key={first + i} line={l} />
      ))}
    </Box>
  );
}
