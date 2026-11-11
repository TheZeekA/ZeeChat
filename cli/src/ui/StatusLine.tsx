// The "working" line under the transcript while a reply runs: `⠹ Pondering… 12s · Esc to stop`.
// The spinner turns, the word changes every few seconds, and the elapsed time counts up. The ticker
// lives here (so only this component re-renders on its own), runs only while the line is shown, and
// is cleared on unmount. `tui.status_words: false` shows the old static text and starts no timer.

import { useRef } from "react";
import { Box, Text } from "ink";
import { Muted, clean, truncate } from "./lines";
import { spinnerFrame, useTicker } from "./Spinner";
import { GLYPHS, useGlyphs, useTheme } from "./theme";
import type { LiveState } from "../../../src/engine/runner";

/** ZeeChat's own list of friendly verbs. */
export const STATUS_WORDS: readonly string[] = [
  "Winnowing", "Tinkering", "Untangling", "Plotting", "Collating", "Sleuthing", "Weaving", "Sifting",
  "Calibrating", "Burnishing", "Rummaging", "Polishing", "Assembling", "Cross-checking", "Charting", "Refining",
  "Sketching", "Tuning", "Unravelling", "Distilling", "Composing", "Kneading", "Surveying", "Juggling",
  "Whittling", "Threading", "Mapping", "Gathering", "Stitching", "Shaping", "Tracing", "Sorting",
  "Piecing together", "Connecting the dots", "Warming up", "Lining up", "Fitting pieces", "Folding", "Deciphering", "Aligning",
];

export const WORD_MS = 4000;
export const SPINNER_MS = 150;
export const SPINNER_MS_ASCII = 250;
const MAX_WORD = 40;

/** `tui.status_words` as a list of words: custom ones cleaned, or the default list. */
export function statusWordList(setting: boolean | readonly string[] | undefined): readonly string[] {
  if (!Array.isArray(setting)) return STATUS_WORDS;
  const words = (setting as readonly string[])
    .filter((w): w is string => typeof w === "string")
    .map((w) => clean(w).replace(/[‪-‮⁦-⁩]/g, "").replace(/\s+/g, " ").trim())
    .map((w) => Array.from(w).slice(0, MAX_WORD).join("").trimEnd())
    .filter((w) => w.length > 0);
  return words.length ? words : STATUS_WORDS;
}

/** A random word that is not `prev` (unless the list has only that one). */
export function pickWord(words: readonly string[], prev?: string, rand: () => number = Math.random): string {
  const pool = words.length > 1 ? words.filter((w) => w !== prev) : words;
  return pool[Math.min(pool.length - 1, Math.floor(rand() * pool.length))];
}

/** `12s`, or `1m 05s` from a minute on. */
export function elapsedText(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`;
}

export function StatusLine({
  live,
  stopKey = "Esc",
  words = true,
  startedAt,
  width,
}: {
  live?: LiveState | undefined;
  stopKey?: string;
  /** `tui.status_words`. */
  words?: boolean | readonly string[];
  /** When the turn began (default: when this line first shows). */
  startedAt?: number;
  width?: number;
}) {
  const g = useGlyphs();
  const theme = useTheme();
  const animated = words !== false;
  const ascii = g === GLYPHS.ascii;
  const frame = useTicker(animated, ascii ? SPINNER_MS_ASCII : SPINNER_MS);
  const list = useRef<{ key: unknown; words: readonly string[] }>({ key: undefined, words: STATUS_WORDS });
  if (list.current.key !== words) list.current = { key: words, words: statusWordList(words) };
  const now = Date.now();
  const start = useRef(startedAt ?? now);
  const word = useRef<{ text: string; at: number } | undefined>(undefined);
  const p = live?.progress;
  const reading = p && p.total > 0 ? `Reading the prompt ${Math.floor((p.processed / p.total) * 100)}%` : undefined;

  if (!animated) {
    const text = `${reading ?? `Working${g.ellipsis}`}  ${stopKey} to stop`;
    return <Muted wrap="truncate">{width ? truncate(text, width) : text}</Muted>;
  }
  if (!word.current || list.current.words.indexOf(word.current.text) < 0 || now - word.current.at >= WORD_MS) {
    word.current = { text: pickWord(list.current.words, word.current?.text), at: now };
  }
  const mark = spinnerFrame(frame, g);
  const label = reading ?? `${word.current.text}${g.ellipsis}`;
  const rest = `${reading ? " ·" : ""} ${elapsedText(now - start.current)} · ${stopKey} to stop`;
  return (
    <Box width={width}>
      <Text wrap="truncate">
        <Muted>{mark} </Muted>
        <Text color={theme("accent")}>{label}</Text>
        <Muted>{rest}</Muted>
      </Text>
    </Box>
  );
}
