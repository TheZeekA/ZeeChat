// What the pending assistant bubble shows before the first token: llama.cpp prompt progress
// ("Reading prompt 3,200 / 12,000 tokens"), or on local servers an elapsed "Loading model… 4s".

import { useEffect, useState } from "react";
import type { ChatLive } from "../../stores/chat";

/** Local servers get the elapsed-time state once nothing has arrived for this long. */
export const SLOW_START_MS = 1500;

export interface PendingInfo {
  label: string;
  /** 0..1 when the server reports progress. */
  fraction?: number;
}

/** Pure: the status for a stream's live state; `awaiting` = no content shown yet. */
export function pendingStatus(live: ChatLive | undefined, awaiting: boolean, elapsedMs: number): PendingInfo | undefined {
  if (!live) return undefined;
  const p = live.progress;
  if (p && p.total > 0) {
    const cached = p.cached ? ` (${p.cached.toLocaleString()} cached)` : "";
    return {
      label: `Reading prompt ${Math.min(p.processed, p.total).toLocaleString()} / ${p.total.toLocaleString()} tokens${cached}`,
      fraction: Math.max(0, Math.min(1, p.processed / p.total)),
    };
  }
  if (!awaiting || !live.local || elapsedMs < SLOW_START_MS) return undefined;
  return { label: `${live.maybeLoading ? "Loading model…" : "Processing prompt…"} ${Math.floor(elapsedMs / 1000)}s` };
}

export function PendingStatus({ live, awaiting }: { live: ChatLive | undefined; awaiting: boolean }) {
  const [now, setNow] = useState(() => Date.now());
  const ticking = !!live && awaiting && live.local;
  useEffect(() => {
    if (!ticking) return;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(t);
  }, [ticking]);

  const info = pendingStatus(live, awaiting, live ? now - live.startedAt : 0);
  if (!info) return null;
  return (
    <div data-testid="pending-status" className="my-1.5 max-w-sm" role="status">
      <div className="text-xs text-secondary">{info.label}</div>
      {info.fraction !== undefined && (
        <div
          className="mt-1 h-1 overflow-hidden rounded-full bg-hover"
          role="progressbar"
          aria-label="Prompt processing"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(info.fraction * 100)}
        >
          <div className="h-full rounded-full bg-accent transition-[width] duration-200" style={{ width: `${info.fraction * 100}%` }} />
        </div>
      )}
    </div>
  );
}
