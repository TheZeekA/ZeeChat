// The bottom line: keys (or a passing hint) on the left, context use on the right.

import { Box, Text } from "ink";
import { Muted } from "./lines";
import { useTheme } from "./theme";

export const KEYS_HINT = "Enter send · Esc stop · /help";

/** `<p>% context used` when the window is known, else `<n>k tokens`; empty before the first reply. */
export function contextText(used: number | undefined, limit: number | undefined): string {
  if (used === undefined || used <= 0) return "";
  if (limit && limit > 0) return `${Math.min(999, Math.round((used / limit) * 100))}% context used`;
  const k = used / 1000;
  return `${k < 10 ? Math.round(k * 10) / 10 : Math.round(k)}k tokens`;
}

export function Footer({ width, used, limit, hint }: { width: number; used?: number; limit?: number; hint?: string }) {
  const right = contextText(used, limit);
  const theme = useTheme();
  return (
    <Box width={width} justifyContent="space-between">
      {hint !== undefined ? (
        <Text color={theme("text")} wrap="truncate">
          {hint}
        </Text>
      ) : (
        <Muted wrap="truncate">{KEYS_HINT}</Muted>
      )}
      <Muted>{right}</Muted>
    </Box>
  );
}
