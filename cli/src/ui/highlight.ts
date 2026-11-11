// Code highlighting for the terminal: shiki's core with its JavaScript regex engine (no Oniguruma
// WASM) and only the grammars below, imported statically so esbuild bundles them into the SEA.
//
// Tokens are coloured by theme role, not by a shiki theme: a private shiki theme gives each role a
// placeholder colour for its TextMate scopes, so shiki does the scope matching and the placeholder
// says which role a token has. The highlighter is created once, on first use; any failure gives
// plain lines. Highlighting is asynchronous: the screen draws plain lines first and swaps in the
// highlighted ones when they're ready (`codeLines`, `onHighlighted`).

import type { HighlighterCore, LanguageRegistration, ThemeRegistrationRaw } from "shiki/core";
import { EncodedTokenMetadata, INITIAL, type StateStack } from "shiki/textmate";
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

/** File extension (lower case) to the fence label for its grammar. */
const EXTENSIONS: Record<string, string> = {
  ts: "ts",
  tsx: "tsx",
  js: "js",
  jsx: "jsx",
  mjs: "mjs",
  cjs: "cjs",
  json: "json",
  yml: "yml",
  yaml: "yaml",
  py: "py",
  rs: "rs",
  go: "go",
  cs: "cs",
  ps1: "ps1",
  psm1: "ps1",
  sh: "sh",
  bash: "bash",
  sql: "sql",
  html: "html",
  htm: "htm",
  css: "css",
  md: "md",
};

/** The fence label for a file's extension (`src/a.TS` is `ts`), or undefined (shown plain). */
export function langForPath(file: string | undefined): string | undefined {
  const name = file?.split(/[\\/]/).pop() ?? "";
  const dot = name.lastIndexOf(".");
  return dot > 0 || (dot === 0 && name.length > 1) ? EXTENSIONS[name.slice(dot + 1).toLowerCase()] : undefined;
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
    } catch (e) {
      // Every block is then plain, which would otherwise look like a bug in the colours.
      failed = (e instanceof Error ? e.message : String(e)).replace(/\s+/g, " ").slice(0, 200) || "unknown error";
      notify?.(failed);
      return undefined;
    }
  })();
  return created;
}

let failed: string | undefined;
let notify: ((reason: string) => void) | undefined;

/**
 * Calls `fn` once with the reason if the highlighter couldn't be made (at once if it already
 * couldn't), so the screen can say code is shown plain. `undefined` removes the listener.
 */
export function onHighlightFailure(fn: ((reason: string) => void) | undefined): void {
  notify = fn;
  if (fn && failed !== undefined) {
    notify = undefined;
    fn(failed);
  }
}

/** Tests: replace how the highlighter is made (undefined: the real one), and forget all results. */
export function _setHighlighterFactory(f: Factory | undefined): void {
  factory = f;
  created = undefined;
  failed = undefined;
  cache.clear();
  streamCache.clear();
  recent.length = 0;
  queue.clear();
  if (streamTimer) clearTimeout(streamTimer);
  streamTimer = undefined;
  lastStream = 0;
  runs = 0;
}

// Tokenizing runs on the main thread, and a crafted block can make TextMate regexes crawl (measured
// before this limit: 98 KB of `<a a a` in TypeScript took 24 s in one call, keys dead meanwhile).
// So a block is tokenized line by line, carrying the grammar state: each line has a time limit,
// the work gives way to the event loop every CHUNK_MS, and after TOTAL_MS the remaining lines stay
// plain. Bigger blocks aren't highlighted at all.
/** Above either of these, a block is shown plain. */
export const MAX_CODE = 20_000;
export const MAX_CODE_LINES = 500;
/** The longest the screen waits on tokenizing at a time. */
export const CHUNK_MS = 50;
/** One block's total tokenizing time; the lines after it stay plain. */
export const TOTAL_MS = 250;
/** TextMate's limit for one line (checked between regex matches). */
const LINE_LIMIT_MS = 20;
/** The same in a grammar's first block, while its regexes are being compiled. */
const COLD_LINE_LIMIT_MS = 100;
/** Lines longer than this are shown plain. */
const MAX_LINE = 400;

const cleanCode = (code: string) => code.replace(/\r\n?/g, "\n").split("\n").map(clean).join("\n");
const plainLines = (code: string): Line[] => code.split("\n").map((l) => [seg(l)]);
const tooBig = (text: string) => text.length > MAX_CODE || text.split("\n", MAX_CODE_LINES + 1).length > MAX_CODE_LINES;

