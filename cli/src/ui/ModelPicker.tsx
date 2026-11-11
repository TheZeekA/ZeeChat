// `/model`: every enabled provider's models, grouped by provider (settings-file providers marked
// "(settings)"). Type to filter, Up/Down, Enter picks, Esc cancels.

import { Box } from "ink";
import { useEffect, useState } from "react";
import type { ModelRef } from "../config/state";
import { useKeys } from "./keys";
import { StyledLine, seg, truncate, type Line } from "./lines";
import { useGlyphs } from "./theme";

export interface ModelChoice {
  ref: ModelRef;
  /** The model's label (or id). */
  label: string;
  /** The provider's name. */
  provider: string;
  /** Where the provider is set up: the desktop app (default) or a terminal settings file. */
  origin?: "desktop" | "settings";
}

type Row = { head: ModelChoice } | { item: number };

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
  const g = useGlyphs();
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

  // Grouped by provider: a heading row, then its models. The window keeps the selection in view
  // and always starts with the heading of the group it opens in.
  const rows: Row[] = [];
  const headOf: number[] = [];
  let head = 0;
  shown.forEach((m, i) => {
    if (i === 0 || shown[i - 1].ref.providerId !== m.ref.providerId) {
      head = rows.length;
      rows.push({ head: m });
    }
    headOf.push(head);
    rows.push({ item: i });
  });
  const selRow = rows.findIndex((r) => "item" in r && r.item === at);
  const first = Math.max(0, Math.min(selRow - Math.floor(maxRows / 2), rows.length - maxRows));
  const visible = rows.slice(first, first + maxRows);
  // (Never over the selected row itself, which can be the first when there is room for one row.)
  if (visible.length && "item" in visible[0] && visible[0].item !== at) visible[0] = rows[headOf[visible[0].item]];
  const lines: Line[] = [
    [seg("Choose a model", { bold: true }), seg("  type to filter · Enter pick · Esc cancel", { dim: true })],
    [seg(`${g.marker} `, { bold: true }), seg(filter), seg(" ", { inverse: true })],
  ];
  if (shown.length === 0) lines.push([seg("  No model matches.", { dim: true })]);
  const room = Math.max(10, width - 14);
  for (const r of visible) {
    if ("head" in r) {
      lines.push([
        seg(truncate(r.head.provider, room, g.ellipsis), { bold: true }),
        ...(r.head.origin === "settings" ? [seg(" (settings)", { dim: true })] : []),
      ]);
      continue;
    }
    const m = shown[r.item];
    const on = r.item === at;
    lines.push([
      seg(on ? `${g.marker} ` : "  ", { bold: true }),
      seg(truncate(m.label, room, g.ellipsis), on ? { bold: true } : {}),
      ...(same(m.ref, current) ? [seg("  (current)", { dim: true })] : []),
    ]);
  }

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
