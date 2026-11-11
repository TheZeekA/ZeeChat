// The "still running" mark on a tool line, and the ticker that moves it. The ticker runs only while
// something needs it (a shell command running), so an idle screen never re-renders on its own.

import { useEffect, useState } from "react";
import { GLYPHS, type Glyphs } from "./theme";

export const SPINNER_FRAMES = {
  fancy: ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"],
  ascii: ["|", "/", "-", "\\"],
} as const;

/** Frame `n` of the spinner for the glyph set (ASCII consoles get `| / - \`). */
export function spinnerFrame(n: number, g: Glyphs): string {
  const frames = g === GLYPHS.ascii ? SPINNER_FRAMES.ascii : SPINNER_FRAMES.fancy;
  return frames[((n % frames.length) + frames.length) % frames.length];
}

/** A counter that goes up every `ms` while `active`; it stops (and stays put) when not. */
export function useTicker(active: boolean, ms = 1000): number {
  const [n, setN] = useState(0);
  useEffect(() => {
    if (!active) return;
    const t = setInterval(() => setN((x) => x + 1), ms);
    return () => clearInterval(t);
  }, [active, ms]);
  return n;
}
