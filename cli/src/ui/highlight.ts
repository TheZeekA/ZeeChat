// Code highlighting for the terminal: shiki's core with its JavaScript regex engine (no Oniguruma
// WASM) and only the grammars below, imported statically so esbuild bundles them into the SEA.
//
// Tokens are coloured by theme role, not by a shiki theme: a private shiki theme gives each role a
// placeholder colour for its TextMate scopes, so shiki does the scope matching and the placeholder
// says which role a token has. The highlighter is created once, on first use; any failure gives
// plain lines. Highlighting is asynchronous: the screen draws plain lines first and swaps in the
// highlighted ones when they're ready (`codeLines`, `onHighlighted`).

import type { HighlighterCore, LanguageRegistration, ThemeRegistrationRaw } from "shiki/core";
import { clean, seg, type Line } from "./lines";
import type { Role } from "../theme/roles";

/** The grammars bundled, by shiki name. */
const GRAMMARS = [
  "typescript",
  "tsx",
  "javascript",
  "jsx",
  "json",
  "yaml",
  "python",
  "rust",
  "go",
  "csharp",
  "powershell",
  "shellscript",
  "sql",
  "html",
  "css",
  "markdown",
] as const;
type Grammar = (typeof GRAMMARS)[number];

/** Fence labels people write, to the grammar. */
const ALIASES: Record<string, Grammar> = {
  ts: "typescript",
  typescript: "typescript",
  mts: "typescript",
  cts: "typescript",
  tsx: "tsx",
  js: "javascript",
  javascript: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  node: "javascript",
  jsx: "jsx",
  json: "json",
  jsonc: "json",
  json5: "json",
  yaml: "yaml",
  yml: "yaml",
  python: "python",
  py: "python",
  rust: "rust",
  rs: "rust",
  go: "go",
  golang: "go",
  csharp: "csharp",
  cs: "csharp",
  "c#": "csharp",
  powershell: "powershell",
  pwsh: "powershell",
  ps1: "powershell",
  ps: "powershell",
  bash: "shellscript",
  sh: "shellscript",
  shell: "shellscript",
  shellscript: "shellscript",
  zsh: "shellscript",
  sql: "sql",
  html: "html",
  htm: "html",
  xhtml: "html",
  css: "css",
  markdown: "markdown",
  md: "markdown",
};

/** The grammar for a fence label (`ts`, `Python`, `c#`), or undefined (shown plain). */
export function grammarFor(lang: string | undefined): Grammar | undefined {
  return lang ? ALIASES[lang.trim().toLowerCase()] : undefined;
}

/** Scope selectors per role (shiki applies TextMate's most-specific-wins rule). */
const SCOPES: Array<[Role | undefined, string[]]> = [
  ["code_comment", ["comment", "punctuation.definition.comment"]],
  ["code_string", ["string", "punctuation.definition.string", "constant.character.escape", "string.regexp", "markup.inline.raw", "markup.fenced_code"]],
  ["code_number", ["constant.numeric"]],
  [
    "code_keyword",
    ["keyword", "storage", "constant.language", "variable.language", "entity.name.tag", "support.constant", "markup.heading", "punctuation.definition.heading"],
  ],
  // Operators and punctuation that sit under `keyword` stay in the text colour.
  [undefined, ["keyword.operator", "punctuation.separator", "punctuation.terminator"]],
  [
    "code_function",
    [
      "entity.name.function",
      "support.function",
      "meta.function-call.generic",
      "entity.name.type",
      "entity.name.class",
      "support.class",
      "support.type.property-name",
      "entity.other.attribute-name",
    ],
  ],
];

/** Placeholder colours: index in SCOPES + 1, as #0000NN. The default text colour is #ffffff. */
const TEXT = "#ffffff";
const placeholder = (i: number) => `#0000${(i + 1).toString(16).padStart(2, "0")}`;
const ROLE_OF = new Map<string, Role | undefined>(SCOPES.map(([role], i) => [placeholder(i), role]));

