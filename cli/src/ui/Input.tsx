// The message box. Enter sends; Ctrl+J, Alt+Enter or a trailing `\` adds a line; a paste never
// sends. Enter that comes in the same chunk as text (or right after a multi-character chunk) waits
// PASTE_MS: if more text follows, it was a line break inside a paste that the terminal split.
// With `keybinds`, the submit key (whatever it is bound to) gets the same wait, and an Enter that
// isn't the submit key adds a line.

//
// With `commands`, text that is just `/` and a name opens the command palette below the box: while
// it lists anything, Up/Down/Tab/Esc go to it, and a real Enter keypress runs its highlighted
// command (submitted as `/name`) when the typed name starts it or it was picked with Up/Down;
// any other Enter, including one that may be part of a paste, is handled here as above.
//
// With `files`, an `@` at a word start (start of the text or after whitespace, so not in an
// email) opens the file picker for the word under the cursor: Up/Down/Tab/Esc go to it while it
// lists anything, Tab inserts the highlighted file, and a real Enter keypress inserts it unless it
// is already exactly what was typed. Esc closes only the picker.

import { Box } from "ink";
import { useCallback, useEffect, useReducer, useRef, useState } from "react";
import type { CommandDef } from "../commands/registry";
import type { HostClient } from "../host/client";
import { CommandPalette, filterCommands, paletteRows, type PaletteControl } from "./CommandPalette";
import { FilePicker, mentionText, type PickerControl } from "./FilePicker";
import { parseKey, type Keybinds } from "./keybinds";
import { useKeys, type Key } from "./keys";
import { StyledLine, charWidth, seg, type Line } from "./lines";
import { useGlyphs, type Glyphs } from "./theme";

const PASTE_MS = 30;

export interface InputProps {
  active: boolean;
  width: number;
  /** Called with the text on Enter; return false to keep the text in the box. */
  onSubmit(text: string): boolean | void;
  /** Most rows shown (the box scrolls to the cursor beyond that). */
  maxRows?: number;
  /** Told how many rows the box takes, for the layout. */
  onRows?(rows: number): void;
  placeholder?: string;
  /** The commands the palette offers (no palette without them). */
  commands?: CommandDef[];
  /** Told when the palette or the file picker opens and closes (it then has Esc and Tab). */
  onPalette?(open: boolean): void;
  /**
   * Up (-1) / Down (1) pressed while the box is empty and no palette or picker is open: they move
   * the transcript's focus instead of the cursor. Decided here, key by key, so a chunk like
   * "Backspace, Up" or "Enter, Up" is judged on the text as it is at that key.
   */
  onEmptyArrow?(dir: -1 | 1): void;
  /** The `@` file picker's source (no picker without it); `hidden`: what read rules hide. */
  files?: { root: string; host: Pick<HostClient, "invoke">; hidden?(abs: string): boolean };
  /** Settings `keybinds.submit` / `keybinds.newline` (default Enter / Ctrl+J), and `undo` for `onEmptyUndo`. */
  keybinds?: Pick<Keybinds, "submit" | "newline"> & Partial<Pick<Keybinds, "undo">>;
  /** The undo key (Ctrl+Z) pressed while the box is empty; with text in the box it does nothing here. */
  onEmptyUndo?(): void;
  /**
   * Text put into the box (an undone turn's message), once per `seq`. An empty box takes it as is;
   * text already typed is kept, with this on a new line after it.
   */
  fill?: { text: string; seq: number };
}

/** What follows the `/` when the text is just `/` and a (partial) command name. */
const paletteQuery = (text: string) => /^\/(\S*)$/.exec(text)?.[1];

/**
 * The `@` word under the cursor: it starts at the start of the text or after whitespace, and runs
 * to the next whitespace. `query` is what follows the `@` up to the cursor (an opening quote dropped).
 */
