// The command list that opens while the input holds just `/` and a name: built-in and custom
// commands that match, names first, then descriptions, with their descriptions. Up/Down move,
// Tab completes the name (so arguments can follow), Enter runs, Esc closes. Names and
// descriptions can come from a cloned repo's command files, so control characters are removed.

import { Box } from "ink";
import { useEffect, useState } from "react";
import type { CommandDef } from "../commands/registry";
import { useKeys, type KeyInfo } from "./keys";
import { StyledLine, clean, seg, textWidth, truncate, type Line } from "./lines";
import { useGlyphs } from "./theme";

/** Most commands listed at once. */
export const PALETTE_ROWS = 8;
/** Descriptions are searched from this many letters on (shorter ones match too much: "he" in "the"). */
const DESCRIPTION_MIN = 3;

function subsequence(q: string, s: string): boolean {
  let i = 0;
  for (const ch of s) if (ch === q[i]) i++;
  return i === q.length;
}

/** The commands matching `query` (without the slash): names (prefix, then anywhere, then fuzzy), then descriptions. */
export function filterCommands(query: string, commands: CommandDef[]): CommandDef[] {
  const q = query.trim().toLowerCase();
  if (!q) return commands.slice();
  const scored: Array<{ c: CommandDef; score: number; i: number }> = [];
  commands.forEach((c, i) => {
    const name = c.name.toLowerCase();
    const inDescription = q.length >= DESCRIPTION_MIN && c.description.toLowerCase().includes(q);
    const score = name.startsWith(q) ? 0 : name.includes(q) ? 1 : subsequence(q, name) ? 2 : inDescription ? 3 : -1;
    if (score >= 0) scored.push({ c, score, i });
  });
  return scored.sort((a, b) => a.score - b.score || a.i - b.i).map((x) => x.c);
}

/** Rows the palette takes for these matches. */
export const paletteRows = (matches: number) => Math.min(PALETTE_ROWS, matches);

export interface CommandPaletteProps {
  /** What follows the `/`. */
  query: string;
  commands: CommandDef[];
  onPick(c: CommandDef): void;
  onCancel(): void;
  /** Tab: put the name in the input (default: same as onPick). */
  onComplete?(c: CommandDef): void;
  width?: number;
  /** Keys handled while true (default true). */
  active?: boolean;
  /**
   * The input owns Enter (it knows when an Enter may be part of a paste): it asks the palette
   * through this, and the palette then leaves Enter alone. Without it the palette handles Enter.
   */
  control?: { current: PaletteControl | null };
}

export interface PaletteControl {
  /**
   * Runs the highlighted command when Enter should: it was picked with Up/Down, or the typed name
   * starts it. Otherwise false (the text is submitted as typed: `/x` stays an unknown command).
   */
  enter(): boolean;
}

export function CommandPalette({ query, commands, onPick, onCancel, onComplete, width = 80, active = true, control }: CommandPaletteProps) {
  const g = useGlyphs();
  const shown = filterCommands(query, commands);
  const [sel, setSel] = useState({ at: 0, moved: false });
  useEffect(() => setSel({ at: 0, moved: false }), [query]);
  const at = Math.min(sel.at, Math.max(0, shown.length - 1));
  const q = query.trim().toLowerCase();
  const enter = (): boolean => {
    const c = shown[at];
    if (!c || !(sel.moved || (q && c.name.toLowerCase().startsWith(q)))) return false;
    onPick(c);
    return true;
  };
  if (control) control.current = { enter };
  useEffect(
    () => () => {
      if (control) control.current = null;
    },
    [control],
  );

  useKeys((k, info: KeyInfo) => {
    if (!shown.length) return;
    if (k.kind === "escape") onCancel();
    else if (k.kind === "up") setSel({ at: at > 0 ? at - 1 : shown.length - 1, moved: true });
    else if (k.kind === "down") setSel({ at: at < shown.length - 1 ? at + 1 : 0, moved: true });
    else if (k.kind === "tab") (onComplete ?? onPick)(shown[at]);
    else if (k.kind === "enter" && !control && info.alone) onPick(shown[at]);
  }, active);

  const rows = paletteRows(shown.length);
  const first = Math.max(0, Math.min(at - rows + 1, shown.length - rows));
  const nameWidth = Math.min(24, Math.max(6, ...shown.map((c) => textWidth(clean(c.name)) + 1)));
  const lines: Line[] = shown.slice(first, first + rows).map((c, i) => {
    const on = first + i === at;
    const name = truncate(`/${clean(c.name)}`, nameWidth, g.ellipsis);
    const room = Math.max(0, width - nameWidth - 6);
    const desc = room > 3 ? truncate(clean(c.description).replace(/\s+/g, " "), room, g.ellipsis) : "";
    return [
      seg(on ? `${g.marker} ` : "  ", { bold: true }),
      seg(name + " ".repeat(Math.max(0, nameWidth - textWidth(name))), on ? { bold: true } : {}),
      ...(desc ? [seg(`  ${desc}`, { dim: true })] : []),
    ];
  });

  return (
    <Box flexDirection="column" width={width}>
      {lines.map((l, i) => (
        <StyledLine key={i} line={l} />
      ))}
    </Box>
  );
}