const ROLE_THEME: ThemeRegistrationRaw = {
  name: "zeechat-roles",
  type: "dark",
  fg: TEXT,
  bg: "#000000",
  settings: [{ settings: { foreground: TEXT, background: "#000000" } }, ...SCOPES.map(([, scope], i) => ({ scope, settings: { foreground: placeholder(i) } }))],
};

async function createDefault(): Promise<HighlighterCore> {
  const [{ createHighlighterCore }, { createJavaScriptRegexEngine }, langs] = await Promise.all([
    import("shiki/core"),
    import("shiki/engine/javascript"),
    loadGrammars(),
  ]);
  return createHighlighterCore({ themes: [ROLE_THEME], langs, engine: createJavaScriptRegexEngine({ forgiving: true }) });
}

// Static imports (esbuild inlines `import()` of a bundled module into the CommonJS bundle; nothing
// is required from disk at run time).
async function loadGrammars(): Promise<LanguageRegistration[][]> {
  const mods = await Promise.all([
    import("shiki/langs/typescript.mjs"),
    import("shiki/langs/tsx.mjs"),
    import("shiki/langs/javascript.mjs"),
    import("shiki/langs/jsx.mjs"),
    import("shiki/langs/json.mjs"),
    import("shiki/langs/yaml.mjs"),
    import("shiki/langs/python.mjs"),
    import("shiki/langs/rust.mjs"),
    import("shiki/langs/go.mjs"),
    import("shiki/langs/csharp.mjs"),
    import("shiki/langs/powershell.mjs"),
    import("shiki/langs/shellscript.mjs"),
    import("shiki/langs/sql.mjs"),
    import("shiki/langs/html.mjs"),
    import("shiki/langs/css.mjs"),
    import("shiki/langs/markdown.mjs"),
  ]);
  return mods.map((m) => m.default);
}

type Factory = () => Promise<HighlighterCore>;
let factory: Factory | undefined;
let created: Promise<HighlighterCore | undefined> | undefined;

function highlighter(): Promise<HighlighterCore | undefined> {
  created ??= (async () => {
    try {
      return await (factory ?? createDefault)();
    } catch {
      return undefined;
    }
  })();
  return created;
}

/** Tests: replace how the highlighter is made (undefined: the real one), and forget all results. */
export function _setHighlighterFactory(f: Factory | undefined): void {
  factory = f;
  created = undefined;
  cache.clear();
  recent.length = 0;
  queue.clear();
}

/** Above this, a block is shown plain: highlighting it would hold up the screen. */
const MAX_CODE = 100_000;

const cleanCode = (code: string) => code.replace(/\r\n?/g, "\n").split("\n").map(clean).join("\n");
const plainLines = (code: string): Line[] => code.split("\n").map((l) => [seg(l)]);

function tokenize(h: HighlighterCore, code: string, lang: Grammar): Line[] {
  const tokens = h.codeToTokensBase(code, { lang, theme: ROLE_THEME.name!, tokenizeMaxLineLength: 2000, tokenizeTimeLimit: 500 });
  const lines = tokens.map((line) => {
    const out: Line = [];
    for (const t of line) {
      const role = ROLE_OF.get((t.color ?? "").toLowerCase());
      const last = out[out.length - 1];
      if (last && last.role === role) last.text += t.content;
      else out.push(role ? seg(t.content, { role }) : seg(t.content));
    }
    return out.length ? out : [seg("")];
  });
  // shiki keeps every line, but be safe: never lose or invent text.
  return lines.map((l) => l.map((s) => s.text).join("")).join("\n") === code ? lines : plainLines(code);
}

// ---- results, for the screen ----

const cache = new Map<string, Line[]>();
const CACHE_MAX = 300;
/** The latest results, to show a block that is still growing (streaming) without flicker. */
const recent: Array<{ lang: Grammar; code: string; lines: Line[] }> = [];
const RECENT_MAX = 16;
const keyOf = (code: string, lang: Grammar) => `${lang}\0${code}`;

let version = 0;
const listeners = new Set<() => void>();

/** Bumped each time a highlighted result arrives. */
export const highlightVersion = () => version;

