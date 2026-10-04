// Token confidence view of a reply's text: every token tinted by its probability, a popover with the
// top alternatives on hover/focus, and "pick an alternative" to branch the reply from that token.

import { useEffect, useMemo, useRef, useState } from "react";
import { confidenceStats, formatPercent, prob } from "../../engine/logprobs";
import type { Part, TokenProb } from "../../engine/types";
import { cn } from "../../lib/cn";
import { Popover } from "../common/Popover";

type TextPart = Extract<Part, { type: "text" }>;

/** Background tint by probability: faint green when sure, amber then red as confidence drops. */
export function confidenceClass(p: number): string {
  if (p >= 0.9) return "bg-emerald-500/10";
  if (p >= 0.5) return "bg-yellow-400/25";
  if (p >= 0.2) return "bg-amber-500/35";
  return "bg-red-500/40";
}

/** Makes whitespace-only tokens visible in the popover. */
export function showToken(t: string): string {
  if (t === "") return "∅";
  return t.replace(/\n/g, "⏎").replace(/\t/g, "⇥").replace(/^ +| +$/g, (m) => "␣".repeat(m.length));
}

export interface TokenViewProps {
  parts: TextPart[];
  /** Branch the reply from a token: called with the text the new reply should start with. */
  onPick?(prefill: string): void;
  /** Why alternatives can't be picked (shown as the tooltip of the disabled buttons). */
  pickDisabledReason?: string;
}

const HOVER_DELAY_MS = 250;

interface Active {
  part: number;
  index: number;
  anchor: HTMLElement;
}

/** Character offset in `part.text` where token `index` starts. */
const offsetOf = (part: TextPart, index: number) => {
  let pos = part.tokensStart ?? 0;
  for (let i = 0; i < index; i++) pos += part.tokens![i].t.length;
  return pos;
};

export function TokenView({ parts, onPick, pickDisabledReason }: TokenViewProps) {
  const [active, setActive] = useState<Active | null>(null);
  const all = useMemo(() => parts.flatMap((p) => p.tokens ?? []), [parts]);
  const stats = useMemo(() => confidenceStats(all), [all]);
  const truncated = parts.some((p) => p.tokensTruncated);
  // Hover opens after a short pause, so moving the pointer across tokens to the popover doesn't retarget it.
  const hoverTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const cancelHover = () => clearTimeout(hoverTimer.current);
  useEffect(() => cancelHover, []);

  const open = (el: EventTarget | null) => {
    const span = (el as HTMLElement | null)?.closest?.("[data-token]") as HTMLElement | null;
    if (!span) return;
    const part = Number(span.dataset.part);
    const index = Number(span.dataset.token);
    if (active && active.part === part && active.index === index && active.anchor === span) return;
    setActive({ part, index, anchor: span });
  };

  const activePart = active ? parts[active.part] : undefined;
  const token: TokenProb | undefined = active && activePart?.tokens ? activePart.tokens[active.index] : undefined;
  const alternatives = token ? (token.top?.length ? token.top : [{ t: token.t, lp: token.lp }]) : [];

  const pick = (alt: { t: string }) => {
    if (!active || !activePart || !onPick) return;
    const before = activePart.text.slice(0, offsetOf(activePart, active.index));
    setActive(null);
    onPick(before + alt.t);
  };

  return (
    <div data-testid="token-view">
      <p className="mb-2 flex flex-wrap gap-x-3 text-xs text-tertiary">
        <span>
          Average confidence <span className="text-secondary">{formatPercent(stats.average)}</span>
        </span>
        <span>
          Lowest <span className="text-secondary">{formatPercent(stats.minimum)}</span>
        </span>
        <span>
          <span className="text-secondary">{stats.low.toLocaleString()}</span> of {stats.count.toLocaleString()} tokens below 50%
        </span>
        {truncated && <span>Only part of the reply has token data.</span>}
      </p>
      {parts.map((part, pi) => {
        const start = part.tokensStart ?? 0;
        const covered = (part.tokens ?? []).reduce((n, t) => n + t.t.length, start);
        return (
          <div
            key={pi}
            className="selectable mb-3 whitespace-pre-wrap break-words text-[15px] leading-7 text-primary"
            onMouseOver={(e) => {
              const target = e.target;
              cancelHover();
              hoverTimer.current = setTimeout(() => open(target), HOVER_DELAY_MS);
            }}
            onMouseLeave={cancelHover}
            onClick={(e) => {
              cancelHover();
              open(e.target);
            }}
            onFocus={(e) => open(e.target)}
          >
            {start > 0 && <span className="text-secondary">{part.text.slice(0, start)}</span>}
            {(part.tokens ?? []).map((t, i) => {
              const p = prob(t.lp);
              const isActive = active?.part === pi && active.index === i;
              return (
                <span
                  key={i}
                  data-part={pi}
                  data-token={i}
                  tabIndex={0}
                  aria-label={`${showToken(t.t)} ${formatPercent(p)}`}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === "ArrowDown") {
                      e.preventDefault();
                      document.querySelector<HTMLButtonElement>("[data-token-alt]:not([disabled])")?.focus();
                    }
                  }}
                  className={cn(
                    "rounded-[3px] outline-none focus-visible:ring-2 focus-visible:ring-line-strong",
                    confidenceClass(p),
                    isActive && "ring-1 ring-line-strong",
                  )}
                >
                  {t.t}
                </span>
              );
            })}
            {covered < part.text.length && <span className="text-secondary">{part.text.slice(covered)}</span>}
          </div>
        );
      })}
      <Popover open={!!token} onClose={() => setActive(null)} anchor={active?.anchor ?? null} ariaLabel="Token alternatives" className="w-64">
        {token && (
          <div className="flex flex-col gap-0.5">
            <p className="px-2 pb-1 pt-0.5 text-xs text-tertiary">
              <span className="font-mono text-primary">{showToken(token.t)}</span> · {formatPercent(prob(token.lp))} likely
            </p>
            {alternatives.map((alt, i) => {
              const p = prob(alt.lp);
              const chosen = alt.t === token.t;
              const disabled = chosen || !onPick;
              const button = (
                <button
                  type="button"
                  data-token-alt=""
                  disabled={disabled}
                  title={!chosen && !onPick ? pickDisabledReason : undefined}
                  aria-label={`${chosen ? "Chosen" : "Continue with"} ${showToken(alt.t)} (${formatPercent(p)})`}
                  onClick={() => pick(alt)}
                  className={cn(
                    "relative flex w-full items-center gap-2 overflow-hidden rounded-lg px-2 py-1.5 text-left text-sm",
                    !disabled && "hover:bg-hover",
                    disabled && !chosen && "cursor-not-allowed opacity-50",
                  )}
                >
                  <span aria-hidden className={cn("absolute inset-y-0 left-0", confidenceClass(p))} style={{ width: `${Math.max(2, p * 100)}%` }} />
                  <span className="relative min-w-0 flex-1 truncate font-mono">{showToken(alt.t)}</span>
                  <span className="relative shrink-0 text-xs text-secondary">
                    {chosen ? "chosen · " : ""}
                    {formatPercent(p)}
                  </span>
                </button>
              );
              return <div key={i}>{button}</div>;
            })}
            <p className="px-2 pt-1 text-[11px] text-tertiary">
              {onPick ? "Pick one to write a new version of the reply from there." : pickDisabledReason}
            </p>
          </div>
        )}
      </Popover>
    </div>
  );
}
