// Splits a text stream into `text` and `reasoning` segments using <think>…</think> tags.
// Handles tags that arrive split across deltas by holding back a possible tag prefix.
//
// Orphan `</think>`: some chat templates (DeepSeek-R1 distills, QwQ…) put `<think>` into the prompt, so
// the stream starts inside the reasoning and only the closing tag arrives. When no `<think>` was seen
// and a `</think>` shows up early in the stream (outside code), everything before it was reasoning:
// the splitter emits a `retro` marker ("the text emitted so far was reasoning") and carries on.

import type { StreamEvent } from "./types";

export interface ThinkSegment {
  /** `retro`: everything emitted as `text` so far was actually reasoning (text is empty). */
  kind: "text" | "reasoning" | "retro";
  text: string;
}

const OPEN = "<think>";
const CLOSE = "</think>";
/** An orphan `</think>` only counts within this many characters of the stream start. */
export const ORPHAN_CLOSE_WINDOW = 32_000;

/** Length of the longest suffix of `s` that is a proper prefix of `tag`. */
const partialTagSuffix = (s: string, tag: string): number => {
  const max = Math.min(s.length, tag.length - 1);
  for (let n = max; n > 0; n--) {
    if (tag.startsWith(s.slice(s.length - n))) return n;
  }
  return 0;
};

/** True when `before` (all text preceding a `</think>`) leaves it inside a code fence or inline code. */
function looksQuoted(before: string): boolean {
  const fences = before.split("```").length - 1;
  if (fences % 2 === 1) return true;
  const prev = before[before.length - 1];
  return prev === "`" || prev === '"' || prev === "'" || prev === "\\";
}

export function createThinkSplitter() {
  let inThink = false;
  let pending = ""; // unconsumed tail that may be the start of a tag
  /** Still looking for an orphan `</think>` (no `<think>` yet, inside the window). */
  let orphanWatch = true;
  /** Text emitted so far while watching (for the code-fence check and the window). */
  let seenText = "";

  const emit = (out: ThinkSegment[], kind: "text" | "reasoning", text: string) => {
    if (!text) return;
    const last = out[out.length - 1];
    if (last && last.kind === kind) last.text += text;
    else out.push({ kind, text });
  };
  const emitText = (out: ThinkSegment[], text: string) => {
    emit(out, "text", text);
    if (!orphanWatch) return;
    seenText += text;
    if (seenText.length > ORPHAN_CLOSE_WINDOW) {
      orphanWatch = false;
      seenText = "";
    }
  };

  return {
    push(delta: string): ThinkSegment[] {
      const out: ThinkSegment[] = [];
      let s = pending + delta;
      pending = "";
      for (;;) {
        if (inThink) {
          const idx = s.indexOf(CLOSE);
          if (idx !== -1) {
            emit(out, "reasoning", s.slice(0, idx));
            s = s.slice(idx + CLOSE.length);
            inThink = false;
            continue;
          }
          const hold = partialTagSuffix(s, CLOSE);
          emit(out, "reasoning", s.slice(0, s.length - hold));
          pending = s.slice(s.length - hold);
          return out;
        }
        const open = s.indexOf(OPEN);
        const close = orphanWatch ? s.indexOf(CLOSE) : -1;
        if (close !== -1 && (open === -1 || close < open)) {
          const before = s.slice(0, close);
          if (seenText.length + before.length <= ORPHAN_CLOSE_WINDOW && !looksQuoted(seenText + before)) {
            orphanWatch = false;
            if (seenText) out.push({ kind: "retro", text: "" });
            seenText = "";
            emit(out, "reasoning", before);
            s = s.slice(close + CLOSE.length);
            continue;
          }
          // Quoted or too late: plain text; stop watching once past the window.
          emitText(out, s.slice(0, close + CLOSE.length));
          s = s.slice(close + CLOSE.length);
          continue;
        }
        if (open !== -1) {
          emitText(out, s.slice(0, open));
          orphanWatch = false;
          seenText = "";
          s = s.slice(open + OPEN.length);
          inThink = true;
          continue;
        }
        const hold = Math.max(partialTagSuffix(s, OPEN), orphanWatch ? partialTagSuffix(s, CLOSE) : 0);
        emitText(out, s.slice(0, s.length - hold));
        pending = s.slice(s.length - hold);
        return out;
      }
    },
    flush(): ThinkSegment[] {
      const out: ThinkSegment[] = [];
      if (pending) emit(out, inThink ? "reasoning" : "text", pending);
      pending = "";
      return out;
    },
  };
}

/** Maps splitter segments to adapter stream events. */
export function* thinkEvents(segs: ThinkSegment[]): Generator<StreamEvent> {
  for (const seg of segs) {
    if (seg.kind === "retro") yield { type: "retro_reasoning" };
    else yield { type: seg.kind, delta: seg.text };
  }
}
