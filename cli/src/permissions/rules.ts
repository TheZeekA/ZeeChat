// Permission rules from the settings files (spec "Permissions"): `pattern: allow | ask | deny` per
// tool, or one effect for every use of a tool. Deny beats ask beats allow across every file; allow
// rules count only from trusted files. Shell commands are matched per part with round 1's splitter,
// and only PowerShell commands that split cleanly can be allowed.

import path from "node:path";
import picomatch from "picomatch";
import type { Effect, ZSettings } from "../settings/schema";
import { hasRunnerOption, isBlanketRule, RUNTIME_NAMES, splitCommand } from "./match";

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

/** Every rule a layer has, in file order. */
export function ruleEntries(layer: RuleLayer): RuleEntry[] {
  const out: RuleEntry[] = [];
  for (const [tool, v] of Object.entries(layer.rules ?? {})) {
    if (typeof v === "string") out.push({ tool, pattern: tool, effect: v, bare: true });
    else for (const [pattern, effect] of Object.entries(v)) out.push({ tool, pattern, effect, bare: false });
  }
  return out;
}

/** A layer's rules for `tool`; `write` falls back to `edit` when the layer has no `write` key. */
function rulesFor(layer: RuleLayer, tool: RuleTool): RuleEntry[] {
  const perms = layer.rules;
  if (!perms) return [];
  const key = tool === "write" && perms.write === undefined ? "edit" : tool;
  const v = perms[key];
  if (v === undefined) return [];
  if (typeof v === "string") return [{ tool: key, pattern: key, effect: v, bare: true }];
  return Object.entries(v).map(([pattern, effect]) => ({ tool: key, pattern, effect, bare: false }));
}

const norm = (s: string) => s.replace(/\s+/g, " ").trim();

/** `*` matches any characters, spaces included; nothing else is special. Case-insensitive. */
function wildcard(pattern: string): RegExp {
  const body = norm(pattern)
    .split("*")
    .map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join(".*");
  return new RegExp(`^${body}$`, "is");
}

const slashes = (s: string) => s.replace(/\\/g, "/");
const isAbsolute = (s: string) => /^[a-z]:\//i.test(s) || s.startsWith("/");

/**
 * The runtime a shell allow pattern would hand over whole (`"node*"`, `"git *"`, `"*"`), if any.
 * Round 1 never offers or honours a one-word rule for these; a pattern is held to the same bar.
 */
function blanketRuntime(pattern: string): string | undefined {
  const stripped = pattern.replace(/[\s*]+$/, "").trim();
  if (stripped && isBlanketRule(stripped)) {
    return path.win32.basename(stripped.replace(/^["']|["']$/g, "")).toLowerCase().replace(/\.(exe|com|bat|cmd)$/, "");
  }
  const re = wildcard(pattern);
  return RUNTIME_NAMES.find((r) => re.test(`${r} -e x`));
}

/** A shell allow rule that would hand over a whole runtime: warned about and never honoured. */
export function isRefusedAllow(e: RuleEntry): boolean {
  return e.tool === "shell" && e.effect === "allow" && blanketRuntime(e.bare ? "*" : e.pattern) !== undefined;
}

/** Warnings for a layer's rules that are refused (and never honoured by `evaluate`). */
export function validateRules(layer: RuleLayer): string[] {
  const out: string[] = [];
  for (const e of rulesFor(layer, "shell")) {
    if (e.effect !== "allow") continue;
    const rt = blanketRuntime(e.bare ? "*" : e.pattern);
    if (rt) out.push(`${layer.source}: "${e.pattern}" would allow any ${rt} command; name the full command instead.`);
  }
  return out;
}

/** The command's parts for deny/ask checks: the splitter's, or a rough split when it gives up. */
function shellPieces(cmd: string): string[] {
  const parts = splitCommand(cmd) ?? cmd.split(/[;&|\r\n]+/);
  return [...new Set([cmd, ...parts].map(norm).filter(Boolean))];
}

/** Whether rule `e` covers `subject` (for a path tool: a folder-relative or absolute `/` path). */
function covers(tool: RuleTool, e: RuleEntry, subject: string): boolean {
  if (tool === "edit" || tool === "write" || tool === "read") {
    const abs = isAbsolute(subject);
    // A bare allow never reaches outside the folder: that takes a rule naming the path.
    if (e.bare) return !(abs && e.effect === "allow");
    const pattern = slashes(e.pattern);
    if (isAbsolute(pattern) !== abs) return false;
    return picomatch.isMatch(subject, pattern, { nocase: true, dot: true });
  }
  if (e.bare) return true;
  if (tool === "mcp") return picomatch.isMatch(subject, e.pattern, { nocase: true, dot: true });
  return wildcard(e.pattern).test(norm(subject));
}

/**
 * The settings' verdict on one use of a tool: any matching deny, else any matching ask, else a
 * matching allow from a trusted layer, else nothing (the caller falls back to round-1 rules).
 */
export function evaluate(tool: RuleTool, subject: string, layers: RuleLayer[], shellIsPowerShell: boolean): RuleHit {
  const shell = tool === "shell";
  const subj = shell ? subject : tool === "edit" || tool === "write" || tool === "read" ? slashes(subject) : subject.trim();
  const pieces = shell ? shellPieces(subj) : [subj];

  for (const effect of ["deny", "ask"] as const) {
    for (const layer of layers) {
      for (const e of rulesFor(layer, tool)) {
        if (e.effect !== effect) continue;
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
  const usable = allows.filter(({ e }) => !blanketRuntime(e.bare ? "*" : e.pattern));
  let first: { e: RuleEntry; source: string } | undefined;
  for (const part of parts) {
    if (hasRunnerOption(part)) return {};
    const a = usable.find(({ e }) => wildcard(e.pattern).test(norm(part)));
    if (!a) return {};
    first ??= a;
  }
  return first ? { effect: "allow", rule: first.e.pattern, source: first.source } : {};
}
