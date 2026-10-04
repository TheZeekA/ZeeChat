// Composer context meter: a small ring showing how much of the context window the next request uses,
// with a breakdown on hover. Amber from 80%, red from 100% (with what the overflow policy will do).

import type { ContextUsage } from "../../engine/context";
import type { OverflowPolicy } from "../../engine/types";
import { cn } from "../../lib/cn";
import { Tooltip } from "../common/Tooltip";
import type { ContextMeterData } from "./useContextUsage";

const WARN = 0.8;
const fmt = (n: number) => Math.round(n).toLocaleString();

const POLICY_OVER: Record<OverflowPolicy, string> = {
  truncate: "The oldest messages will be left out (pinned ones are kept).",
  summarize: "The oldest messages will be replaced by a summary (pinned ones are kept).",
  stop: "Sending is blocked: change the overflow policy in Chat settings or start a new chat.",
};

const ACCURACY: Record<ContextUsage["accuracy"], string> = {
  exact: "exact (server tokenizer)",
  calibrated: "estimate, calibrated from the last reply",
  estimate: "estimate",
};

export function meterLevel(fraction: number): "ok" | "warn" | "over" {
  return fraction >= 1 ? "over" : fraction >= WARN ? "warn" : "ok";
}

function Breakdown({ usage, policy }: { usage: ContextUsage; policy: OverflowPolicy }) {
  const level = meterLevel(usage.fraction);
  const rows: Array<[string, number]> = [
    ["System prompt", usage.system],
    ["Tools", usage.tools],
    ["History", usage.history],
    ["Attachments", usage.attachments],
    ["Draft", usage.draft],
    ...(usage.knowledge ? [["Knowledge (expected)", usage.knowledge] as [string, number]] : []),
    ["Reserved for the reply", usage.reserved],
  ];
  return (
    <span className="block min-w-[220px] py-0.5 text-left">
      <span className="block font-medium">
        {fmt(usage.used)} / {fmt(usage.budget)} tokens ({Math.round(usage.fraction * 100)}%)
      </span>
      {rows.map(([label, n]) => (
        <span key={label} className="flex justify-between gap-4 opacity-80">
          <span>{label}</span>
          <span className="tabular-nums">{fmt(n)}</span>
        </span>
      ))}
      <span className="block opacity-80">
        Window {fmt(usage.numCtx)} · {ACCURACY[usage.accuracy]}
      </span>
      {level === "warn" && <span className="mt-1 block">Nearly full. {POLICY_OVER[policy]}</span>}
      {level === "over" && <span className="mt-1 block font-medium">Over the limit. {POLICY_OVER[policy]}</span>}
    </span>
  );
}

export function ContextMeter({ data }: { data: ContextMeterData }) {
  const { usage, tokens, policy } = data;
  if (!usage) {
    // Window size unknown (hosted model): show the size only.
    return (
      <Tooltip label={`About ${fmt(tokens)} tokens in this chat`} align="end">
        <span aria-label={`About ${fmt(tokens)} tokens in this chat`} className="px-1 text-xs tabular-nums text-tertiary">
          {tokens >= 1000 ? `${(tokens / 1000).toFixed(1)}k` : fmt(tokens)}
        </span>
      </Tooltip>
    );
  }
  const level = meterLevel(usage.fraction);
  const pct = Math.min(1, usage.fraction);
  const r = 7;
  const c = 2 * Math.PI * r;
  return (
    <Tooltip label={<Breakdown usage={usage} policy={policy} />} align="end">
      <button
        type="button"
        aria-label={`Context window ${Math.round(usage.fraction * 100)}% used`}
        data-level={level}
        className={cn(
          "flex h-9 w-9 items-center justify-center rounded-full hover:bg-hover",
          level === "ok" && "text-tertiary",
          level === "warn" && "text-amber-500",
          level === "over" && "text-danger",
        )}
      >
        <svg width="20" height="20" viewBox="0 0 20 20" aria-hidden="true">
          <circle cx="10" cy="10" r={r} fill="none" stroke="currentColor" strokeOpacity="0.25" strokeWidth="2.5" />
          <circle
            cx="10"
            cy="10"
            r={r}
            fill="none"
            stroke="currentColor"
            strokeWidth="2.5"
            strokeLinecap="round"
            strokeDasharray={`${pct * c} ${c}`}
            transform="rotate(-90 10 10)"
          />
        </svg>
      </button>
    </Tooltip>
  );
}
