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
/**
 * Control characters other than tab, LF and CR, and U+0085 (NEL): PowerShell breaks words on it
 * but JS `\s` doesn't, so `git diff HEAD<NEL>--output=x` would look like one word to the checks.
 */
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u0085]/;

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
  // A hand-edited permissions.json can't allow a whole runtime either.
  const ruleWords = rules.filter((r) => !isBlanketRule(r)).map(words).filter((w) => w.length > 0);
  return parts.every((part) => {
    const w = words(part);
    return ruleWords.some((r) => matches(w, r));
  });
}

/**
 * Programs whose arguments can run arbitrary code (`node -e`, `git -c alias.x=!cmd`,
 * `npm exec`). A one-word rule for one of them would allow anything, so it is never offered
 * and never honoured; two-word rules such as `npm test` and `git status` are fine.
 */
const RUNTIMES = new Set([
  "node",
  "python",
  "python3",
  "py",
  "ruby",
  "perl",
  "php",
  "deno",
  "bun",
  "npx",
  "pnpx",
  "bunx",
  "dotnet",
  "java",
  "cscript",
  "wscript",
  "mshta",
  "rundll32",
  "regsvr32",
  "msbuild",
  "forfiles",
  "schtasks",
  "git",
  "npm",
  "yarn",
  "pnpm",
]);

/** True for a one-word rule naming a program that runs code (see RUNTIMES). */
export function isBlanketRule(rule: string): boolean {
  const w = words(rule);
  return w.length === 1 && RUNTIMES.has(commandName(w[0]));
}

const PACKAGE_MANAGERS = new Set(["npm", "yarn", "pnpm"]);
/** Package-manager options that choose what runs (`--script-shell=calc.exe`). */
const RUNNER_OPTIONS = ["script-shell", "node-options", "userconfig", "globalconfig"];

/**
 * True for an option word that npm could read as a runner option. Quotes are removed first
 * (PowerShell strips them before npm sees the word), and since npm's parser accepts
 * unambiguous abbreviations, any dashed name of 2+ characters that is a prefix of a runner
 * option (`--script-sh`, `--us`) is refused, as is one that extends it (`--userconfigX`).
 */
function isRunnerOption(word: string): boolean {
  const m = /^-+([^=]*)/.exec(word.toLowerCase());
  if (!m) return false;
  const name = m[1];
  return RUNNER_OPTIONS.some((o) => (name.length >= 2 && o.startsWith(name)) || name.startsWith(o));
}

/** True for a package-manager command part carrying a runner option: it is never auto-allowed. */
export function hasRunnerOption(part: string): boolean {
  return runnerOptionIn(words(part));
}

