// The trust screen (spec "Trust"): shown before anything starts when a project's settings can run
// programs. Lists those parts (or, for a folder trusted before, only what changed) and offers
// Trust, Use safe settings only (the default) and Show the file. Keys follow PermissionPrompt's
// rules: nothing counts for PROMPT_GUARD_MS after it appears, Enter only as a key of its own (not
// an auto-repeat), a digit only moves the selection, and any other typing or pasting puts it back
// on Use safe settings only and makes Enter answer nothing (with a hint) until Up/Down moves the
// selection (rulings R17, R18; digits and Tab meanwhile count as typing). Ctrl+C cancels at once.

import { Box } from "ink";
import { useEffect, useState } from "react";
import type { RiskyPart } from "../trust/risky";
import { createHeldEnterFilter, isTyping, typedHint, useKeys } from "./keys";
import { PROMPT_GUARD_MS } from "./PermissionPrompt";
import { StyledLine, clean, seg, wrapLines, type Line } from "./lines";
import { useGlyphs, useTheme } from "./theme";

export type TrustChoice = "trust" | "safe" | "show";

export interface TrustScreenProps {
  parts: RiskyPart[];
  /** Set when the folder was trusted before: the parts that are new or different since. */
  changed?: RiskyPart[];
  /** A folder zeechat has not been used in, with no risky settings: asks only whether to work here. */
  firstVisit?: boolean;
  file: string;
  /** For "show", may answer whether the editor started (true/false); the screen says so. */
  onChoice(c: TrustChoice): void | boolean | Promise<boolean | void>;
  onCancel?(): void;
  width?: number;
  guardMs?: number;
  /** Told how many rows the screen takes (inside the app, for the layout). */
  onRows?(rows: number): void;
  /**
   * The most rows the screen may take, border included (the console's height). A long list of parts
   * is cut to fit, ending "… and N more (Show the file)", so the heading and the choices always show.
   */
  maxRows?: number;
}

const OPTIONS: Array<{ value: TrustChoice; label: string }> = [
  { value: "trust", label: "Trust" },
  { value: "safe", label: "Use safe settings only" },
  { value: "show", label: "Show the file" },
];
const DEFAULT = 1;
/** The first visit to a folder with nothing risky in it: just Yes or No (No, the default, is onCancel). */
const FIRST_OPTIONS: Array<{ value: TrustChoice | "no"; label: string }> = [
  { value: "trust", label: "Yes, trust this folder" },
  { value: "no", label: "No, exit" },
];

