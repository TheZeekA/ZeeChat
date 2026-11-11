// The transcript's expandable blocks (thinking, a diff, a command's output): which one has the
// focus marker (Up/Down while the input is empty) and which ones Tab has opened or closed.

import { useCallback, useMemo, useState } from "react";
import { expandableBlocks, type Entry, type ThinkingMode } from "./Transcript";

export interface BlockFocus {
  focus: string | undefined;
  /** Blocks Tab flipped from where they start. */
  flipped: ReadonlySet<string>;
  /** Up (-1) / Down (1): the marker to the previous / next block; Down past the last clears it. */
  move(dir: -1 | 1): void;
  /** Tab: opens or closes the focused block (none focused: the latest one). */
  toggle(): void;
  /** A new session. */
  reset(): void;
}

export function useBlockFocus(entries: Entry[], thinking: ThinkingMode): BlockFocus {
  const [flipped, setFlipped] = useState<ReadonlySet<string>>(() => new Set());
  const [focus, setFocus] = useState<string | undefined>(undefined);
  const blocks = useMemo(() => expandableBlocks(entries, thinking), [entries, thinking]);

  const move = (dir: -1 | 1) => {
    if (!blocks.length) return;
    const i = focus ? blocks.indexOf(focus) : -1;
    if (i < 0) {
      if (dir < 0) setFocus(blocks[blocks.length - 1]);
      return;
    }
    const next = i + dir;
    setFocus(next >= blocks.length ? undefined : blocks[Math.max(0, next)]);
  };

  const toggle = () => {
    const key = focus && blocks.includes(focus) ? focus : blocks[blocks.length - 1];
    if (!key) return;
    setFlipped((f) => {
      const next = new Set(f);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  };

  const reset = useCallback(() => {
    setFlipped(new Set());
    setFocus(undefined);
  }, []);

  return { focus, flipped, move, toggle, reset };
}
