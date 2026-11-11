// The conversation, flattened to wrapped lines (cached per entry), of which only the rows in the
// viewport are rendered, so long sessions stay cheap. `top` null follows the bottom.

import { Box } from "ink";
import type { Message } from "../../../src/engine/types";
import { StyledLine, clean, seg, statusMark, wrapLine, type Line } from "./lines";
import { markdownLines } from "./Markdown";
import { canExpand, toolLines } from "./ToolLine";
import { GLYPHS, type Glyphs } from "./theme";

export type Entry =
  | { kind: "user"; id: string; text: string; attachments?: string[] }
  | { kind: "assistant"; id: string; msg: Message }
  | { kind: "notice"; id: string; text: string; tone?: "info" | "warn" | "error" }
  /** A turn the user stopped (Esc). */
  | { kind: "stopped"; id: string };

/** `tui.show_thinking`: how thinking starts out (hidden: not shown at all). */
export type ThinkingMode = "collapsed" | "expanded" | "hidden";

/**
 * How the transcript is drawn: which expandable blocks (thinking, a diff, a command's output) are
 * open, which has the focus marker, and the running shell commands' seconds.
 */
export interface TranscriptView {
  thinking: ThinkingMode;
  /** Blocks Tab flipped from where they start (thinking per `thinking`; tool output closed). */
  flipped: ReadonlySet<string>;
  focus?: string;
  /** A shell call's seconds so far (running) or taken (done), by call id. */
  elapsed?: ReadonlyMap<string, number>;
  /** The spinner's frame for running calls. */
  frame?: number;
}

export const DEFAULT_VIEW: TranscriptView = { thinking: "collapsed", flipped: new Set() };

/** An expandable block's key: the entry and the part's index in it. */
export const blockKey = (entryId: string, part: number) => `${entryId}:${part}`;

/** The expandable blocks, top to bottom (the Up/Down focus order). */
export function expandableBlocks(entries: Entry[], thinking: ThinkingMode): string[] {
  const out: string[] = [];
  for (const e of entries) {
    if (e.kind !== "assistant") continue;
    e.msg.parts.forEach((p, i) => {
      if ((p.type === "reasoning" && p.text.trim() && thinking !== "hidden") || (p.type === "tool_call" && canExpand(p))) out.push(blockKey(e.id, i));
    });
  }
  return out;
}

const isOpen = (key: string, thinking: boolean, view: TranscriptView) => (thinking && view.thinking === "expanded") !== view.flipped.has(key);

/** The user's line, then one `📎 src/app.ts (312 lines)` line per `@file` attached to it. */
function userLines(text: string, attachments: string[], g: Glyphs): Line[] {
  return [
    ...text.split("\n").map((l, i) => [i === 0 ? seg(`${g.marker} `, { role: "accent", bold: true }) : seg("  "), seg(clean(l), { role: "user", bold: true })]),
    ...attachments.map((a) => [seg(`  ${g.attachment} ${clean(a)}`, { dim: true })]),
  ];
}

function assistantLines(id: string, m: Message, width: number, view: TranscriptView, g: Glyphs): Line[] {
  const out: Line[] = [];
  for (const n of m.meta?.notices ?? []) out.push([statusMark("warn", g), seg(n, { role: "warning" })]);
  let prev: "text" | "tool" | undefined;
  const block = (kind: "text" | "tool") => {
    if (prev && prev !== kind) out.push([]);
    prev = kind;
  };
  m.parts.forEach((p, i) => {
    const key = blockKey(id, i);
    const focused = view.focus === key;
    if (p.type === "reasoning") {
      if (!p.text.trim() || view.thinking === "hidden") return;
      block("text");
      const open = isOpen(key, true, view);
      const style = { role: "thinking", dim: true, italic: true } as const;
      out.push([seg(`${open ? g.expanded : g.collapsed} `, style), seg("Thinking", { ...style, ...(focused ? { inverse: true } : {}) })]);
      if (open) out.push(...p.text.trim().split("\n").map((l) => [seg("  "), seg(clean(l), style)]));
    } else if (p.type === "text") {
      if (!p.text.trim()) return;
      block("text");
      out.push(...markdownLines(p.text, g).map((l) => l.map((s) => (s.role || s.dim ? s : { ...s, role: "assistant" as const }))));
    } else if (p.type === "tool_call") {
      block("tool");
      const elapsed = view.elapsed?.get(p.id);
      out.push(...toolLines(p, isOpen(key, false, view), width, g, { ...(elapsed !== undefined ? { elapsed } : {}), frame: view.frame ?? 0, focused }));
    }
  });
  if (m.meta?.error) out.push([seg("Error:", { role: "error", bold: true, marker: true }), seg(` ${m.meta.error}`, { role: "error" })]);
  return out;
}

const TONE = { info: { dim: true }, warn: { role: "warning" }, error: { role: "error" } } as const;

/** What of `view` an entry's lines depend on (its cache key besides width and glyphs). */
function viewSig(e: Entry, view: TranscriptView): string {
  if (e.kind !== "assistant") return "";
  let s = view.thinking;
  e.msg.parts.forEach((p, i) => {
    const key = blockKey(e.id, i);
    if (view.flipped.has(key)) s += `|o${i}`;
    if (view.focus === key) s += `|f${i}`;
    if (p.type !== "tool_call") return;
    const el = view.elapsed?.get(p.id);
    if (el !== undefined) s += `|e${i}:${el}`;
    if (p.status === "running" || p.status === "pending") s += `|r${view.frame ?? 0}`;
  });
  return s;
}

const cache = new WeakMap<Entry, { width: number; sig: string; g: Glyphs; lines: Line[] }>();

/** One entry's wrapped lines, followed by a blank line. */
export function entryLines(e: Entry, width: number, view: TranscriptView = DEFAULT_VIEW, g: Glyphs = GLYPHS.fancy): Line[] {
  const sig = viewSig(e, view);
  const hit = cache.get(e);
  if (hit && hit.width === width && hit.sig === sig && hit.g === g) return hit.lines;
  const raw =
    e.kind === "user"
      ? userLines(e.text, e.attachments ?? [], g)
      : e.kind === "assistant"
        ? assistantLines(e.id, e.msg, width, view, g)
        : e.kind === "stopped"
          ? [[seg(`${g.denied} Stopped`, { dim: true })]]
          : e.text.split("\n").map((l, i) => [...(i === 0 && e.tone && e.tone !== "info" ? [statusMark(e.tone, g)] : []), seg(clean(l), TONE[e.tone ?? "info"])]);
  const lines = raw.length ? [...raw.flatMap((l) => wrapLine(l, width, e.kind === "user" ? 2 : 0)), []] : [];
  cache.set(e, { width, sig, g, lines });
  return lines;
}

export function transcriptLines(entries: Entry[], width: number, view: TranscriptView = DEFAULT_VIEW, g: Glyphs = GLYPHS.fancy): Line[] {
  return entries.flatMap((e) => entryLines(e, width, view, g));
}

/** The row with the focus marker (the only inverse text in the transcript), or -1. */
export const focusedRow = (lines: Line[]) => lines.findIndex((l) => l.some((s) => s.inverse));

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
