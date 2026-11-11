// A permission request from the Gate, shown in place of the input until answered: the title, the
// diff / command / path / arguments, and the options the Gate offers (plus "Deny and tell it why"
// when denying is offered). Up/Down or the option's number move the selection; a lone Enter
// answers. Typing anything else puts the selection back on the default and makes Enter answer
// nothing (with a hint) until Up/Down moves the selection; meanwhile digits and Tab count as
// typing (rulings R17, R18; see PROMPT_GUARD_MS for which keys count).
//
// The detail is wrapped first and then fitted to the rows the prompt has (`maxRows`). When it does
// not fit, PgUp/PgDn scroll it, and until its last line has been on screen only the deny options
// are offered (Deny first): nothing can be allowed unseen. When the allow options appear the
// selection stays on Deny; they are picked with the arrows or their number.

import { Box } from "ink";
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { highlightVersion, langForPath, onHighlighted } from "./highlight";
import type { PromptAnswer, PromptChoice, PromptRequest } from "../permissions/types";
import { addedLines, diffLines } from "./Diff";
import { createHeldEnterFilter, isTyping, typedHint, useKeys } from "./keys";
import { StyledLine, clean, seg, wrapLines, type Line } from "./lines";
import { useGlyphs, useTheme } from "./theme";

export interface PermissionPromptProps {
  request: PromptRequest;
  width: number;
  onAnswer(a: PromptAnswer): void;
  /** Most rows the whole prompt may take, border included; a longer detail scrolls. */
  maxRows?: number;
  onRows?(rows: number): void;
  /** Keys are ignored this long after the prompt appears (default PROMPT_GUARD_MS). */
  guardMs?: number;
}

/**
 * How long a new prompt ignores every key, so an Enter or digit typed for the message box just as
 * the prompt appears cannot approve anything. Input that arrived before it appeared never reaches
 * it (it listens from mount on).
 */
export const PROMPT_GUARD_MS = 400;

type Choice = { value: PromptChoice | "reason"; label: string };

function choices(req: PromptRequest): Choice[] {
  const list: Choice[] = [...req.options];
  if (req.options.some((o) => o.value === "deny")) list.push({ value: "reason", label: "Deny and tell it why" });
  return list;
}

/** Options that let something happen (an undo's "Restore anyway" too); the rest keep things as they are. */
const isAllow = (c: Choice) => c.value !== "deny" && c.value !== "reason" && c.value !== "skip" && c.value !== "cancel";

const looksLikeDiff = (s: string) => /^(Index: |={10,}|--- |@@ )/m.test(s);

/** The whole detail, uncut (a diff already wrapped to `width`, under its line numbers). */
function detailLines(req: PromptRequest, width: number): Line[] {
  if (req.kind === "edit" || req.kind === "undo") {
    const lang = langForPath(req.path);
    const opts = { width, ...(lang ? { lang } : {}) };
    return looksLikeDiff(req.detail) ? diffLines(req.detail, Infinity, undefined, opts) : addedLines(req.detail, Infinity, undefined, opts);
  }
  return req.detail.replace(/\r\n/g, "\n").split("\n").map((l) => [seg(clean(l), req.kind === "shell" ? { bold: true } : {})]);
}

/** Border (2), title and the blank row before the options. */
const FIXED_ROWS = 4;

