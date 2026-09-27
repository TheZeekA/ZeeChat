import type { MessageMeta } from "../../engine/types";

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

export function MessageStats({ meta }: { meta: MessageMeta | undefined }) {
  const bits = formatStats(meta);
  if (!bits.length) return null;
  const title = [
    meta?.tokensIn !== undefined ? `${meta.tokensIn.toLocaleString()} prompt tokens` : null,
    meta?.firstTokenMs !== undefined ? `first token after ${(meta.firstTokenMs / 1000).toFixed(2)}s` : null,
    meta?.tokensEstimated ? "token count estimated from text length" : null,
    meta?.provider ? `via ${meta.provider}` : null,
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <div data-testid="message-stats" title={title} className="selectable mt-1 text-[11px] text-tertiary">
      {bits.join(" · ")}
    </div>
  );
}