export function TrustScreen({ parts, changed, firstVisit, file, onChoice, onCancel, width = 80, guardMs = PROMPT_GUARD_MS, onRows, maxRows }: TrustScreenProps) {
  const g = useGlyphs();
  const theme = useTheme();
  const [sel, setSel] = useState(DEFAULT);
  // Typed at: Enter does nothing until Up/Down moves the selection (ruling R18).
  const [typed, setTyped] = useState(false);
  const move = (next: number | ((s: number) => number)) => {
    setTyped(false);
    setSel(next);
  };
  const [opened, setOpened] = useState<boolean | undefined>(undefined);
  const [shownAt] = useState(() => Date.now());

  const options: Array<{ value: TrustChoice | "no"; label: string }> = firstVisit ? FIRST_OPTIONS : OPTIONS;
  const choose = (c: TrustChoice | "no") => {
    if (c === "no") return onCancel?.();
    const r = onChoice(c);
    if (c === "show") void Promise.resolve(r).then((ok) => setOpened(ok !== false), () => setOpened(false));
  };

  const [heldEnter] = useState(() => createHeldEnterFilter());

  useKeys((k, { alone }) => {
    if (k.kind === "ctrlc" || (firstVisit && k.kind === "escape")) return onCancel?.();
    const now = Date.now();
    const inGuard = now - shownAt < guardMs;
    // An Enter inside the guard time is ignored, and so is its auto-repeat if the key stays down.
    if (k.kind === "enter" && heldEnter(now, inGuard)) return;
    if (inGuard) return;
    // Typing (anything but a lone digit) means the keys were meant for a message: back to the safe
    // choice, so the Enter that ends "1. fix the build" can't trust the folder. Once typed, a digit
    // or Tab is more typing ("step 1" must not pick Trust); only Up/Down end it (ruling R18).
    if (isTyping(k, alone, typed)) {
      setSel(DEFAULT);
      setTyped(true);
      return;
    }
    if (k.kind === "enter" && !alone) return;
    if (k.kind === "up") move((s) => (s + options.length - 1) % options.length);
    else if (k.kind === "down" || k.kind === "tab") move((s) => (s + 1) % options.length);
    else if (k.kind === "enter") {
      if (!typed) choose(options[sel].value);
    }
    // A digit only moves the selection; answering always takes a lone Enter (ruling R16), so
    // type-ahead like "1. fix the build" can never trust a folder.
    else if (k.kind === "text" && alone && /^[1-9]$/.test(k.text) && Number(k.text) <= options.length) move(Number(k.text) - 1);
  });

  const isChanged = changed !== undefined && changed.length > 0;
  const shown = isChanged ? changed : parts;
  const inner = Math.max(10, width - 4);
  /** The screen's lines with the first `count` parts listed (the rest summed up in one line). */
  const build = (count: number): Line[] => {
    if (firstVisit) {
      const first: Line[] = [
        [seg("Do you trust the files in this folder?", { bold: true })],
        [],
        [seg(clean(file))],
        [],
        [seg("ZeeChat will read files here, and can edit them and run commands after asking you.", { dim: true })],
        [],
      ];
      options.forEach((o, i) => {
        const on = i === sel;
        first.push([seg(on ? `${g.marker} ` : "  ", { bold: true }), seg(`${i + 1}. ${o.label}`, on ? { bold: true } : {})]);
      });
      if (typed) first.push([seg(typedHint(g), { role: "warning" })]);
      return first;
    }
    const lines: Line[] = [
      [seg(isChanged ? "ZeeChat settings that can run programs changed since you trusted this folder:" : "This folder has ZeeChat settings that can run programs:", { bold: true })],
      [],
      ...shown.slice(0, count).map((p) => [seg(`  ${g.item} ${clean(p.label)}`)]),
    ];
    if (count < shown.length) lines.push([seg(`  … and ${shown.length - count} more (Show the file)`, { dim: true })]);
    if (isChanged && parts.length > shown.length) lines.push([seg(`  (${parts.length - shown.length} already trusted)`, { dim: true })]);
    lines.push([], [seg("From ", { dim: true }), seg(clean(file))]);
    if (opened === true) lines.push([seg(`Opened ${clean(file)} in your editor.`, { dim: true })]);
    if (opened === false) lines.push([seg(`Couldn't open an editor; open ${clean(file)} yourself.`, { dim: true })]);
    lines.push([], [seg("Trust this folder?", { bold: true })]);
    OPTIONS.forEach((o, i) => {
      const on = i === sel;
      lines.push([seg(on ? `${g.marker} ` : "  ", { bold: true }), seg(`${i + 1}. ${o.label}`, on ? { bold: true } : {})]);
    });
    if (typed) lines.push([seg(typedHint(g), { role: "warning" })]);
    return lines;
  };

  // Two rows for the border. Too tall for the console: fewer parts (at least one), the rest counted.
  let wrapped = wrapLines(build(shown.length), inner);
  if (maxRows !== undefined) {
    for (let count = shown.length - 1; count >= 1 && wrapped.length + 2 > maxRows; count--) wrapped = wrapLines(build(count), inner);
  }
  // Two more for the border.
  useEffect(() => {
    onRows?.(wrapped.length + 2);
  }, [wrapped.length, onRows]);

  return (
    <Box flexDirection="column" borderStyle="single" borderColor={theme("accent")} paddingX={1} width={width}>
      {wrapped.map((l, i) => (
        <StyledLine key={i} line={l} />
      ))}
    </Box>
  );
}
