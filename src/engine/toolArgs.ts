// Accumulates streamed tool-call fragments (id/name once, argument JSON in pieces)
// and parses the arguments only once the stream is complete. Small local models often emit
// almost-JSON (code fences, trailing commas, single quotes, Python literals); `parseLenientJson`
// repairs the unambiguous cases before giving up.

export interface ToolCallFragment {
  id?: string;
  name?: string;
  argsDelta: string;
  index?: number;
  signature?: string;
}

export interface CompletedToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
  /** Provider thought signature (Gemini), passed through untouched. */
  signature?: string;
  parseError?: string;
  /** The arguments only parsed after lenient repair. */
  repaired?: true;
}

interface Slot {
  key: string;
  order: number;
  id?: string;
  name?: string;
  args: string;
  signature?: string;
}

let counter = 0;
export const newCallId = () => `call_${Date.now().toString(36)}_${(counter++).toString(36)}`;

const PY_LITERALS: Record<string, string> = { True: "true", False: "false", None: "null" };

/** Strips a surrounding Markdown code fence (```json … ```). */
function stripFences(s: string): string {
  const m = /^```[a-zA-Z0-9_-]*\s*\n?([\s\S]*?)\n?\s*```$/.exec(s.trim());
  return m ? m[1].trim() : s.trim();
}

const nextNonSpace = (s: string, i: number) => {
  while (i < s.length && /\s/.test(s[i])) i++;
  return i;
};

/** Escapes raw control characters (models emit literal newlines inside strings). */
const escapeControl = (ch: string) =>
  ch === "\n" ? "\\n" : ch === "\r" ? "\\r" : ch === "\t" ? "\\t" : `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`;

/**
 * Rewrites almost-JSON into JSON, outside of strings only: single-quoted strings → double-quoted,
 * unquoted keys → quoted, Python True/False/None → true/false/null, trailing commas dropped,
 * raw control characters inside strings escaped. Anything else is copied as is (JSON.parse decides).
 */
export function normalizeJsonish(src: string): string {
  let out = "";
  let i = 0;
  const n = src.length;
  while (i < n) {
    const c = src[i];
    if (c === '"' || c === "'") {
      // A string: copy its content, re-quoted with double quotes.
      let body = "";
      i++;
      while (i < n && src[i] !== c) {
        const ch = src[i];
        if (ch === "\\" && i + 1 < n) {
          const next = src[i + 1];
          // \' is not a JSON escape; inside a single-quoted string it just means '.
          body += next === "'" ? "'" : ch + next;
          i += 2;
          continue;
        }
        if (ch === '"') body += '\\"';
        else if (ch < " ") body += escapeControl(ch);
        else body += ch;
        i++;
      }
      i++; // closing quote (or end of input)
      out += `"${body}"`;
      continue;
    }
    if (/[A-Za-z_$]/.test(c)) {
      let j = i;
      while (j < n && /[A-Za-z0-9_$]/.test(src[j])) j++;
      const word = src.slice(i, j);
      const after = nextNonSpace(src, j);
      if (src[after] === ":") out += JSON.stringify(word);
      else out += PY_LITERALS[word] ?? word;
      i = j;
      continue;
    }
    if (c === ",") {
      const after = nextNonSpace(src, i + 1);
      if (src[after] === "}" || src[after] === "]") {
        i++;
        continue;
      }
    }
    out += c;
    i++;
  }
  return out;
}

/**
 * JSON.parse, then the repairs above when strict parsing fails. A JSON string holding an object
 * (double-encoded arguments) is unwrapped. Throws the original parse error when nothing helps.
 */
export function parseLenientJson(raw: string): { value: unknown; repaired: boolean } {
  let strictError: Error;
  try {
    return unwrap(JSON.parse(raw), false);
  } catch (e) {
    strictError = e as Error;
  }
  const candidates = [stripFences(raw)];
  candidates.push(normalizeJsonish(candidates[0]));
  for (const c of candidates) {
    try {
      return unwrap(JSON.parse(c), true);
    } catch {
      // next candidate
    }
  }
  throw strictError;
}

function unwrap(value: unknown, repaired: boolean): { value: unknown; repaired: boolean } {
  if (typeof value === "string" && /^\s*\{/.test(value)) {
    try {
      return { value: JSON.parse(value), repaired: true };
    } catch {
      // a plain string after all
    }
  }
  return { value, repaired };
}

export function createToolCallAccumulator() {
  const slots = new Map<string, Slot>();
  let last: Slot | undefined;

  return {
    push(f: ToolCallFragment): void {
      let key: string;
      if (f.index !== undefined) key = `i:${f.index}`;
      else if (f.id) key = `id:${f.id}`;
      else if (last) key = last.key;
      else key = `i:0`;

      let slot = slots.get(key);
      if (!slot) {
        slot = { key, order: f.index ?? slots.size, args: "" };
        slots.set(key, slot);
      }
      if (f.id) slot.id = f.id;
      if (f.name) slot.name = f.name;
      if (f.signature) slot.signature = f.signature;
      slot.args += f.argsDelta ?? "";
      last = slot;
    },

    finish(): CompletedToolCall[] {
      return [...slots.values()]
        .sort((a, b) => a.order - b.order)
        .map((s) => {
          const out: CompletedToolCall = { id: s.id ?? newCallId(), name: s.name ?? "", args: {} };
          if (s.signature) out.signature = s.signature;
          const raw = s.args.trim();
          if (raw === "") return out;
          try {
            const { value, repaired } = parseLenientJson(raw);
            if (value && typeof value === "object" && !Array.isArray(value)) {
              out.args = value as Record<string, unknown>;
              if (repaired) out.repaired = true;
            } else out.parseError = "the arguments are not a JSON object";
          } catch (e) {
            out.parseError = `the arguments are not valid JSON (${(e as Error).message})`;
          }
          return out;
        });
    },
  };
}
