// The symbols the screen draws, with a plain-ASCII set for consoles whose font lacks them (legacy
// conhost with a raster font shows "?" or a box for most of the fancy ones).

import { isConhost } from "./color";

export interface Glyphs {
  /** The brand mark, and an agent running sub-work. */
  brand: string;
  /** A tool line. */
  bullet: string;
  ok: string;
  fail: string;
  /** Denied or skipped. */
  denied: string;
  /** A folded block that opens. */
  collapsed: string;
  /** An open block. */
  expanded: string;
  /** The prompt marker. */
  prompt: string;
  /** Leads a warning line (plain `!` in both sets). */
  warn: string;
  /** An `@file` attachment line in the transcript. */
  attachment: string;
  /** Round 1's: horizontal rules, the minus in `+3 −1`, "still going", list items. */
  rule: string;
  minus: string;
  ellipsis: string;
  item: string;
  /** Round 1's prompt and selection marker (plain `>` in both sets). */
  marker: string;
  /** Box and table lines: a vertical bar, a code box's top and bottom corners, a table's crossing. */
  vbar: string;
  boxTop: string;
  boxBottom: string;
  cross: string;
  /** Markdown task list items. */
  taskOpen: string;
  taskDone: string;
  /** Up and down, in key hints. */
  up: string;
  down: string;
}

const fancy: Glyphs = {
  brand: "◆",
  bullet: "●",
  ok: "✓",
  fail: "✗",
  denied: "⊘",
  collapsed: "▸",
  expanded: "▾",
  prompt: "❯",
  warn: "!",
  attachment: "📎",
  rule: "─",
  minus: "−",
  ellipsis: "…",
  item: "•",
  marker: ">",
  vbar: "│",
  boxTop: "┌",
  boxBottom: "└",
  cross: "┼",
  taskOpen: "☐",
  taskDone: "☑",
  up: "↑",
  down: "↓",
};

const ascii: Glyphs = {
  brand: "*",
  bullet: "*",
  ok: "+",
  fail: "x",
  denied: "-",
  collapsed: ">",
  expanded: "v",
  prompt: ">",
  warn: "!",
  attachment: "+",
  rule: "-",
  minus: "-",
  ellipsis: "...",
  item: "*",
  marker: ">",
  vbar: "|",
  boxTop: "+",
  boxBottom: "+",
  cross: "+",
  taskOpen: "[ ]",
  taskDone: "[x]",
  up: "^",
  down: "v",
};

export const GLYPHS = { fancy, ascii } as const;

export const glyphs = (asciiOnly: boolean): Glyphs => (asciiOnly ? ascii : fancy);

/**
 * Whether to draw ASCII only. `tui.ascii` decides when set (true or false); unset means automatic:
 * ASCII in any Windows console window (conhost: no `WT_SESSION`), since conhost has no font
 * fallback and its usual fonts (Consolas, Lucida Console, raster) lack ◆ ✓ ✗ ⊘ ▸ ❯ 📎. Node can't
 * ask the console for its font (GetCurrentConsoleFontEx), so `tui.ascii: false` is the way back to
 * the fancy set for a console with a font that has them.
 */
export function wantAsciiGlyphs(setting: boolean | undefined, env: NodeJS.ProcessEnv = process.env, platform = process.platform): boolean {
  if (setting !== undefined) return setting;
  return isConhost(env, platform);
}
