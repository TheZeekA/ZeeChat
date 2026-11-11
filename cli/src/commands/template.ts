// A custom command's template, filled in: `$ARGUMENTS` (everything after the command), `$1`…`$9`
// (whitespace-split, quotes keep words together), `@path` (the file, inlined like an `@file`
// mention) and `` !`command` `` (run through the shell tool, so it asks permission first; its
// output, or the denial text, is inlined). Only the template is scanned: the arguments are
// inserted as they are, and only run or read where the template puts them in a `` !`…` `` or
// after an `@` (`@$1`). Without any `$` placeholder, the arguments are added
// after the template.

export interface TemplateDeps {
  folder: string;
  readMention: (p: string) => Promise<string>;
  runShell: (cmd: string) => Promise<string>;
}

/** Arguments split on whitespace; `"…"` and `'…'` keep spaces (the quotes are dropped). */
export function splitArgs(args: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quote: string | undefined;
  let has = false;
  for (const ch of args) {
    if (quote) {
      if (ch === quote) quote = undefined;
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      has = true;
    } else if (/\s/.test(ch)) {
      if (has || cur) out.push(cur);
      cur = "";
      has = false;
    } else {
      cur += ch;
      has = true;
    }
  }
  if (has || cur) out.push(cur);
  return out;
}

const PLACEHOLDER = /\$ARGUMENTS|\$([1-9])/g;
/**
 * `` !`cmd` ``; a code span (kept, `@` not read inside it); `@path` at a word start (not an email,
 * `@"with spaces"` allowed).
 */
const TOKEN = /!`([^`\n]*)`|(`[^`\n]*`)|(?<![\w@.\\/])@("[^"\n]+"|[^\s`"]+)/g;
/** Punctuation that ends a sentence rather than the path. */
const TRAILING = /[.,;:!?)\]}'"]+$/;

export async function expandTemplate(template: string, args: string, deps: TemplateDeps): Promise<string> {
  const words = splitArgs(args);
  const fill = (s: string) => s.replace(PLACEHOLDER, (_m, n: string | undefined) => (n ? (words[Number(n) - 1] ?? "") : args));
  const usesArgs = new RegExp(PLACEHOLDER.source).test(template);

  let out = "";
  let last = 0;
  for (const m of template.matchAll(TOKEN)) {
    out += fill(template.slice(last, m.index));
    last = m.index + m[0].length;
    if (m[1] !== undefined) {
      out += await deps.runShell(fill(m[1]));
    } else if (m[2] !== undefined) {
      out += fill(m[2]);
    } else {
      let p = m[3];
      let tail = "";
      if (p.startsWith('"')) p = p.slice(1, -1);
      else {
        tail = TRAILING.exec(p)?.[0] ?? "";
        p = p.slice(0, p.length - tail.length);
      }
      // `@$1`: the path the user typed (their own text, read like an `@file` they wrote).
      p = fill(p);
      out += p.trim() ? (await deps.readMention(p)) + tail : fill(m[0]);
    }
  }
  out += fill(template.slice(last));
  if (!usesArgs && args.trim()) out = `${out.replace(/\s+$/, "")}\n\n${args.trim()}`;
  return out;
}
