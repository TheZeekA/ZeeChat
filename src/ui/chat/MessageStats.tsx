import type { MessageMeta } from "../../engine/types";
import { Tooltip } from "../common/Tooltip";

const secs = (ms: number) => `${(ms / 1000).toFixed(ms < 10_000 ? 2 : 1)}s`;
const rate = (v: number | undefined) => (v !== undefined && Number.isFinite(v) && v > 0 ? `${v >= 100 ? Math.round(v).toLocaleString() : v.toFixed(1)} tok/s` : undefined);

/** "1,234 tokens · 45.3 tok/s · 3.1s · llama3" — shown under every finished assistant reply. */
export function formatStats(meta: MessageMeta | undefined): string[] {
  if (!meta) return [];
  const bits: string[] = [];
  if (meta.tokensOut !== undefined) {
    bits.push(`${meta.tokensEstimated ? "~" : ""}${meta.tokensOut.toLocaleString()} tokens`);
  }
  if (meta.tokensPerSecond !== undefined && Number.isFinite(meta.tokensPerSecond) && meta.tokensPerSecond > 0) {
    bits.push(`${meta.tokensPerSecond.toFixed(1)} tok/s`);
  }
  if (meta.durationMs !== undefined) bits.push(`${(meta.durationMs / 1000).toFixed(1)}s`);
  if (meta.model) bits.push(meta.model);
  return bits;
}

/** Label/value rows for the stats tooltip (prompt speed, cache, time to first token, load time…). */
export function statsDetails(meta: MessageMeta | undefined): Array<[string, string]> {
  if (!meta) return [];
  const rows: Array<[string, string]> = [];
  if (meta.tokensIn !== undefined) {
    const cached = meta.cachedTokens ? ` (${meta.cachedTokens.toLocaleString()} cached)` : "";
    rows.push(["Prompt", `${meta.tokensIn.toLocaleString()} tokens${cached}`]);
  } else if (meta.cachedTokens) {
    rows.push(["Cached", `${meta.cachedTokens.toLocaleString()} tokens`]);
  }
  const promptRate = rate(meta.promptTokensPerSecond);
  if (promptRate || meta.promptMs !== undefined) {
    rows.push(["Prompt processing", [promptRate, meta.promptMs !== undefined ? secs(meta.promptMs) : undefined].filter(Boolean).join(" · ")]);
  }
  const genRate = rate(meta.tokensPerSecond);
  if (genRate) rows.push(["Generation", genRate]);
  if (meta.firstTokenMs !== undefined) rows.push(["First token", secs(meta.firstTokenMs)]);
  if (meta.loadMs !== undefined && meta.loadMs >= 10) rows.push(["Model load", secs(meta.loadMs)]);
  if (meta.tokensEstimated) rows.push(["Output tokens", "estimated from text length"]);
  if (meta.provider) rows.push(["Via", meta.provider]);
  return rows;
}

export function MessageStats({ meta }: { meta: MessageMeta | undefined }) {
  const bits = formatStats(meta);
  if (!bits.length) return null;
  const rows = statsDetails(meta);
  const line = (
    <span tabIndex={rows.length ? 0 : undefined} className="outline-none">
      {bits.join(" · ")}
    </span>
  );
  return (
    <div data-testid="message-stats" className="selectable mt-1 text-[11px] text-tertiary">
      {rows.length ? (
        <Tooltip
          side="top"
          label={
            <span data-testid="message-stats-details" className="grid grid-cols-[auto_auto] gap-x-3 gap-y-0.5 text-left">
              {rows.map(([k, v]) => (
                <span key={k} className="contents">
                  <span className="opacity-70">{k}</span>
                  <span>{v}</span>
                </span>
              ))}
            </span>
          }
        >
          {line}
        </Tooltip>
      ) : (
        line
      )}
    </div>
  );
}
