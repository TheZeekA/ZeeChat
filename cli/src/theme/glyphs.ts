// The symbols the screen draws, with a plain-ASCII set for consoles whose font lacks them (legacy
// conhost with a raster font shows "?" or a box for most of the fancy ones).

import { windowsBuild } from "./color";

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
  /** The prompt marker. */
  prompt: string;
  /** An `@file` attachment line in the transcript. */
  attachment: string;
  /** Round 1's: horizontal rules, the minus in `+3 −1`, "still going", list items. */
  rule: string;
  minus: string;
  ellipsis: string;
  item: string;
  /** Round 1's prompt and selection marker (plain `>` in both sets). */
  marker: string;
}

const fancy: Glyphs = {
  brand: "◆",
  bullet: "●",
  ok: "✓",
  fail: "✗",
  denied: "⊘",
  collapsed: "▸",
  prompt: "❯",
  attachment: "📎",
  rule: "─",
  minus: "−",
  ellipsis: "…",
  item: "•",
  marker: ">",
};

const ascii: Glyphs = {
  brand: "*",
  bullet: "*",
  ok: "+",
  fail: "x",
  denied: "-",
  collapsed: ">",
  prompt: ">",
  attachment: "+",
  rule: "-",
  minus: "-",
  ellipsis: "...",
  item: "*",
  marker: ">",
};

export const GLYPHS = { fancy, ascii } as const;

export const glyphs = (asciiOnly: boolean): Glyphs => (asciiOnly ? ascii : fancy);

/** Windows 10 1809: the first conhost whose default font set covers the fancy glyphs. */
const MODERN_CONHOST_BUILD = 17763;

/**
 * Whether to draw ASCII only: `tui.ascii` when set; otherwise in a legacy console (Windows before
 * 10 1809, not Windows Terminal), where raster fonts are likely. Node can't ask the console for its
 * font (GetCurrentConsoleFontEx), so this is a heuristic and `tui.ascii` is the override.
 */
export function wantAsciiGlyphs(setting: boolean | undefined, env: NodeJS.ProcessEnv = process.env, platform = process.platform, release?: string): boolean {
  if (setting !== undefined) return setting;
  if (platform !== "win32" || env.WT_SESSION) return false;
  const build = windowsBuild(release, platform);
  return build !== undefined && build < MODERN_CONHOST_BUILD;
}
