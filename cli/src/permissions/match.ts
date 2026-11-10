// The PowerShell command matcher behind "always allow this command in this folder".
//
// It is deliberately conservative: `splitCommand` only splits commands it fully understands
// and returns null for everything else, and a null means "ask the user". It never has to
// parse PowerShell correctly; it only has to never call something safe that isn't.

import path from "node:path";

/** Programs that run their arguments as code. A rule for them would allow anything. */
const INTERPRETERS = new Set([
  "powershell",
  "pwsh",
  "powershell_ise",
  "cmd",
  "bash",
  "sh",
  "wsl",
  "iex",
  "invoke-expression",
  "invoke-command",
  "icm",
  "start-process",
  "saps",
  "start",
  "start-job",
  "sajb",
  "invoke-item",
  "ii",
]);

/** Quotes and dashes PowerShell also accepts ("smart" quotes, en/em dashes). Rejected outright. */
const LOOKALIKES = /[\u2018\u2019\u201a\u201b\u201c\u201d\u201e\u2013\u2014\u2015]/;
/** Control characters other than tab, LF and CR. */
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

/**
 * Splits a command into its parts on `;`, `&&`, `||`, `|` and newlines outside quotes.
 * Returns null when the command can't be auto-allowed: anything that can run code inside an
 * argument (`$`, `(`, `{`, `@(`, backticks), redirection, the `&` call/background operator,
 * dot-sourcing, comments, `--%`, unbalanced or smart quotes, or an interpreter (`pwsh -c`).
 */
export function splitCommand(cmd: string): string[] | null {
  if (LOOKALIKES.test(cmd) || CONTROL.test(cmd)) return null;
  const parts: string[] = [];
  let cur = "";
  let quote: "'" | '"' | null = null;
  const push = () => {
    const p = cur.trim();
    if (p) parts.push(p);
    cur = "";
  };

  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i];
    const next = cmd[i + 1];
    // Escape character and line continuation, inside double quotes and out.
    if (c === "`") return null;
    // npm, npx, yarn and friends are .cmd shims, and PowerShell hands their arguments to
    // cmd.exe without quoting them safely: `npm test "a&calc"` runs calc. So cmd.exe's
    // special characters (and line breaks) are refused even inside quotes.
    if (quote && /[&|<>^\r\n]/.test(c)) return null;

    if (quote === "'") {
      // Single quotes are literal; '' is an escaped quote, which the toggle handles.
      cur += c;
      if (c === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      // Double quotes expand $x, $(...) and ${...}.
      if (c === "$") return null;
      cur += c;
      if (c === '"') quote = null;
      continue;
    }

    switch (c) {
      case "'":
      case '"':
        quote = c;
        cur += c;
        continue;
      case ";":
      case "\n":
      case "\r":
        push();
        continue;
      case "|":
        if (next === "|") i++;
        push();
        continue;
      case "&":
        if (next !== "&") return null; // call operator or background job
        i++;
        push();
        continue;
      case "@": {
        // @(...), @{...}, here-strings, and @splatting at the start of a token.
        const prev = cur[cur.length - 1];
        if (next === "(" || next === "{" || next === '"' || next === "'") return null;
        if (prev === undefined || /\s/.test(prev)) return null;
        cur += c;
        continue;
      }
      case "$": // variables, $(...), ${...}, $x.Method()
      case "(": // sub-expressions in argument mode
      case ")":
      case "{": // script blocks
      case "}":
      case ">": // redirection, including 2>&1, *>, 3>
      case "<":
      case "#": // comments can hide a quote from PowerShell but not from us
      case "^": // cmd.exe's escape, reaching it through .cmd shims
        return null;
      default:
        cur += c;
    }
  }
  if (quote) return null;
  push();

  for (const part of parts) {
    const w = words(part);
    if (w.includes("--%")) return null; // stop-parsing: the rest goes to the program verbatim
    if (w[0] === ".") return null; // dot-sourcing
    if (INTERPRETERS.has(commandName(w[0]))) return null;
  }
  return parts;
}

/** The rule offered for "always allow": the first word, plus the second when it is a plain word. */
export function suggestRule(part: string): string {
  const w = words(part);
  if (w.length === 0) return "";
  if (w.length > 1 && /^[a-z][\w-]*$/i.test(w[1])) return `${w[0]} ${w[1]}`;
  return w[0];
}

/**
 * True only if the command splits cleanly and every part is a rule or a rule followed by more
 * words. The first word compares case-insensitively; `npm testing` does not match `npm test`.
 */
export function isAllowed(cmd: string, rules: string[]): boolean {
  const parts = splitCommand(cmd);
  if (!parts || parts.length === 0) return false;
  const ruleWords = rules.map(words).filter((w) => w.length > 0);
  return parts.every((part) => {
    const w = words(part);
    return ruleWords.some((r) => matches(w, r));
  });
}

function matches(part: string[], rule: string[]): boolean {
  if (part.length < rule.length) return false;
  if (part[0].toLowerCase() !== rule[0].toLowerCase()) return false;
  for (let i = 1; i < rule.length; i++) if (part[i] !== rule[i]) return false;
  return true;
}

/** Splits on whitespace outside quotes. */
function words(s: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quote: string | null = null;
  for (const c of s) {
    if (quote) {
      cur += c;
      if (c === quote) quote = null;
    } else if (c === "'" || c === '"') {
      quote = c;
      cur += c;
    } else if (/\s/.test(c)) {
      if (cur) out.push(cur);
      cur = "";
    } else {
      cur += c;
    }
  }
  if (cur) out.push(cur);
  return out;
}

/** `C:\Windows\System32\cmd.exe` and `"pwsh.exe"` → `cmd`, `pwsh`. */
function commandName(word: string): string {
  const bare = word.replace(/^["']|["']$/g, "");
  return path.win32.basename(bare).toLowerCase().replace(/\.(exe|com|bat|cmd)$/, "");
}
