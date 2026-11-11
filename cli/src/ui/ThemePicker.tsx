// `/theme`: the themes on offer. Up/Down move and preview each one live (the whole screen redraws
// in it), Enter keeps it (saved to the global settings file), Esc goes back to the theme from
// before. Enter counts only as a key of its own, never at the end of pasted text.

import { Box } from "ink";
import { useEffect, useState } from "react";
import { useKeys } from "./keys";
import { StyledLine, clean, seg, truncate, type Line } from "./lines";
import { useGlyphs } from "./theme";

export interface ThemePickerProps {
  /** Theme names, in order. */
  themes: string[];
  /** The theme in effect when the picker opened. */
  current: string;
  width: number;
  maxRows?: number;
  /** The highlighted theme changed: draw the screen in it. */
  onPreview(name: string): void;
  onPick(name: string): void;
  /** Esc: back to `current`. */
  onCancel(): void;
  onRows?(rows: number): void;
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

export function ThemePicker({ themes, current, width, maxRows = 10, onPreview, onPick, onCancel, onRows }: ThemePickerProps) {
  const g = useGlyphs();
  const [sel, setSel] = useState(() => Math.max(0, themes.findIndex((t) => same(t, current))));

  const move = (to: number) => {
    const next = Math.max(0, Math.min(themes.length - 1, to));
    if (next === sel) return;
    setSel(next);
    onPreview(themes[next]);
  };

  useKeys((k, { alone }) => {
    if (k.kind === "escape") onCancel();
    else if (k.kind === "up") move(sel - 1);
    else if (k.kind === "down" || k.kind === "tab") move(sel + 1);
    else if (k.kind === "pageup") move(sel - maxRows);
    else if (k.kind === "pagedown") move(sel + maxRows);
    else if (k.kind === "enter" && alone && themes[sel]) onPick(themes[sel]);
  });

  const first = Math.max(0, Math.min(sel - Math.floor(maxRows / 2), themes.length - maxRows));
  const room = Math.max(10, width - 14);
  const lines: Line[] = [
    [seg("Choose a theme", { bold: true }), seg("  Up/Down preview · Enter keep · Esc cancel", { dim: true })],
    ...themes.slice(first, first + maxRows).map((t, i) => {
      const on = first + i === sel;
      return [
        seg(on ? `${g.marker} ` : "  ", { bold: true }),
        seg(truncate(clean(t), room, g.ellipsis), on ? { bold: true, role: "accent" } : {}),
        ...(same(t, current) ? [seg("  (current)", { dim: true })] : []),
      ];
    }),
  ];

  useEffect(() => {
    onRows?.(lines.length);
  }, [lines.length, onRows]);

  return (
    <Box flexDirection="column" width={width}>
      {lines.map((l, i) => (
        <StyledLine key={i} line={l} />
      ))}
    </Box>
  );
}
