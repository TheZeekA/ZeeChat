// How long each shell command has run: noted from the messages as they arrive, with a 1 s ticker
// that runs only while one is still running (an idle screen never re-renders on its own).

import { useCallback, useRef, useState } from "react";
import type { Message } from "../../../src/engine/types";
import { useTicker } from "./Spinner";

export interface ShellTimes {
  /** Notes the shell calls in `m` starting or ending. */
  track(m: Message): void;
  /** The turn is over: no call still runs. */
  closeAll(): void;
  /** A new session: forget them all. */
  reset(): void;
  /** Seconds per call id: so far (running) or taken (done). */
  elapsed(now?: number): Map<string, number>;
  /** Goes up every second while a shell call runs (the spinner's frame too). */
  tick: number;
}

export function useShellTimes(): ShellTimes {
  const times = useRef(new Map<string, { start: number; end?: number }>());
  const [running, setRunning] = useState(0);
  const tick = useTicker(running > 0, 1000);

  const recount = useCallback(() => {
    let n = 0;
    for (const t of times.current.values()) if (t.end === undefined) n++;
    setRunning(n);
  }, []);

  const track = useCallback(
    (m: Message) => {
      const now = Date.now();
      for (const p of m.parts) {
        if (p.type !== "tool_call" || p.name !== "shell") continue;
        const t = times.current.get(p.id);
        if (p.status === "running" || p.status === "pending") {
          if (!t) times.current.set(p.id, { start: now });
        } else if (t && t.end === undefined) t.end = now;
      }
      recount();
    },
    [recount],
  );

  const closeAll = useCallback(() => {
    const now = Date.now();
    for (const t of times.current.values()) t.end ??= now;
    recount();
  }, [recount]);

  const reset = useCallback(() => {
    times.current.clear();
    recount();
  }, [recount]);

  const elapsed = useCallback((now = Date.now()) => {
    const out = new Map<string, number>();
    for (const [id, t] of times.current) out.set(id, Math.floor(((t.end ?? now) - t.start) / 1000));
    return out;
  }, []);

  return { track, closeAll, reset, elapsed, tick };
}
