// Labels for the overflow policy picker (General tab and Chat settings).

import type { OverflowPolicy } from "../../engine/types";

export const OVERFLOW_LABELS: Record<OverflowPolicy, string> = {
  truncate: "Leave out oldest messages",
  summarize: "Summarize oldest messages",
  stop: "Stop and ask",
};

export const OVERFLOW_POLICIES = Object.keys(OVERFLOW_LABELS) as OverflowPolicy[];

export const OVERFLOW_HINT =
  "When the chat outgrows the context window. Pinned messages and your latest message are always kept; summaries are written by the chat's model.";
