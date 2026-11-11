// `/sessions` (Ctrl+R): the folder's earlier sessions, newest first. Up/Down choose, Enter resumes,
// `/` filters by title, `d` deletes (after a y/n), Esc closes. The session open in this window can't
// be deleted: its next save would write it back.

import { Box } from "ink";
import { useEffect, useState } from "react";
import type { SessionMeta } from "../sessions/store";
import { useKeys } from "./keys";
import { StyledLine, clean, seg, statusMark, truncate, type Line } from "./lines";
import { useGlyphs } from "./theme";

export interface SessionPickerProps {
  sessions: SessionMeta[];
  /** The session open in this window (can't be deleted). */
  currentId?: string | undefined;
  /** A provider's display name from its id (default: the id). */
  providerName?(providerId: string): string;
  /** For tests: the clock the ages count from. */
  now?: number;
  width: number;
  maxRows?: number;
  onPick(id: string): void;
  onRemove(id: string): void;
  onCancel(): void;
  onRows?(rows: number): void;
}

/** `just now`, `5m ago`, `2h ago`, `3d ago`. */
export function ageText(updatedAt: number, now: number): string {
  const s = Math.max(0, Math.floor((now - updatedAt) / 1000));
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86_400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86_400)}d ago`;
}

export function SessionPicker({ sessions, currentId, providerName, now = Date.now(), width, maxRows = 10, onPick, onRemove, onCancel, onRows }: SessionPickerProps) {
  const g = useGlyphs();
  const [filter, setFilter] = useState("");
  /** Typing goes to the filter only after `/`, so `d` stays free for delete. */
  const [filtering, setFiltering] = useState(false);
  const [sel, setSel] = useState(0);
  const [confirm, setConfirm] = useState<string | undefined>(undefined);
  const [message, setMessage] = useState<string | undefined>(undefined);
  const q = filter.trim().toLowerCase();
  const shown = q ? sessions.filter((s) => s.title.toLowerCase().includes(q)) : sessions;
  const at = Math.min(sel, Math.max(0, shown.length - 1));
  const target = confirm === undefined ? undefined : sessions.find((s) => s.id === confirm);

  useKeys((k) => {
    if (confirm !== undefined) {
      if (k.kind === "text" && !k.paste && k.text.toLowerCase() === "y") onRemove(confirm);
      setConfirm(undefined);
      return;
    }
    setMessage(undefined);
    if (k.kind === "escape") {
      if (filtering || filter) {
        setFiltering(false);
        setFilter("");
        setSel(0);
      } else onCancel();
    } else if (k.kind === "up") setSel(Math.max(0, at - 1));
    else if (k.kind === "down" || k.kind === "tab") setSel(Math.min(shown.length - 1, at + 1));
    else if (k.kind === "pageup") setSel(Math.max(0, at - maxRows));
    else if (k.kind === "pagedown") setSel(Math.min(shown.length - 1, at + maxRows));
    else if (k.kind === "enter") {
      if (shown[at]) onPick(shown[at].id);
    } else if (k.kind === "backspace") {
      if (filtering) {
        setFilter(Array.from(filter).slice(0, -1).join(""));
        setSel(0);
      }
    } else if (k.kind === "text" && !k.paste) {
      if (filtering) {
        setFilter(filter + k.text.replace(/\n/g, ""));
        setSel(0);
      } else if (k.text === "/") setFiltering(true);
      else if (k.text.toLowerCase() === "d" && shown[at]) {
        if (shown[at].id === currentId) setMessage("That session is open; start a /new one first.");
        else setConfirm(shown[at].id);
      }
    }
  });

  const first = Math.max(0, Math.min(at - Math.floor(maxRows / 2), shown.length - maxRows));
  const room = Math.max(10, width - 2);
  const lines: Line[] = [
    [seg("Sessions in this folder", { bold: true }), seg("  Up/Down choose · Enter resume · / filter · d delete · Esc close", { dim: true })],
  ];
  if (filtering || filter) lines.push([seg(`${g.marker} `, { bold: true }), seg(filter), ...(filtering ? [seg(" ", { inverse: true })] : [])]);
  if (sessions.length === 0) lines.push([seg("  No earlier sessions in this folder.", { dim: true })]);
  else if (shown.length === 0) lines.push([seg("  No session matches.", { dim: true })]);
  shown.slice(first, first + maxRows).forEach((s, i) => {
    const on = first + i === at;
    const model = `${providerName ? providerName(s.providerId) : s.providerId}/${s.modelId}`;
    const info = `  ${ageText(s.updatedAt, now)} · ${model} · ${s.messageCount} messages${s.id === currentId ? " · open" : ""}`;
    const titleRoom = Math.max(8, room - 2 - info.length);
    lines.push([
      seg(on ? `${g.marker} ` : "  ", { bold: true }),
      seg(truncate(clean(s.title), titleRoom, g.ellipsis), on ? { bold: true } : {}),
      seg(truncate(clean(info), Math.max(0, room - 2), g.ellipsis), { dim: true }),
    ]);
  });
  if (target) lines.push([statusMark("warn", g), seg(truncate(`Delete "${clean(target.title)}"? y/n`, width - 2, g.ellipsis), { role: "warning" })]);
  else if (message) lines.push([statusMark("warn", g), seg(truncate(message, width - 2, g.ellipsis), { role: "warning" })]);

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
