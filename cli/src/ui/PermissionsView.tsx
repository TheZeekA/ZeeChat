// `/permissions`: every active rule, grouped by where it comes from (a settings file, or saved in
// permissions.json by "Always allow"). Up/Down choose, `d` removes a saved rule, Esc closes. Rules
// from a settings file are changed by editing that file.

import { Box } from "ink";
import { useEffect, useState } from "react";
import type { ListedRule } from "../permissions/gate";
import { useKeys } from "./keys";
import { StyledLine, clean, seg, statusMark, truncate, type Line } from "./lines";
import { useGlyphs, type Role } from "./theme";

export interface PermissionsViewProps {
  rules: ListedRule[];
  onRemove(rule: ListedRule): void;
  onClose?(): void;
  width?: number;
  maxRows?: number;
  onRows?(rows: number): void;
}

const EFFECT_ROLE: Record<ListedRule["effect"], Role> = { allow: "success", ask: "warning", deny: "error" };

export function PermissionsView({ rules, onRemove, onClose, width = 80, maxRows = 12, onRows }: PermissionsViewProps) {
  const g = useGlyphs();
  const [sel, setSel] = useState(0);
  const [message, setMessage] = useState<string | undefined>(undefined);
  const at = Math.min(sel, Math.max(0, rules.length - 1));

  useKeys((k) => {
    if (k.kind === "escape") onClose?.();
    else if (k.kind === "up") setSel(Math.max(0, at - 1));
    else if (k.kind === "down" || k.kind === "tab") setSel(Math.min(rules.length - 1, at + 1));
    else if (k.kind === "pageup") setSel(Math.max(0, at - maxRows));
    else if (k.kind === "pagedown") setSel(Math.min(rules.length - 1, at + maxRows));
    else if (k.kind === "text" && !k.paste && k.text.toLowerCase() === "d") {
      const r = rules[at];
      if (!r) return;
      if (r.saved) {
        onRemove(r);
        setMessage(r.tool === "auto" ? "Auto-approve is off." : `Removed ${r.tool} "${r.pattern}".`);
      } else {
        setMessage(`edit ${r.source} to change this`);
      }
    }
  });

  const toolW = Math.max(5, ...rules.map((r) => r.tool.length));
  const body: Line[] = [];
  let selRow = 0;
  let source: string | undefined;
  rules.forEach((r, i) => {
    if (r.source !== source) {
      source = r.source;
      body.push([seg(truncate(clean(r.source), Math.max(10, width - 2), g.ellipsis), { dim: true })]);
    }
    const on = i === at;
    if (on) selRow = body.length;
    const head = `${r.effect.padEnd(5)}  ${r.tool.padEnd(toolW)}  `;
    body.push([
      seg(on ? `${g.marker} ` : "  ", { bold: true }),
      seg(head.slice(0, 5), { role: EFFECT_ROLE[r.effect], bold: on, marker: true }),
      seg(head.slice(5), { bold: on }),
      seg(truncate(clean(r.pattern), Math.max(10, width - head.length - 2), g.ellipsis), { bold: on }),
    ]);
  });

  const first = Math.max(0, Math.min(selRow - Math.floor(maxRows / 2), body.length - maxRows));
  const lines: Line[] = [
    [seg("Permissions", { bold: true }), seg("  Up/Down choose · d remove a saved rule · Esc close", { dim: true })],
    ...(rules.length === 0 ? [[seg("  No permission rules: every action asks as usual.", { dim: true })]] : body.slice(first, first + maxRows)),
    ...(message ? [[statusMark("warn", g), seg(truncate(clean(message), width - 2, g.ellipsis), { role: "warning" })]] : []),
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