export function mentionAt(text: string, cursor: number): { start: number; end: number; query: string } | undefined {
  let start = cursor;
  while (start > 0 && !/\s/.test(text[start - 1])) start--;
  if (text[start] !== "@") return undefined;
  let end = cursor;
  while (end < text.length && !/\s/.test(text[end])) end++;
  return { start, end, query: text.slice(start + 1, cursor).replace(/^"/, "") };
}

interface Editor {
  text: string;
  cursor: number;
}

/** Start and end offsets of the line holding `pos`. */
function lineAt(text: string, pos: number): [number, number] {
  const start = text.lastIndexOf("\n", pos - 1) + 1;
  const nl = text.indexOf("\n", pos);
  return [start, nl < 0 ? text.length : nl];
}

export function edit(ed: Editor, k: Key): Editor {
  const { text, cursor } = ed;
  switch (k.kind) {
    case "text":
      return { text: text.slice(0, cursor) + k.text + text.slice(cursor), cursor: cursor + k.text.length };
    case "newline":
      return { text: text.slice(0, cursor) + "\n" + text.slice(cursor), cursor: cursor + 1 };
    case "backspace": {
      if (cursor === 0) return ed;
      const step = cursor >= 2 && /[\udc00-\udfff]/.test(text[cursor - 1]) ? 2 : 1;
      return { text: text.slice(0, cursor - step) + text.slice(cursor), cursor: cursor - step };
    }
    case "delete": {
      if (cursor >= text.length) return ed;
      const step = /[\ud800-\udbff]/.test(text[cursor]) ? 2 : 1;
      return { text: text.slice(0, cursor) + text.slice(cursor + step), cursor };
    }
    case "left":
      return { text, cursor: Math.max(0, cursor - (cursor >= 2 && /[\udc00-\udfff]/.test(text[cursor - 1]) ? 2 : 1)) };
    case "right":
      return { text, cursor: Math.min(text.length, cursor + (/[\ud800-\udbff]/.test(text[cursor] ?? "") ? 2 : 1)) };
    case "home":
      return { text, cursor: lineAt(text, cursor)[0] };
    case "end":
      return { text, cursor: lineAt(text, cursor)[1] };
    case "up":
    case "down": {
      const [start, end] = lineAt(text, cursor);
      const col = cursor - start;
      if (k.kind === "up") {
        if (start === 0) return { text, cursor: 0 };
        const [ps, pe] = lineAt(text, start - 1);
        return { text, cursor: Math.min(ps + col, pe) };
      }
      if (end === text.length) return { text, cursor: text.length };
      const [ns, ne] = lineAt(text, end + 1);
      return { text, cursor: Math.min(ns + col, ne) };
    }
    case "clearline": {
      const [start] = lineAt(text, cursor);
      return { text: text.slice(0, start) + text.slice(cursor), cursor: start };
    }
    default:
      return ed;
  }
}

/** The box's rows, wrapped to `width`, with the cursor shown as an inverse cell when `cursor`. */
function rows(ed: Editor, width: number, showCursor: boolean, g: Glyphs): { rows: Line[]; cursorRow: number } {
  const out: Line[] = [];
  let cursorRow = 0;
  const logical = ed.text.split("\n");
  let offset = 0;
  const avail = Math.max(4, width - 2);
  logical.forEach((ln, li) => {
    const prefix = li === 0 ? seg(`${g.marker} `, { role: "accent", bold: true }) : seg("  ");
    let row: Line = [prefix];
    let used = 0;
    const push = (s: string, cursorHere: boolean) => {
      const w = Math.max(1, charWidth(s.codePointAt(0) ?? 32));
      if (used + w > avail) {
        out.push(row);
        row = [seg("  ")];
        used = 0;
      }
      if (cursorHere) cursorRow = out.length;
      row.push(cursorHere ? seg(s, { inverse: true }) : seg(s));
      used += w;
    };
    const chars = Array.from(ln);
    let pos = offset;
    for (const ch of chars) {
      push(ch, showCursor && pos === ed.cursor);
      pos += ch.length;
    }
    if (showCursor && ed.cursor === offset + ln.length) push(" ", true);
    out.push(row);
    offset += ln.length + 1;
  });
  return { rows: out, cursorRow };
}

const DEFAULT_KEYS = { submit: parseKey("enter")!, newline: parseKey("ctrl+j")! };

export function Input({ active, width, onSubmit, maxRows = 8, onRows, placeholder, commands, onPalette, onEmptyArrow, files, keybinds, onEmptyUndo, fill }: InputProps) {
  const g = useGlyphs();
  const ed = useRef<Editor>({ text: "", cursor: 0 });
  const [, bump] = useReducer((x: number) => x + 1, 0);
  const pending = useRef<NodeJS.Timeout | undefined>(undefined);
  const lastChunk = useRef(0);
  const submitRef = useRef(onSubmit);
  submitRef.current = onSubmit;
  const keysRef = useRef<NonNullable<InputProps["keybinds"]>>(keybinds ?? DEFAULT_KEYS);
  keysRef.current = keybinds ?? DEFAULT_KEYS;
  const emptyArrow = useRef(onEmptyArrow);
  emptyArrow.current = onEmptyArrow;
  const emptyUndo = useRef(onEmptyUndo);
  emptyUndo.current = onEmptyUndo;

  const fillSeq = fill?.seq;
  useEffect(() => {
    if (!fill) return;
    const { text } = ed.current;
    const next = text === "" ? fill.text : `${text}\n${fill.text}`;
    ed.current = { text: next, cursor: next.length };
    bump();
    // Only a new `seq` fills the box.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fillSeq]);
  /** Esc closed the palette; it stays closed until the text stops starting with `/`. */
  const dismissed = useRef(false);
  const palette = useRef<PaletteControl | null>(null);

  useEffect(() => () => clearTimeout(pending.current), []);

  if (!ed.current.text.startsWith("/")) dismissed.current = false;
  const query = commands ? paletteQuery(ed.current.text) : undefined;
  const matches = query !== undefined && !dismissed.current ? filterCommands(query, commands!) : [];
  const paletteOpen = active && matches.length > 0;

  /** Esc closed the picker for the `@` word starting here; it opens again for another word. */
  const pickerDismissed = useRef<number | undefined>(undefined);
  const picker = useRef<PickerControl | null>(null);
  const [fileMatches, setFileMatches] = useState(0);
  const onFileMatches = useCallback((n: number) => setFileMatches(n), []);
  const mention = files && !paletteOpen ? mentionAt(ed.current.text, ed.current.cursor) : undefined;
  if (!mention) pickerDismissed.current = undefined;
  const pickerShown = active && !!mention && pickerDismissed.current !== mention.start;
  const pickerOpen = pickerShown && fileMatches > 0;

  const paletteRef = useRef(paletteOpen);
  paletteRef.current = paletteOpen || pickerOpen;
  const pickerRef = useRef(pickerOpen);
  pickerRef.current = pickerOpen;
  /** An Enter now may still be part of a paste (it waits, as in round 1). */
  const holdEnter = () => !!pending.current || Date.now() - lastChunk.current < PASTE_MS;

  useEffect(() => {
    onPalette?.(paletteOpen || pickerOpen);
  }, [paletteOpen, pickerOpen, onPalette]);

  /** Replaces the `@` word under the cursor with the picked path and a space. */
  const pickFile = (rel: string) => {
    const { text, cursor } = ed.current;
    const m = mentionAt(text, cursor);
    if (!m) return;
    const ins = mentionText(rel) + (/^\s/.test(text.slice(m.end)) ? "" : " ");
    ed.current = { text: text.slice(0, m.start) + ins + text.slice(m.end), cursor: m.start + ins.length + (/^\s/.test(text.slice(m.end)) ? 1 : 0) };
    bump();
  };

  const pickCommand = (c: CommandDef) => {
    const text = `/${c.name}`;
    ed.current = submitRef.current(text) !== false ? { text: "", cursor: 0 } : { text, cursor: text.length };
    bump();
  };

  const submit = () => {
    const { text, cursor } = ed.current;
    if (cursor === text.length && text.endsWith("\\")) {
      ed.current = { text: text.slice(0, -1) + "\n", cursor: text.length };
      return;
    }
    if (!text.trim()) return;
    if (submitRef.current(text) !== false) ed.current = { text: "", cursor: 0 };
  };

  /** A waiting Enter: as a line break (more text came) or sent now (another key came). */
  const settle = (asNewline: boolean) => {
    if (!pending.current) return;
    clearTimeout(pending.current);
    pending.current = undefined;
    if (asNewline) ed.current = edit(ed.current, { kind: "newline" });
    else submit();
  };

  useKeys((k, info) => {
    const now = Date.now();
    if (paletteRef.current) {
      // The palette's keys (it has its own handler).
      if (k.kind === "up" || k.kind === "down" || k.kind === "tab" || k.kind === "escape") return;
      const popup = pickerRef.current ? picker.current : palette.current;
      if (k.kind === "enter" && info.alone && !holdEnter() && popup?.enter()) return;
    }
    // The submit key (Enter unless rebound) sends; the newline key, Ctrl+J, Alt+Enter and an Enter
    // that isn't the submit key add a line.
    const kb = keysRef.current;
    // Undo only from an empty box (no Enter waiting either): with text there the key does nothing,
    // so it never throws away what is being typed.
    if (kb.undo?.matches(k) && emptyUndo.current && ed.current.text === "" && !pending.current) {
      emptyUndo.current();
      return;
    }
    const isSubmit = kb.submit.matches(k);
    const isNewline = !isSubmit && (kb.newline.matches(k) || k.kind === "newline" || k.kind === "enter");
    if (k.kind === "text") {
      settle(true);
      ed.current = edit(ed.current, k);
      if (k.text.length > 1 || k.paste) lastChunk.current = now;
    } else if (isSubmit) {
      settle(true);
      // Arrived with or right after a chunk of text: maybe a line break inside a paste, so wait.
      if ((k.kind === "enter" && k.trailing) || now - lastChunk.current < PASTE_MS) {
        pending.current = setTimeout(() => {
          pending.current = undefined;
          submit();
          bump();
        }, PASTE_MS);
      } else submit();
    } else if (isNewline || k.kind === "backspace") {
      settle(true);
      ed.current = edit(ed.current, isNewline ? { kind: "newline" } : k);
    } else {
      settle(false);
      if ((k.kind === "up" || k.kind === "down") && ed.current.text === "" && emptyArrow.current) emptyArrow.current(k.kind === "up" ? -1 : 1);
      else ed.current = edit(ed.current, k);
    }
    bump();
  }, active);

  const empty = ed.current.text === "";
  const view = empty && placeholder
    ? { rows: [[seg(`${g.marker} `, { role: "accent", bold: true }), ...(active ? [seg(" ", { inverse: true })] : []), seg(placeholder, { dim: true })]], cursorRow: 0 }
    : rows(ed.current, width, active, g);
  const first = Math.max(0, Math.min(view.cursorRow - maxRows + 1, view.rows.length - maxRows));
  const shown = view.rows.slice(first, first + maxRows);
  const total = shown.length + (paletteOpen ? paletteRows(matches.length) : 0) + (pickerOpen ? fileMatches : 0);

  useEffect(() => {
    onRows?.(total);
  }, [total, onRows]);

  return (
    <Box flexDirection="column" width={width}>
      {shown.map((r, i) => (
        <StyledLine key={i} line={r} />
      ))}
      {paletteOpen && (
        <CommandPalette
          query={query ?? ""}
          commands={commands!}
          width={width}
          control={palette}
          onPick={pickCommand}
          onComplete={(c) => {
            const text = `/${c.name} `;
            ed.current = { text, cursor: text.length };
            bump();
          }}
          onCancel={() => {
            dismissed.current = true;
            bump();
          }}
        />
      )}
      {pickerShown && files && (
        <FilePicker
          query={mention!.query}
          root={files.root}
          host={files.host}
          {...(files.hidden ? { hidden: files.hidden } : {})}
          width={width}
          active={pickerOpen}
          control={picker}
          onMatches={onFileMatches}
          onPick={pickFile}
          onCancel={() => {
            pickerDismissed.current = mention!.start;
            bump();
          }}
        />
      )}
    </Box>
  );
}
