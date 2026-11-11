// Permission rules from the settings files (spec "Permissions"): `pattern: allow | ask | deny` per
// tool, or one effect for every use of a tool. Deny beats ask beats allow across every file; allow
// rules count only from trusted files. Shell commands are matched per part with round 1's splitter,
// and only PowerShell commands that split cleanly can be allowed.

import picomatch from "picomatch";
import type { Effect, ZSettings } from "../settings/schema";
import { commandName, hasCodeFlag, hasGitOutputOption, hasRunnerOption, isBlanketRule, isRuntime, splitCommand, words } from "./match";

export type { Effect };

export type RuleTool = "shell" | "edit" | "write" | "read" | "mcp" | "fetch_url" | "web_search";

export interface RuleLayer {
  /** The settings file the rules came from. */
  source: string;
  /** Allow rules count only from a trusted file (the global file, or a trusted project's). */
  trusted: boolean;
  rules: ZSettings["permissions"];
}

export interface RuleHit {
  effect?: Effect;
  rule?: string;
  source?: string;
}

export interface RuleEntry {
  tool: string;
  /** The pattern, or the tool's name for a bare value (`"fetch_url": "ask"`). */
  pattern: string;
  effect: Effect;
  bare: boolean;
}

function entriesOf(perms: NonNullable<ZSettings["permissions"]>, key: string): RuleEntry[] {
  const v = perms[key];
  if (v === undefined) return [];
  if (typeof v === "string") return [{ tool: key, pattern: key, effect: v, bare: true }];
  return Object.entries(v).map(([pattern, effect]) => ({ tool: key, pattern, effect, bare: false }));
}

/** Every rule a layer has, in file order. */
export function ruleEntries(layer: RuleLayer): RuleEntry[] {
  const perms = layer.rules ?? {};
  return Object.keys(perms).flatMap((k) => entriesOf(perms, k));
}

/**
 * A layer's rules for `tool`. Write rules add to the edit rules, never replace them: edit deny and
 * ask rules always apply to writes; edit allow rules only when the layer has no `write` key.
 */
function rulesFor(layer: RuleLayer, tool: RuleTool): RuleEntry[] {
  const perms = layer.rules;
  if (!perms) return [];
  if (tool !== "write") return entriesOf(perms, tool);
  if (perms.write === undefined) return entriesOf(perms, "edit");
  return [...entriesOf(perms, "write"), ...entriesOf(perms, "edit").filter((e) => e.effect !== "allow")];
}

const norm = (s: string) => s.replace(/\s+/g, " ").trim();

/**
 * `*` matches any characters, spaces included; nothing else is special. Case-insensitive. With
 * `wordTail` (allow rules), a final `*` straight after a word character only adds whole words:
 * `"git status*"` matches `git status` and `git status -s` but not `git statusfoo`.
 */
function wildcard(pattern: string, wordTail = false): RegExp {
  let p = norm(pattern);
  let tail = "";
  if (wordTail && /\w\*$/.test(p)) {
    p = p.slice(0, -1);
    tail = "(?:\\s.*)?";
  }
  const body = p
    .split("*")
    .map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join(".*");
  return new RegExp(`^${body}${tail}$`, "is");
}

const slashes = (s: string) => s.replace(/\\/g, "/");
const isAbsolute = (s: string) => /^[a-z]:\//i.test(s) || s.startsWith("/");

/**
 * Why a shell allow pattern is refused, if it is: it names a RUNTIMES program (any path or
 * extension) without a second literal word before the first `*` (`"node*"`, `"node *.js"`,
 * `"git *"`), or its first word has a wildcard (`"*"`, `"* --version"`). Round 1 never honours a
 * one-word rule for these programs; a pattern is held to the same bar. Returns what it would allow.
 */