/** One line's TextMate tokens (start offset, metadata pairs) as segments with roles. */
function toLine(line: string, tokens: Uint32Array, colorMap: string[]): Line {
  const out: Line = [];
  for (let j = 0; j < tokens.length; j += 2) {
    const text = line.slice(tokens[j], j + 2 < tokens.length ? tokens[j + 2] : line.length);
    if (!text) continue;
    const role = ROLE_OF.get((colorMap[EncodedTokenMetadata.getForeground(tokens[j + 1])] ?? "").toLowerCase());
    const last = out[out.length - 1];
    if (last && last.role === role) last.text += text;
    else out.push(role ? seg(text, { role }) : seg(text));
  }
  // Be safe: never lose or invent text.
  return out.map((s) => s.text).join("") === line ? out : [seg(line)];
}

const yieldToLoop = () => new Promise<void>((r) => setImmediate(r));

async function tokenize(h: HighlighterCore, code: string, lang: Grammar): Promise<Line[]> {
  const { colorMap } = h.setTheme(ROLE_THEME.name!);
  const grammar = h.getLanguage(lang);
  const src = code.split("\n");
  const out: Line[] = [];
  let state: StateStack = INITIAL;
  let spent = 0;
  let chunkStart = performance.now();
  for (let i = 0; i < src.length; i++) {
    const line = src[i];
    let now = performance.now();
    if (spent + (now - chunkStart) > TOTAL_MS) {
      out.push(...src.slice(i).map((l) => [seg(l)]));
      break;
    }
    if (now - chunkStart > CHUNK_MS) {
      spent += now - chunkStart;
      await yieldToLoop();
      now = chunkStart = performance.now();
    }
    if (line === "" || line.length > MAX_LINE) {
      out.push([seg(line)]);
      continue;
    }
    // A grammar's regexes are compiled on first use, which eats into a line's limit: a grammar's
    // first block gets a longer limit, and one more try. A warm grammar can still meet a rule it
    // hasn't compiled yet (`const` after `let`: the line then came out plain, and was kept so), so
    // a line that ran out of time gets one more try with the long limit; the regexes it compiled
    // stay compiled. A crafted line still costs at most both limits, inside the block's budget.
    const cold = !warmed.get(h)?.has(lang);
    let r = grammar.tokenizeLine2(line, state, cold ? COLD_LINE_LIMIT_MS : LINE_LIMIT_MS);
    if (r.stoppedEarly) r = grammar.tokenizeLine2(line, state, COLD_LINE_LIMIT_MS);
    state = r.ruleStack;
    out.push(r.stoppedEarly ? [seg(line)] : toLine(line, r.tokens, colorMap));
  }
  if (!warmed.has(h)) warmed.set(h, new Set());
  warmed.get(h)!.add(lang);
  return out;
}

/** Grammars that have tokenized a block (their common regexes are compiled). */
const warmed = new WeakMap<HighlighterCore, Set<Grammar>>();

// ---- results, for the screen ----

/** Finished (closed) blocks, least recently used first. */
const cache = new Map<string, Line[]>();
const CACHE_MAX = 300;
/** Blocks still streaming in (no closing fence yet): only their latest few texts. */
const streamCache = new Map<string, Line[]>();
const STREAM_CACHE_MAX = 8;
/** The latest results, to show a block that is still growing (streaming) without flicker. */
const recent: Array<{ lang: Grammar; code: string; lines: Line[] }> = [];
const RECENT_MAX = 16;
const keyOf = (code: string, lang: Grammar) => `${lang}\0${code}`;

function cacheGet(map: Map<string, Line[]>, key: string): Line[] | undefined {
  const hit = map.get(key);
  if (hit) {
    map.delete(key);
    map.set(key, hit);
  }
  return hit;
}

function cachePut(map: Map<string, Line[]>, key: string, lines: Line[], max: number): void {
  map.delete(key);
  map.set(key, lines);
  if (map.size > max) map.delete(map.keys().next().value!);
}

let version = 0;
const listeners = new Set<() => void>();

/** Bumped each time a highlighted result arrives. */
export const highlightVersion = () => version;

