// Colours and glyphs. The brand accent is used only on the brand word, the prompt marker and the
// permission prompt border; everything else uses the terminal's own named colours (16-colour safe,
// so light and dark themes and legacy conhost all work). Glyphs are ones conhost's default fonts
// (Consolas, Lucida Console) carry: no check marks or exotic box pieces.

export const ACCENT = "#FF1744";

export const GLYPH = {
  bullet: "●",
  rule: "─",
  minus: "−",
  ellipsis: "…",
  item: "•",
  prompt: ">",
  /** An `@file` attachment line in the transcript. */
  attachment: "📎",
} as const;

export const COLOR = {
  added: "green",
  removed: "red",
  hunk: "cyan",
  code: "cyan",
  error: "red",
  warn: "yellow",
} as const;