/** Calls `fn` whenever a highlighted result arrives; returns the unsubscribe. */
export function onHighlighted(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function store(code: string, lang: Grammar, lines: Line[]): void {
  const key = keyOf(code, lang);
  if (cache.has(key)) return;
  cache.set(key, lines);
  if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value!);
  recent.unshift({ lang, code, lines });
  if (recent.length > RECENT_MAX) recent.pop();
  version++;
  for (const fn of listeners) {
    try {
      fn();
    } catch {
      // A listener's failure is not the highlighter's.
    }
  }
}

/**
 * The code (cleaned of control characters, tabs as spaces) as lines with roles. Unknown language,
 * oversized code or any failure: plain lines. Never throws.
 */
export async function highlight(code: string, lang: string | undefined): Promise<Line[]> {
  const text = cleanCode(code);
  const g = grammarFor(lang);
  if (!g || text.length > MAX_CODE) return plainLines(text);
  const hit = cache.get(keyOf(text, g));
  if (hit) return hit;
  try {
    const h = await highlighter();
    if (!h) return plainLines(text);
    const lines = tokenize(h, text, g);
    store(text, g, lines);
    return lines;
  } catch {
    return plainLines(text);
  }
}

const queue = new Map<string, { code: string; lang: Grammar }>();
let draining = false;

/** Highlights queued blocks one per turn of the event loop, newest first, skipping superseded ones. */
function drain(): void {
  if (draining) return;
  draining = true;
  setImmediate(async () => {
    try {
      const jobs = [...queue.entries()];
      const [key, job] = jobs[jobs.length - 1] ?? [];
      if (key === undefined || !job) return;
      queue.delete(key);
      // A block that grew while it waited: only its latest text is worth highlighting.
      for (const [k, j] of jobs) if (j.lang === job.lang && j.code.length < job.code.length && job.code.startsWith(j.code)) queue.delete(k);
      await highlight(job.code, job.lang);
    } finally {
      draining = false;
      if (queue.size) drain();
    }
  });
}

/** The highlighted lines if ready; else undefined, and highlighting starts. Unknown language: plain lines. */
export function highlightSync(code: string, lang: string | undefined): Line[] | undefined {
  const text = cleanCode(code);
  const g = grammarFor(lang);
  if (!g || text.length > MAX_CODE) return plainLines(text);
  const key = keyOf(text, g);
  const hit = cache.get(key);
  if (hit) return hit;
  if (!queue.has(key)) {
    queue.set(key, { code: text, lang: g });
    drain();
  }
  return undefined;
}

/**
 * `zeechat --dev-highlight` (hidden): one line per language, `lang: role:text …` for a small sample,
 * so a build can show its bundled grammars and regex engine work inside the SEA.
 */
export async function highlightReport(): Promise<string> {
  const samples: Array<[string, string]> = [
    ["ts", 'const n: number = 42; // answer\nfunction f() { return "s"; }'],
    ["python", "def f():\n    return 'x'  # c"],
    ["powershell", "$x = 'hi' # c"],
    ["sql", "SELECT 1 FROM t"],
  ];
  let out = "";
  for (const [lang, code] of samples) {
    const lines = await highlight(code, lang);
    const tokens = lines.flat().filter((s) => s.text.trim() !== "");
    out += `${lang}: ${tokens.map((s) => `${s.role ?? "text"}:${s.text.trim()}`).join(" ")}\n`;
  }
  return out;
}

/**
 * Lines to draw for a code block now: highlighted when ready; while not, the highlighted lines of an
 * earlier, shorter version of the same block (a block still streaming in) for the lines that are
 * already complete, the rest plain. `pending`: a better result is on its way.
 */
export function codeLines(code: string, lang: string | undefined): { lines: Line[]; pending: boolean } {
  const ready = highlightSync(code, lang);
  if (ready) return { lines: ready, pending: false };
  const text = cleanCode(code);
  const g = grammarFor(lang);
  const all = plainLines(text);
  let best: (typeof recent)[number] | undefined;
  for (const r of recent) if (r.lang === g && text.startsWith(r.code) && (!best || r.code.length > best.code.length)) best = r;
  if (!best) return { lines: all, pending: true };
  const done = Math.max(0, best.lines.length - 1);
  return { lines: [...best.lines.slice(0, done), ...all.slice(done)], pending: true };
}
