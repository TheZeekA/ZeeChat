// A permission request from the Gate, shown in place of the input until answered: the title, the
// diff / command / path / arguments, and the options the Gate offers (plus "Deny and tell it why"
// when denying is offered). Up/Down and Enter, or the option's number (see PROMPT_GUARD_MS for
// which keys count).

import { Box } from "ink";
import { useEffect, useState } from "react";
import type { PromptAnswer, PromptChoice, PromptRequest } from "../permissions/types";
import { addedLines, diffLines } from "./Diff";
import { useKeys } from "./keys";
import { StyledLine, clean, seg, wrapLines, type Line } from "./lines";
import { ACCENT, GLYPH } from "./theme";

export interface PermissionPromptProps {
  request: PromptRequest;
  width: number;
  onAnswer(a: PromptAnswer): void;
  /** Most rows for the diff or command (the rest is cut with a note). */
  maxDetailLines?: number;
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

const looksLikeDiff = (s: string) => /^(Index: |={10,}|--- |@@ )/m.test(s);

function detailLines(req: PromptRequest, max: number): Line[] {
  if (req.kind === "edit") return looksLikeDiff(req.detail) ? diffLines(req.detail, max) : addedLines(req.detail, max);
  const lines = req.detail.replace(/\r\n/g, "\n").split("\n").map((l) => [seg(clean(l), req.kind === "shell" ? { bold: true } : {})]);
  if (lines.length <= max) return lines;
  return [...lines.slice(0, max - 1), [seg(`… ${lines.length - max + 1} more lines`, { dim: true })]];
}

export function PermissionPrompt({ request, width, onAnswer, maxDetailLines = 20, onRows, guardMs = PROMPT_GUARD_MS }: PermissionPromptProps) {
  const list = choices(request);
  const [sel, setSel] = useState(0);
  const [reason, setReason] = useState<string | undefined>(undefined);

  const choose = (c: Choice) => {
    if (c.value === "reason") setReason("");
    else onAnswer({ option: c.value });
  };

  // Keys meant for the message box must never answer: nothing counts for guardMs after the prompt
  // appears, pasted text is ignored, Enter only counts as a keypress of its own (not the end of a
  // chunk of text), and a digit only as a single key.
  const [shownAt] = useState(() => Date.now());
  useKeys((k, { alone }) => {
    if (Date.now() - shownAt < guardMs) return;
    if (k.kind === "text" && k.paste) return;
    if (k.kind === "enter" && !alone) return;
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
    if (k.kind === "up") setSel((s) => (s + list.length - 1) % list.length);
    else if (k.kind === "down" || k.kind === "tab") setSel((s) => (s + 1) % list.length);
    else if (k.kind === "enter") choose(list[sel]);
    else if (k.kind === "text" && alone && /^[1-9]$/.test(k.text)) {
      const c = list[Number(k.text) - 1];
      if (c) choose(c);
    }
  });

  const inner = Math.max(10, width - 4);
  const lines: Line[] = [
    [seg(clean(request.title), { bold: true })],
    ...wrapLines(detailLines(request, maxDetailLines), inner),
    [],
  ];
  if (reason === undefined) {
    list.forEach((c, i) => {
      const on = i === sel;
      lines.push([seg(on ? `${GLYPH.prompt} ` : "  ", { bold: true }), seg(`${i + 1}. ${clean(c.label)}`, on ? { bold: true } : {})]);
    });
  } else {
    lines.push([seg("Tell it why (Enter to deny):", { bold: true })]);
    lines.push(...wrapLines([[seg(reason), seg(" ", { inverse: true })]], inner));
  }

  const rows = lines.length + 2;
  useEffect(() => {
    onRows?.(rows);
  }, [rows, onRows]);

  return (
    <Box flexDirection="column" borderStyle="single" borderColor={ACCENT} paddingX={1} width={width}>
      {lines.map((l, i) => (
        <StyledLine key={i} line={l} />
      ))}
    </Box>
  );
}
