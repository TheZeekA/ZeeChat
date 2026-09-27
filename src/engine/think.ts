// Splits a text stream into `text` and `reasoning` segments using <think>…</think> tags.
// Handles tags that arrive split across deltas by holding back a possible tag prefix.

export interface ThinkSegment {
  kind: "text" | "reasoning";
  text: string;
}

const OPEN = "<think>";
const CLOSE = "</think>";

export function createThinkSplitter() {
  let inThink = false;
  let pending = ""; // unconsumed tail that may be the start of a tag

  /** Length of the longest suffix of `s` that is a proper prefix of `tag`. */
  const partialTagSuffix = (s: string, tag: string): number => {
    const max = Math.min(s.length, tag.length - 1);
    for (let n = max; n > 0; n--) {
      if (tag.startsWith(s.slice(s.length - n))) return n;
    }
    return 0;
  };

  const emit = (out: ThinkSegment[], kind: ThinkSegment["kind"], text: string) => {
    if (!text) return;
    const last = out[out.length - 1];
    if (last && last.kind === kind) last.text += text;
    else out.push({ kind, text });
  };

  return {
    push(delta: string): ThinkSegment[] {
      const out: ThinkSegment[] = [];
      let s = pending + delta;
      pending = "";
      for (;;) {
        const tag = inThink ? CLOSE : OPEN;
        const idx = s.indexOf(tag);
        if (idx !== -1) {
          emit(out, inThink ? "reasoning" : "text", s.slice(0, idx));
          s = s.slice(idx + tag.length);
          inThink = !inThink;
          continue;
        }
        const hold = partialTagSuffix(s, tag);
        emit(out, inThink ? "reasoning" : "text", s.slice(0, s.length - hold));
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