function runnerOptionIn(part: string[]): boolean {
  if (part.length === 0 || !PACKAGE_MANAGERS.has(commandName(part[0]))) return false;
  const bare = part.map((w) => w.replace(/["']/g, ""));
  const end = bare.indexOf("--");
  const own = end === -1 ? bare : bare.slice(0, end);
  return own.some(isRunnerOption);
}

/**
 * Interpreter options that run code given on the command line or load extra code (`node -e`,
 * `python -c`, `node --require x`), compared case-insensitively, with attached values
 * (`--require=x`, `-c'print(1)'`). git and the package managers are left out: their risky options
 * come before the subcommand (which a two-word rule fixes) or are the runner options above.
 */
const CODE_LONG = /^--(eval|exec|require|import|loader|experimental-loader|print)/;
// dotnet's -c is the build configuration and it has no inline-code option.
const NO_CODE_FLAG_CHECK = new Set(["git", "npm", "yarn", "pnpm", "dotnet"]);

/** True when `word` names one of RUNTIMES (with or without a path or `.exe`/`.cmd`). */
export function isRuntime(word: string): boolean {
  return RUNTIMES.has(commandName(word));
}

/**
 * True for an interpreter command carrying an option that runs inline or extra code anywhere in
 * it (`-e`, `-c`, `--eval=…`, `--require`, or a short-option cluster like `-pe`): never auto-allowed.
 */
export function hasCodeFlag(part: string): boolean {
  return codeFlagIn(words(part));
}

function codeFlagIn(part: string[]): boolean {
  if (part.length === 0) return false;
  const name = commandName(part[0]);
  if (!RUNTIMES.has(name) || NO_CODE_FLAG_CHECK.has(name)) return false;
  // PowerShell removes quotes inside a word (`-"e"`, `--"eval"=1` reach the program as `-e`,
  // `--eval=1`), so every quote and backtick goes before the checks.
  const bare = part.slice(1).map((raw) => raw.replace(/["'`]/g, "").toLowerCase());
  // Subcommands that run code typed on the command line.
  if ((name === "deno" && (bare[0] === "eval" || bare[0] === "repl")) || (name === "bun" && bare[0] === "repl")) return true;
  return bare.some((w) => {
    if (CODE_LONG.test(w)) return true;
    // A short option or cluster whose leading letters include a code-running one, whatever is
    // attached after them: -e, -c'print(1)', -r./x.js, -pe, -Ic.
    const short = /^-([a-z]+)/.exec(w);
    return short !== null && /[ecmpr]/.test(short[1]);
  });
}

/**
 * True for a git command with an option that writes its output to a file (`git diff --output=x`,
 * `git format-patch --output-directory d`): never auto-allowed, whatever rule covers the command.
 * Quotes and backticks are removed first (PowerShell drops them: `"--output=x"` reaches git as
 * `--output=x`), and any abbreviation git would accept (`--out=x`) counts.
 */
export function hasGitOutputOption(part: string): boolean {
  return gitOutputIn(words(part));
}

const OUTPUT_LONG = "--output-directory";

function gitOutputIn(part: string[]): boolean {
  if (part.length === 0 || commandName(part[0]) !== "git") return false;
  return part.slice(1).some((raw) => {
    const name = raw.replace(/["'`]/g, "").toLowerCase().split("=")[0];
    return name.length >= "--ou".length && OUTPUT_LONG.startsWith(name);
  });
}

/**
 * The rules "Always allow `<rules>` in this project" offers for `command`, or undefined when no
 * first-words rule could cover it safely: it can't be split, a part's rule would name a whole
 * runtime (`python`, `node`), or a part has an option no rule ever allows (`node -e`,
 * `npm --script-shell`, `git diff --output`). Then only the exact text can be approved.
 */
export function alwaysRules(command: string): string[] | undefined {
  const parts = splitCommand(command);
  if (!parts || parts.length === 0) return undefined;
  if (parts.some((p) => hasRunnerOption(p) || hasCodeFlag(p) || hasGitOutputOption(p))) return undefined;
  const rules = [...new Set(parts.map(suggestRule).filter(Boolean))];
  if (rules.length === 0 || rules.some(isBlanketRule)) return undefined;
  return rules;
}

/**
 * The text an exact-command approval is saved and compared as: trimmed, runs of spaces and tabs
 * collapsed to one space, nothing else changed (case, quotes, line breaks and other characters
 * stay), so a saved approval never covers a different command. A line break separates commands in
 * PowerShell, so it is never folded into a space.
 */
export function exactCommand(command: string): string {
  return command.replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, "").replace(/[ \t]+/g, " ");
}

function matches(part: string[], rule: string[]): boolean {
  if (runnerOptionIn(part) || codeFlagIn(part) || gitOutputIn(part)) return false;
  if (part.length < rule.length) return false;
  if (part[0].toLowerCase() !== rule[0].toLowerCase()) return false;
  for (let i = 1; i < rule.length; i++) if (part[i] !== rule[i]) return false;
  return true;
}

/** Splits on whitespace outside quotes. */
export function words(s: string): string[] {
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
export function commandName(word: string): string {
  const bare = word.replace(/^["']|["']$/g, "");
  return path.win32.basename(bare).toLowerCase().replace(/\.(exe|com|bat|cmd)$/, "");
}
