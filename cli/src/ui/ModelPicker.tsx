// `/model`: every enabled provider's models. Type to filter, Up/Down, Enter picks, Esc cancels.

import { Box } from "ink";
import { useEffect, useState } from "react";
import type { ModelRef } from "../config/state";
import { useKeys } from "./keys";
import { StyledLine, seg, truncate, type Line } from "./lines";
import { GLYPH } from "./theme";

export interface ModelChoice {
  ref: ModelRef;
  /** The model's label (or id). */
  label: string;
  /** The provider's name. */
  provider: string;
}

export const choiceName = (c: ModelChoice) => `${c.provider}/${c.label}`;
const same = (a: ModelRef, b: ModelRef) => a.providerId === b.providerId && a.modelId === b.modelId;

export interface ModelPickerProps {
  models: ModelChoice[];
  current: ModelRef;
  width: number;
  maxRows?: number;
  onPick(ref: ModelRef): void;
  onCancel(): void;
  onRows?(rows: number): void;
}

export function ModelPicker({ models, current, width, maxRows = 10, onPick, onCancel, onRows }: ModelPickerProps) {
  const [filter, setFilter] = useState("");
  const [sel, setSel] = useState(() => Math.max(0, models.findIndex((m) => same(m.ref, current))));
  const q = filter.trim().toLowerCase();
  const shown = q ? models.filter((m) => choiceName(m).toLowerCase().includes(q) || m.ref.modelId.toLowerCase().includes(q)) : models;
  const at = Math.min(sel, Math.max(0, shown.length - 1));

  useKeys((k) => {
    if (k.kind === "escape") onCancel();
    else if (k.kind === "up") setSel(Math.max(0, at - 1));
    else if (k.kind === "down" || k.kind === "tab") setSel(Math.min(shown.length - 1, at + 1));
    else if (k.kind === "pageup") setSel(Math.max(0, at - maxRows));
    else if (k.kind === "pagedown") setSel(Math.min(shown.length - 1, at + maxRows));
    else if (k.kind === "enter") {
      if (shown[at]) onPick(shown[at].ref);
    } else if (k.kind === "text") {
      setFilter(filter + k.text.replace(/\n/g, ""));
      setSel(0);
    } else if (k.kind === "backspace") {
      setFilter(Array.from(filter).slice(0, -1).join(""));
      setSel(0);
    }
  });

  const first = Math.max(0, Math.min(at - Math.floor(maxRows / 2), shown.length - maxRows));
  const lines: Line[] = [
    [seg("Choose a model", { bold: true }), seg("  type to filter · Enter pick · Esc cancel", { dim: true })],
    [seg(`${GLYPH.prompt} `, { bold: true }), seg(filter), seg(" ", { inverse: true })],
  ];
  if (shown.length === 0) lines.push([seg("  No model matches.", { dim: true })]);
  shown.slice(first, first + maxRows).forEach((m, i) => {
    const on = first + i === at;
    const name = truncate(choiceName(m), Math.max(10, width - 14));
    lines.push([
      seg(on ? `${GLYPH.prompt} ` : "  ", { bold: true }),
      seg(name, on ? { bold: true } : {}),
      ...(same(m.ref, current) ? [seg("  (current)", { dim: true })] : []),
    ]);
  });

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
