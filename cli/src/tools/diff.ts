import { formatPatch, structuredPatch } from "diff";

/**
 * A unified diff of `before` → `after` for the permission prompt, plus the added/removed line
 * counts. Compared with line endings unified so a CRLF file does not show `\r` noise; edits never
 * change the endings of lines they do not touch.
 */
export function makeDiff(name: string, before: string, after: string): { diff: string; added: number; removed: number } {
  const lf = (s: string) => s.replace(/\r\n/g, "\n");
  const patch = structuredPatch(name, name, lf(before), lf(after), undefined, undefined, { context: 3 });
  let added = 0;
  let removed = 0;
  for (const h of patch.hunks) {
    for (const l of h.lines) {
      if (l.startsWith("+")) added++;
      else if (l.startsWith("-")) removed++;
    }
  }
  return { diff: formatPatch(patch), added, removed };
}

export const changeSummary = (added: number, removed: number) => `+${added} −${removed} lines`;
