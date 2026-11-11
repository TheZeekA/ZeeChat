// Fuzzy matching for the file picker: the query's letters must appear in order (any case). Letters
// that start a path segment (after `/`, `.`, `-`, `_`, a space, or at the start) and letters
// right after the previous match score more; skipped letters cost a little.

const SEGMENT_START = 8;
const CONSECUTIVE = 5;
const GAP = 1;
const MAX_GAP_COST = 5;

const isBoundary = (ch: string | undefined) => ch === undefined || ch === "/" || ch === "\\" || ch === "." || ch === "-" || ch === "_" || ch === " ";

/** Whether `q` from `qi` on is a subsequence of `c` from `ci` on. */
function fits(q: string, qi: number, c: string, ci: number): boolean {
  for (; qi < q.length; qi++) {
    ci = c.indexOf(q[qi], ci);
    if (ci < 0) return false;
    ci++;
  }
  return true;
}

/** Higher is better; undefined when `query` is not a subsequence of `candidate`. */
export function fuzzyScore(query: string, candidate: string): number | undefined {
  const q = query.toLowerCase();
  if (!q) return 0;
  const c = candidate.toLowerCase();
  let score = 0;
  let prev = -1;
  let ci = 0;
  for (let qi = 0; qi < q.length; qi++) {
    const ch = q[qi];
    // Prefer a later occurrence that starts a segment when this one doesn't continue a run,
    // as long as the rest of the query still fits after it.
    let at = c.indexOf(ch, ci);
    if (at < 0) return undefined;
    if (at !== prev + 1 || prev < 0) {
      for (let k = at; k >= 0; k = c.indexOf(ch, k + 1)) {
        if (isBoundary(c[k - 1]) && fits(q, qi + 1, c, k + 1)) {
          at = k;
          break;
        }
      }
    }
    score += 1;
    if (isBoundary(c[at - 1])) score += SEGMENT_START;
    if (prev >= 0 && at === prev + 1) score += CONSECUTIVE;
    score -= Math.min(MAX_GAP_COST, (at - (prev + 1)) * GAP);
    prev = at;
    ci = at + 1;
  }
  // Shorter candidates win ties.
  return score - candidate.length / 1000;
}

/** The candidates that match, best first; equal scores keep the given order. */
export function rankPaths(query: string, candidates: string[]): string[] {
  return candidates
    .map((c, i) => ({ c, i, s: fuzzyScore(query, c) }))
    .filter((x): x is { c: string; i: number; s: number } => x.s !== undefined)
    .sort((a, b) => b.s - a.s || a.i - b.i)
    .map((x) => x.c);
}
