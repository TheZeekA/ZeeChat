// The status line: keys (or a passing hint) on the left, context use on the right. No cost: local
// and subscription models have none, and a guessed price would mislead.

import { Box, Text } from "ink";
import { Muted } from "./lines";
import { useTheme } from "./theme";

/** The keys hint, naming the stop key in use (`keybinds.stop`). */
export const keysHint = (stop = "Esc", agent?: { key: string; next: string }) =>
  `${agent ? `${agent.key} ${agent.next} · ` : ""}/ commands · @ files · ${stop} stop`;
export const KEYS_HINT = keysHint();

/** `<p>% · <n.n>k tokens` when the window is known, else `<n.n>k tokens`; empty before the first reply. */
export function contextText(used: number | undefined, limit: number | undefined): string {
  if (used === undefined || used <= 0) return "";
  const tokens = `${(used / 1000).toFixed(1)}k tokens`;
  if (limit && limit > 0) return `${Math.min(999, Math.round((used / limit) * 100))}% · ${tokens}`;
  return tokens;
}

export function Footer({
  width,
  used,
  limit,
  hint,
  stopKey,
  nextAgent,
  cycleKey = "Shift+Tab",
}: {
  width: number;
  used?: number;
  limit?: number;
  hint?: string;
  stopKey?: string;
  /** The agent the cycle key switches to next (omitted: no hint for it). */
  nextAgent?: string;
  cycleKey?: string;
}) {
  const right = contextText(used, limit);
  const theme = useTheme();
  return (
    <Box width={width} justifyContent="space-between">
      {hint !== undefined ? (
        <Text color={theme("text")} wrap="truncate">
          {hint}
        </Text>
      ) : (
        <Muted wrap="truncate">{keysHint(stopKey, nextAgent ? { key: cycleKey, next: nextAgent } : undefined)}</Muted>
      )}
      <Muted>{right}</Muted>
    </Box>
  );
}
