// Turning a markdown reply into something worth listening to: markup stripped, code blocks skipped, and
// split into sentence-sized chunks so speech can start before the whole reply is synthesised.

/** Plain spoken text of a markdown reply. Code blocks, math blocks, reasoning and citations are left out. */
export function speakableText(md: string): string {
  let t = md.replace(/\r\n?/g, "\n");
  t = t.replace(/<think>[\s\S]*?(<\/think>|$)/gi, " ");
  // fenced code (an unclosed fence runs to the end, as markdown renders it)
  t = t.replace(/^[ \t]*(`{3,}|~{3,})[^\n]*\n[\s\S]*?(^[ \t]*\1[ \t]*$|(?![\s\S]))/gm, "\n");
  t = t.replace(/\$\$[\s\S]*?\$\$/g, " ");
  t = t.replace(/<[^>\n]+>/g, " "); // html tags
  t = t.replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1"); // images → alt text
  t = t.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1"); // links → their text
  t = t.replace(/\[\d+(?:\s*,\s*\d+)*\]/g, ""); // [1] / [1, 2] citations
  t = t.replace(/https?:\/\/\S+/g, "");
  t = t.replace(/`([^`\n]+)`/g, "$1");
  const lines = t.split("\n").flatMap((line) => {
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) return [""]; // horizontal rule: a paragraph break
    if (/^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(line)) return []; // table separator
    let l = line
      .replace(/^\s{0,3}#{1,6}\s+/, "") // headings
      .replace(/^\s*>+\s?/, "") // quotes
      .replace(/^\s*(?:[-*+]|\d+[.)])\s+(\[[ xX]\]\s+)?/, ""); // list items / task boxes
    if (l.includes("|")) l = l.replace(/^\s*\|/, "").replace(/\|\s*$/, "").split("|").map((c) => c.trim()).filter(Boolean).join(", ");
    return [l];
  });
  t = lines.join("\n");
  t = t
    .replace(/(\*\*|__)(.+?)\1/g, "$2")
    .replace(/\*(\S(?:.*?\S)?)\*/g, "$1")
    .replace(/(^|\W)_(\S(?:.*?\S)?)_(?!\w)/gm, "$1$2")
    .replace(/~~(.+?)~~/g, "$1");
  t = t.replace(/\$([^$\n]+)\$/g, "$1");
  t = t.replace(/[*_#`~]+/g, " ");
  return t
    .split(/\n{2,}/)
    .map((p) =>
      p
        .split("\n")
        .map((l) => l.replace(/[ \t]+/g, " ").trim())
        .filter(Boolean)
        .join("\n"),
    )
    .filter(Boolean)
    .join("\n\n");
}

/** Chunks shorter than this are merged with the next (avoids choppy one-word requests). */
const MIN_CHUNK = 40;

/**
 * Splits speakable text into chunks of roughly one sentence (at most `maxLen` characters). Lines are kept
 * apart (list items, headings); over-long sentences are cut at clause boundaries, then at spaces.
 */
export function chunkSentences(text: string, maxLen = 280): string[] {
  const sentences: string[] = [];
  for (const line of text.split(/\n+/)) {
    let l = line.trim();
    if (!l) continue;
    // Headings and list items end without punctuation; a full stop keeps the pause when they're merged.
    if (!/[.!?…。！？:;,]["')\]]*$/.test(l)) l += ".";
    const parts = l.split(/(?<=[.!?…。！？])["')\]]*\s+/).map((s) => s.trim()).filter(Boolean);
    for (const s of parts) sentences.push(...splitLong(s, maxLen));
  }
  const out: string[] = [];
  let pending = "";
  for (const s of sentences) {
    const joined = pending ? `${pending} ${s}` : s;
    if (pending && joined.length > maxLen) {
      out.push(pending);
      pending = s;
    } else pending = joined;
    if (pending.length >= MIN_CHUNK) {
      out.push(pending);
      pending = "";
    }
  }
  if (pending) out.push(pending);
  return out;
}

function splitLong(s: string, maxLen: number): string[] {
  if (s.length <= maxLen) return [s];
  const out: string[] = [];
  let rest = s;
  while (rest.length > maxLen) {
    const window = rest.slice(0, maxLen);
    let cut = Math.max(window.lastIndexOf(", "), window.lastIndexOf("; "), window.lastIndexOf(": "));
    if (cut < maxLen / 3) cut = window.lastIndexOf(" ");
    if (cut <= 0) cut = maxLen - 1;
    out.push(rest.slice(0, cut + 1).trim());
    rest = rest.slice(cut + 1).trim();
  }
  if (rest) out.push(rest);
  return out;
}