function refusedShellAllow(pattern: string): string | undefined {
  const p = norm(pattern);
  // Words as the splitter sees them, so a quoted program path ("C:\Program Files\...") is one word.
  const first = words(p)[0] ?? "";
  const program = first.replace(/\*+$/, "");
  const literal = words(p.split("*")[0]);
  // For a runtime the second literal word must be a subcommand or script, not an option (`py -3 *`).
  const optionSecond = literal.length >= 2 && /^["']?[-/]/.test(literal[1]);
  if (program && isRuntime(program) && (first.includes("*") || literal.length < 2 || optionSecond || isBlanketRule(literal.join(" ")))) {
    return `any ${commandName(program)} command`;
  }
  // A one-word pattern like "Get-Content*" ends in the word tail (see `wildcard`): it adds whole
  // words after one named program, so its star is no wildcard in the program name.
  const wordTailOnly = first === p && /\w\*$/.test(p) && p.indexOf("*") === p.length - 1;
  if (!first || (first.includes("*") && !wordTailOnly)) return "any command";
  return undefined;
}

/** A shell allow rule that would hand over a whole program: warned about and never honoured. */
export function isRefusedAllow(e: RuleEntry): boolean {
  return e.tool === "shell" && e.effect === "allow" && refusedShellAllow(e.bare ? "*" : e.pattern) !== undefined;
}

/** Warnings for a layer's rules that are refused (and never honoured by `evaluate`). */
export function validateRules(layer: RuleLayer): string[] {
  const out: string[] = [];
  for (const e of rulesFor(layer, "shell")) {
    if (e.effect !== "allow") continue;
    const what = refusedShellAllow(e.bare ? "*" : e.pattern);
    if (what) out.push(`${layer.source}: "${e.pattern}" would allow ${what}; name the full command instead.`);
  }
  return out;
}

/** The command's parts for deny/ask checks: the splitter's, or a rough split when it gives up. */
function shellPieces(cmd: string): string[] {
  const parts = splitCommand(cmd) ?? cmd.split(/[;&|\r\n]+/);
  return [...new Set([cmd, ...parts].map(norm).filter(Boolean))];
}

/** A URL as rules see it: lower-case host, no default port, no user name or password. */
function normalUrl(s: string): string {
  try {
    const u = new URL(s.trim());
    u.username = "";
    u.password = "";
    return u.href;
  } catch {
    return s.trim();
  }
}

/**
 * A fetch_url pattern normalised like the URLs it is matched against: the literal part before the
 * first `*` is parsed when it can be (lower-case host, no default port or user info). A prefix with
 * no path (`"https://evil.com*"`) gets no `/` added, so the pattern never matches less.
 */
function normalUrlPattern(pattern: string): string {
  const p = pattern.trim();
  const star = p.indexOf("*");
  const prefix = star < 0 ? p : p.slice(0, star);
  const rest = star < 0 ? "" : p.slice(star);
  try {
    const u = new URL(prefix);
    if (!u.host) return p;
    u.username = "";
    u.password = "";
    let n = u.href;
    if (star >= 0 && /^[a-z][a-z0-9+.-]*:\/\/[^/?#]*$/i.test(prefix) && n.endsWith("/")) n = n.slice(0, -1);
    return n + rest;
  } catch {
    return p;
  }
}

const GLOB = { nocase: true, dot: true } as const;
const GLOB_CHARS = /[*?[\]{}()!+@]/;

/**
 * A path pattern with no glob characters that names a folder covers everything in it: `"secrets"`
 * covers `secrets/x` and (no `/`, so at any depth) `a/secrets/x`; `"src/gen"` covers `src/gen/x`.
 */
function literalCovers(subject: string, pattern: string, anchored: boolean): boolean {
  const s = subject.toLowerCase();
  const p = pattern.toLowerCase().replace(/\/+$/, "");
  if (!p) return false;
  if (!p.includes("/") && !anchored) return s.split("/").includes(p);
  return s === p || s.startsWith(p + "/");
}

/**
 * A path pattern as written, `\` read as `/`; a leading `./` (or `.\`) means "from the project
 * folder": it is dropped, and the pattern is anchored there (`"./secrets"` is the top `secrets`
 * folder, `"./*.env"` the top folder's `.env` files) instead of matching at any depth.
 */
function pathPattern(pattern: string): { pattern: string; anchored: boolean } {
  const p = slashes(pattern.trim());
  const stripped = p.replace(/^(?:\.\/+)+/, "");
  return { pattern: stripped, anchored: stripped !== p };
}

/** Whether rule `e` covers `subject` (for a path tool: a folder-relative or absolute `/` path). */
function covers(tool: RuleTool, e: RuleEntry, subject: string): boolean {
  if (tool === "edit" || tool === "write" || tool === "read") {
    const abs = isAbsolute(subject);
    // A bare allow never reaches outside the folder: that takes a rule naming the path.
    if (e.bare) return !(abs && e.effect === "allow");
    const { pattern, anchored } = pathPattern(e.pattern);
    if (isAbsolute(pattern) !== abs) return false;
    if (!GLOB_CHARS.test(pattern)) return literalCovers(subject, pattern, anchored);
    // A pattern without a `/` (`"*.lock"`) matches the file name at any depth (unless `./` anchors it).
    return picomatch.isMatch(subject, pattern, { ...GLOB, basename: !anchored && !pattern.includes("/") });
  }
  if (e.bare) return true;
  if (tool === "mcp") {
    // A settings-file server's tools are `mcp__settings_<name>__…`; `mcp__<name>__…` names them too.
    const short = /^mcp__settings_/i.test(subject) ? `mcp__${subject.slice("mcp__settings_".length)}` : undefined;
    return picomatch.isMatch(subject, e.pattern, GLOB) || (short !== undefined && picomatch.isMatch(short, e.pattern, GLOB));
  }
  if (tool === "fetch_url") return wildcard(normalUrlPattern(e.pattern)).test(subject);
  return wildcard(e.pattern).test(norm(subject));
}

/**
 * The settings' verdict on one use of a tool: any matching deny, else any matching ask, else a
 * matching allow from a trusted layer, else nothing (the caller falls back to round-1 rules).
 */
export function evaluate(tool: RuleTool, subject: string, layers: RuleLayer[], shellIsPowerShell: boolean): RuleHit {
  const shell = tool === "shell";
  const subj = shell
    ? subject
    : tool === "edit" || tool === "write" || tool === "read"
      ? slashes(subject)
      : tool === "fetch_url"
        ? normalUrl(subject)
        : subject.trim();
  const pieces = shell ? shellPieces(subj) : [subj];

  for (const effect of ["deny", "ask"] as const) {
    for (const layer of layers) {
      for (const e of rulesFor(layer, tool)) {
        if (e.effect !== effect) continue;
        // Deny and ask keep the broad `*` (any characters), so they never match less.
        const hit = shell ? e.bare || pieces.some((p) => wildcard(e.pattern).test(p)) : covers(tool, e, subj);
        if (hit) return { effect, rule: e.pattern, source: layer.source };
      }
    }
  }

  const allows = layers.filter((l) => l.trusted).flatMap((l) => rulesFor(l, tool).filter((e) => e.effect === "allow").map((e) => ({ e, source: l.source })));
  if (!shell) {
    const a = allows.find(({ e }) => covers(tool, e, subj));
    return a ? { effect: "allow", rule: a.e.pattern, source: a.source } : {};
  }

  if (!shellIsPowerShell) return {};
  const parts = splitCommand(subj);
  if (!parts || parts.length === 0) return {};
  const usable = allows.filter(({ e }) => !isRefusedAllow(e));
  let first: { e: RuleEntry; source: string } | undefined;
  for (const part of parts) {
    // npm runner options, interpreter code options (`node -e`) and git writing to a file always ask.
    if (hasRunnerOption(part) || hasCodeFlag(part) || hasGitOutputOption(part)) return {};
    const a = usable.find(({ e }) => wildcard(e.pattern, true).test(norm(part)));
    if (!a) return {};
    first ??= a;
  }
  return first ? { effect: "allow", rule: first.e.pattern, source: first.source } : {};
}
