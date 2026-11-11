// The conversation, flattened to wrapped lines (cached per entry), of which only the rows in the
// viewport are rendered, so long sessions stay cheap. `top` null follows the bottom.

import { Box } from "ink";
import type { Message } from "../../../src/engine/types";
import { StyledLine, clean, seg, statusMark, wrapLine, type Line } from "./lines";
import type { DiffStyle } from "./Diff";
import { highlightVersion } from "./highlight";
import { markdownLines, type CodeBlock } from "./Markdown";
import { canExpand, toolLines } from "./ToolLine";
import { GLYPHS, type Glyphs } from "./theme";

export type Entry =
  /** `at`: when sent, shown as `HH:MM` (`tui.timestamps`). */
  | { kind: "user"; id: string; text: string; attachments?: string[]; at?: number }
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
  /** `tui.diff_style`. */
  diffStyle?: DiffStyle;
  /** `tui.text_width`: columns prose wraps at (0: the whole width; default 100). */
  textWidth?: number;
  /** Dim words at the right end of a code block's header (`click to copy`, or `/copy` without the mouse). */
  copyHint?: string;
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

/** `HH:MM`, local time. */
export const clockTime = (t: number) => {
  const d = new Date(t);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
};

/** The user's line (after its time, with `at`), then one `📎 src/app.ts (312 lines)` line per `@file` attached to it. */
function userLines(text: string, attachments: string[], g: Glyphs, at?: number): Line[] {
  const stamp = at === undefined ? [] : [seg(`${clockTime(at)} `, { dim: true })];
  return [
    ...text.split("\n").map((l, i) => [...(i === 0 ? [...stamp, seg(`${g.marker} `, { role: "accent", bold: true })] : [seg("  ")]), seg(clean(l), { role: "user", bold: true })]),
    ...attachments.map((a) => [seg(`  ${g.attachment} ${clean(a)}`, { dim: true })]),
  ];
}

/**
 * `focus.row` is set to the raw line index of the focused block's first line; `pending.value` to
 * true when a code block is drawn before its highlighting is ready.
 */
/** Assistant text is indented two columns, level with the user's text after its `>`. */
const GUTTER = 2;

function assistantLines(id: string, m: Message, width: number, view: TranscriptView, g: Glyphs, focus: { row: number }, pending: { value: boolean }, codes: CodeBlock[]): Line[] {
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
      if (focused) focus.row = out.length;
      const open = isOpen(key, true, view);
      const style = { role: "thinking", dim: true, italic: true } as const;
      out.push([seg(`${open ? g.expanded : g.collapsed} `, style), seg("Thinking", { ...style, ...(focused ? { inverse: true } : {}) })]);
      if (open) out.push(...p.text.trim().split("\n").map((l) => [seg("  "), seg(clean(l), style)]));
    } else if (p.type === "text") {
      if (!p.text.trim()) return;
      block("text");
      const md = markdownLines(p.text, g, { width: width - GUTTER, pending, codes, blockPrefix: `${key}:`, ...(view.copyHint ? { copyHint: view.copyHint } : {}), ...(view.textWidth !== undefined ? { textWidth: view.textWidth } : {}) });
      out.push(...md.map((l) => (l.length ? [seg(" ".repeat(GUTTER)), ...l.map((s) => (s.role || s.dim ? s : { ...s, role: "assistant" as const }))] : l)));
    } else if (p.type === "tool_call") {
      block("tool");
      if (focused) focus.row = out.length;
      const elapsed = view.elapsed?.get(p.id);
      out.push(
        ...toolLines(p, isOpen(key, false, view), width, g, {
          ...(elapsed !== undefined ? { elapsed } : {}),
          frame: view.frame ?? 0,
          focused,
          pending,
          ...(view.diffStyle ? { diffStyle: view.diffStyle } : {}),
        }),
      );
    }
  });
  if (m.meta?.error) out.push([seg("Error:", { role: "error", bold: true, marker: true }), seg(` ${m.meta.error}`, { role: "error" })]);
  return out;
}

const TONE = { info: { dim: true }, warn: { role: "warning" }, error: { role: "error" } } as const;