/** Calls `fn` whenever a highlighted result arrives; returns the unsubscribe. */
export function onHighlighted(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** Keeps a result (a failure's plain lines too, so it isn't tried again) and tells the screen. */
function store(code: string, lang: Grammar, lines: Line[], streaming: boolean): void {
  cachePut(streaming ? streamCache : cache, keyOf(code, lang), lines, streaming ? STREAM_CACHE_MAX : CACHE_MAX);
  if (lines.some((l) => l.some((s) => s.role))) {
    recent.unshift({ lang, code, lines });
    if (recent.length > RECENT_MAX) recent.pop();
  }
  version++;
  for (const fn of listeners) {
    try {
      fn();
    } catch {
      // A listener's failure is not the highlighter's.
    }
  }
}

let runs = 0;
/** Tests: how many blocks were tokenized, and how many results each cache holds. */
export const _stats = () => ({ runs, cache: cache.size, stream: streamCache.size });

/** Tokenizes (within the budget); any failure gives plain lines. */
async function compute(text: string, g: Grammar): Promise<Line[]> {
  runs++;
  try {
    const h = await highlighter();
    return h ? await tokenize(h, text, g) : plainLines(text);
  } catch {
    return plainLines(text);
  }
}

/**
 * The code (cleaned of control characters, tabs as spaces) as lines with roles. Unknown language,
 * oversized code or any failure: plain lines; past the time budget, the rest of the lines plain.
 * Never throws.
 */
export async function highlight(code: string, lang: string | undefined): Promise<Line[]> {
  const text = cleanCode(code);
  const g = grammarFor(lang);
  if (!g || tooBig(text)) return plainLines(text);
  const key = keyOf(text, g);
  const hit = cacheGet(cache, key);
  if (hit) return hit;
  const lines = await compute(text, g);
  if (!cache.has(key)) store(text, g, lines, false);
  return lines;
}

interface Job {
  code: string;
  lang: Grammar;
  streaming: boolean;
}
const queue = new Map<string, Job>();
let draining = false;
/** When streaming blocks were last highlighted; they're done at most every STREAM_EVERY_MS. */
let lastStream = 0;
let streamTimer: NodeJS.Timeout | undefined;
export const STREAM_EVERY_MS = 250;

/**
 * Highlights queued blocks one per turn of the event loop, newest first. A streaming block waits
 * until STREAM_EVERY_MS have passed since the last one, and only its latest text is done (the
 * shorter versions it replaced are dropped).
 */
function drain(): void {
  if (draining) return;
  const jobs = [...queue.entries()];
  const ready = jobs.filter(([, j]) => !j.streaming);
  const wait = lastStream + STREAM_EVERY_MS - performance.now();
  if (ready.length === 0 && jobs.length > 0 && wait > 0) {
    streamTimer ??= setTimeout(() => {
      streamTimer = undefined;
      drain();
    }, wait);
    streamTimer.unref?.();
    return;
  }
  const pick = ready.length ? ready[ready.length - 1] : jobs[jobs.length - 1];
  if (!pick) return;
  draining = true;
  setImmediate(async () => {
    try {
      const [key, job] = pick;
      queue.delete(key);
      for (const [k, j] of queue) if (j.lang === job.lang && j.code.length < job.code.length && job.code.startsWith(j.code)) queue.delete(k);
      if (job.streaming) lastStream = performance.now();
      const map = job.streaming ? streamCache : cache;
      if (!map.has(key)) store(job.code, job.lang, await compute(job.code, job.lang), job.streaming);
    } finally {
      draining = false;
      if (queue.size) drain();
    }
  });
}

function request(code: string, lang: Grammar, streaming: boolean): void {
  const key = keyOf(code, lang);
  if (queue.has(key)) return;
  // A streaming block replaces its own earlier, shorter text in the queue.
  if (streaming) for (const [k, j] of queue) if (j.streaming && j.lang === lang && code.startsWith(j.code)) queue.delete(k);
  queue.set(key, { code, lang, streaming });
  drain();
}

/** The highlighted lines if ready; else undefined, and highlighting starts. Unknown language: plain lines. */
export function highlightSync(code: string, lang: string | undefined): Line[] | undefined {
  const text = cleanCode(code);
  const g = grammarFor(lang);
  if (!g || tooBig(text)) return plainLines(text);
  const key = keyOf(text, g);
  const hit = cacheGet(cache, key);
  if (hit) return hit;
  request(text, g, false);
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
 * already complete, the rest plain. `pending`: a better result is on its way. `streaming`: the
 * block has no closing fence yet; it is highlighted at most every STREAM_EVERY_MS and its
 * results aren't kept with the finished blocks'.
 */
export function codeLines(code: string, lang: string | undefined, streaming = false): { lines: Line[]; pending: boolean } {
  const text = cleanCode(code);
  const g = grammarFor(lang);
  if (!g || tooBig(text)) return { lines: plainLines(text), pending: false };
  const key = keyOf(text, g);
  const done = cacheGet(cache, key) ?? (streaming ? cacheGet(streamCache, key) : undefined);
  if (done) return { lines: done, pending: false };
  request(text, g, streaming);
  return { lines: partial(text, g), pending: true };
}

/** The highlighted lines of the longest earlier version of `text` for its finished lines, the rest plain. */
function partial(text: string, g: Grammar): Line[] {
  const all = plainLines(text);
  let best: (typeof recent)[number] | undefined;
  for (const r of recent) if (r.lang === g && text.startsWith(r.code) && (!best || r.code.length > best.code.length)) best = r;
  if (!best) return all;
  const done = Math.max(0, best.lines.length - 1);
  return [...best.lines.slice(0, done), ...all.slice(done)];
}