export function PermissionPrompt({ request, width, onAnswer, maxRows = 30, onRows, guardMs = PROMPT_GUARD_MS }: PermissionPromptProps) {
  const g = useGlyphs();
  const theme = useTheme();
  const all = choices(request);
  const inner = Math.max(10, width - 4);
  // The code's colours arrive after the first draw (plain): draw again then.
  const highlighted = useSyncExternalStore(onHighlighted, highlightVersion);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const detail = useMemo(() => wrapLines(detailLines(request, inner), inner), [request, inner, highlighted]);

  // Rows for the detail: what is left once the title and every option have theirs. When it is cut,
  // one of them shows where the view is.
  // Typed at (R17, R18): Enter does nothing until Up/Down moves the selection. The hint's rows are
  // kept back whether it shows or not, so typing never changes whether the detail is cut.
  const [typed, setTyped] = useState(false);
  const hint = wrapLines([[seg(typedHint(g), { role: "warning" })]], inner);
  const budget = Math.max(2, maxRows - FIXED_ROWS - all.length - hint.length);
  const cut = detail.length > budget;
  const view = cut ? budget - 1 : detail.length;
  const step = Math.max(1, view - 1);
  const lastTop = Math.max(0, detail.length - view);
  const [offset, setOffset] = useState(0);
  const top = Math.min(offset, lastTop);
  const [seenEnd, setSeenEnd] = useState(false);
  const unlocked = !cut || seenEnd || top + view >= detail.length;
  // Until the whole detail has been seen only the deny options are offered, Deny first.
  const list = unlocked ? all : all.filter((c) => !isAllow(c));

  // The selection is kept by option, not by row, so it does not jump when the allow options join
  // the list. When they do (the end was scrolled to, or a resize made the detail fit) it goes back
  // to Deny: Enter keeps meaning "deny" until an allow option is picked on purpose.
  // `fallback` is where typing-ahead puts the selection back: the first option, Deny once unlocked.
  // `safe`: Deny, or for an undo prompt "Skip this file", which is also where an undo prompt starts
  // (overwriting a hand edit is only ever picked on purpose).
  const safe = all.find((c) => !isAllow(c))?.value ?? "deny";
  const [fallback, setFallback] = useState<Choice["value"]>(() => (request.kind === "undo" ? safe : list[0].value));
  const [sel, setSel] = useState<Choice["value"]>(fallback);
  const [wasLocked, setWasLocked] = useState(!unlocked);
  if (wasLocked !== !unlocked) {
    setWasLocked(!unlocked);
    if (unlocked) {
      setSel(safe);
      setFallback(safe);
    }
  }
  const at = Math.max(0, list.findIndex((c) => c.value === sel));
  const [reason, setReason] = useState<string | undefined>(undefined);

  const scrollTo = (next: number) => {
    const t = Math.max(0, Math.min(lastTop, next));
    setOffset(t);
    if (!unlocked && t + view >= detail.length) setSeenEnd(true);
  };

  const choose = (c: Choice) => {
    if (c.value === "reason") setReason("");
    else onAnswer({ option: c.value });
  };

  // Keys meant for the message box must never answer: nothing counts for guardMs after the prompt
  // appears, pasted text is ignored, Enter only counts as a keypress of its own (not the end of a
  // chunk of text) and not while it is the auto-repeat of an Enter held since before the prompt
  // appeared or since the guard time, and a digit (a single key) only moves the selection. Any
  // other typing (and pasting) puts the selection back on its default, so the Enter that ends a
  // message typed ahead ("1. fix the build") can't answer with the option the "1" picked. Answering
  // stays on Enter even when the message box's submit key is rebound: a prompt's keys are fixed, so
  // they can be learned once.
  const [shownAt] = useState(() => Date.now());
  const [heldEnter] = useState(() => createHeldEnterFilter());
  useKeys((k, { alone }) => {
    const now = Date.now();
    const inGuard = now - shownAt < guardMs;
    // An Enter inside the guard time is ignored, and so is its auto-repeat if the key stays down.
    if (k.kind === "enter" && heldEnter(now, inGuard)) return;
    if (inGuard) return;
    if (k.kind === "text" && k.paste) {
      if (reason === undefined) {
        setSel(fallback);
        setTyped(true);
      }
      return;
    }
    if (k.kind === "enter" && !alone) return;
    if (k.kind === "pageup") return scrollTo(top - step);
    if (k.kind === "pagedown") return scrollTo(top + step);
    if (reason !== undefined) {
      if (k.kind === "text") setReason(reason + k.text.replace(/\n/g, " "));
      else if (k.kind === "backspace") setReason(Array.from(reason).slice(0, -1).join(""));
      else if (k.kind === "clearline") setReason("");
      else if (k.kind === "enter") {
        const r = reason.trim();
        onAnswer(r ? { option: "deny", reason: r } : { option: "deny" });
      }
      return;
    }
    // Once typed, a digit or Tab is more typing ("step 2" must not pick an option); only Up/Down
    // end it (ruling R18).
    if (isTyping(k, alone, typed)) {
      setSel(fallback);
      setTyped(true);
      return;
    }
    const move = (v: Choice["value"]) => {
      setTyped(false);
      setSel(v);
    };
    if (k.kind === "up") move(list[(at + list.length - 1) % list.length].value);
    else if (k.kind === "down" || k.kind === "tab") move(list[(at + 1) % list.length].value);
    else if (k.kind === "enter" && list[at]) {
      if (!typed) choose(list[at]);
    }
    // A digit only moves the selection; answering always takes a lone Enter (ruling R16).
    else if (k.kind === "text" && alone && /^[1-9]$/.test(k.text)) {
      const c = list[Number(k.text) - 1];
      if (c) move(c.value);
    }
  });

  const lines: Line[] = [[seg(clean(request.title), { bold: true })], ...detail.slice(top, top + view)];
  if (cut) {
    const where = `${top + view}/${detail.length} lines`;
    lines.push([seg(unlocked ? `PgUp/PgDn to scroll · ${where}` : `PgUp/PgDn to read all · ${where}`, { dim: true })]);
  }
  lines.push([]);
  if (reason === undefined) {
    list.forEach((c, i) => {
      const on = i === at;
      lines.push([seg(on ? `${g.marker} ` : "  ", { bold: true }), seg(`${i + 1}. ${clean(c.label)}`, on ? { bold: true } : {})]);
    });
    if (!unlocked) lines.push([seg("Allowing is offered once you have read to the end.", { dim: true })]);
    if (typed) lines.push(...hint);
  } else {
    lines.push([seg("Tell it why (Enter to deny):", { bold: true })]);
    lines.push(...wrapLines([[seg(reason), seg(" ", { inverse: true })]], inner));
  }

  const rows = lines.length + 2;
  useEffect(() => {
    onRows?.(rows);
  }, [rows, onRows]);

  return (
    <Box flexDirection="column" borderStyle="single" borderColor={theme("accent")} paddingX={1} width={width}>
      {lines.map((l, i) => (
        <StyledLine key={i} line={l} />
      ))}
    </Box>
  );
}