/** What of `view` an entry's lines depend on (its cache key besides width and glyphs). */
function viewSig(e: Entry, view: TranscriptView): string {
  if (e.kind !== "assistant") return "";
  let s = `${view.thinking}|${view.diffStyle ?? ""}|${view.textWidth ?? ""}|${view.copyHint ?? ""}`;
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

interface Drawn {
  lines: Line[];
  /** The focused block's first row in `lines`, or -1. */
  focusRow: number;
  /** The code blocks in `lines`, by the id their rows carry (`Seg.block`). */
  codes: CodeBlock[];
}

/** `hl`: the highlight version the lines were drawn at, when a code block in them was still plain. */
const cache = new WeakMap<Entry, Drawn & { width: number; sig: string; g: Glyphs; hl?: number }>();

function drawEntry(e: Entry, width: number, view: TranscriptView, g: Glyphs): Drawn {
  const sig = viewSig(e, view);
  const hit = cache.get(e);
  if (hit && hit.width === width && hit.sig === sig && hit.g === g && (hit.hl === undefined || hit.hl === highlightVersion())) return hit;
  const focus = { row: -1 };
  const pending = { value: false };
  const codes: CodeBlock[] = [];
  const hl = highlightVersion();
  const raw =
    e.kind === "user"
      ? userLines(e.text, e.attachments ?? [], g, e.at)
      : e.kind === "assistant"
        ? assistantLines(e.id, e.msg, width, view, g, focus, pending, codes)
        : e.kind === "stopped"
          ? [[seg(`${g.denied} Stopped`, { dim: true })]]
          : e.text.split("\n").map((l, i) => [...(i === 0 && e.tone && e.tone !== "info" ? [statusMark(e.tone, g)] : []), seg(clean(l), TONE[e.tone ?? "info"])]);
  const lines: Line[] = [];
  let focusRow = -1;
  raw.forEach((l, i) => {
    if (i === focus.row) focusRow = lines.length;
    lines.push(...wrapLine(l, width, e.kind === "user" ? 2 : 0));
  });
  if (raw.length) lines.push([]);
  const drawn = { lines, focusRow, codes };
  cache.set(e, { ...drawn, width, sig, g, ...(pending.value ? { hl } : {}) });
  return drawn;
}

/** One entry's wrapped lines, followed by a blank line. */
export function entryLines(e: Entry, width: number, view: TranscriptView = DEFAULT_VIEW, g: Glyphs = GLYPHS.fancy): Line[] {
  return drawEntry(e, width, view, g).lines;
}

/** The transcript's lines, the row of the focused block's first line (-1: none), and its code blocks. */
export function transcriptLines(entries: Entry[], width: number, view: TranscriptView = DEFAULT_VIEW, g: Glyphs = GLYPHS.fancy): Drawn {
  const lines: Line[] = [];
  const codes: CodeBlock[] = [];
  let focusRow = -1;
  for (const e of entries) {
    const d = drawEntry(e, width, view, g);
    if (d.focusRow >= 0) focusRow = lines.length + d.focusRow;
    for (const l of d.lines) lines.push(l);
    for (const c of d.codes) codes.push(c);
  }
  return { lines, focusRow, codes };
}

/** First row shown: `top` when scrolled up, else the bottom page. */
export function firstRow(total: number, height: number, top: number | null): number {
  const bottom = Math.max(0, total - height);
  return top === null ? bottom : Math.max(0, Math.min(top, bottom));
}

/**
 * The code block under a click: `x`/`y` are the 1-based screen column and row of the press;
 * `rowOffset` is the screen row of the transcript's first row, `inset` its columns of padding on
 * each side (the box is `width` wide inside them). A row of a block (its header, any wrapped row of
 * its code, its bottom edge) gives the block's id; anything else, or outside the view, undefined.
 */
export function blockAt(
  lines: Line[],
  view: { height: number; top: number | null; width: number; rowOffset: number; inset: number },
  x: number,
  y: number,
): string | undefined {
  const r = y - view.rowOffset;
  if (r < 0 || r >= view.height) return undefined;
  if (x <= view.inset || x > view.inset + view.width) return undefined;
  const line = lines[firstRow(lines.length, view.height, view.top) + r];
  return line?.find((s) => s.block !== undefined)?.block;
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
