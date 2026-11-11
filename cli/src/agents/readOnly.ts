// The plan agent's shell (Global Constraints): a command runs only when every part starts with one
// of the read-only commands below and a settings allow rule or saved approval allows it, never
// after a prompt. The splitter already refuses redirection, sub-expressions and the call operator.

import { hasGitOutputOption, splitCommand, words } from "../permissions/match";

/** The commands plan may run (case-insensitive), each followed by nothing or its arguments. */
export const PLAN_SHELL_COMMANDS = ["git status", "git diff", "git log", "dir", "Get-ChildItem", "Get-Content"] as const;

export const PLAN_SHELL_REFUSAL =
  "Error: plan mode can only run read-only commands that an allow rule permits (git status, git diff, git log, dir, Get-ChildItem, Get-Content). Ask the user to switch to build (Shift+Tab).";

const LIST = PLAN_SHELL_COMMANDS.map((c) => c.toLowerCase());

/** A word as the program gets it: PowerShell removes quotes and backticks inside it. */
const bare = (w: string) => w.replace(/["'`]/g, "").toLowerCase();

/**
 * True for one part that may run in plan: it starts with a list entry (as whole words), and has
 * no option a check could miss. `git diff`/`git log` write a file with `--output` (quoted or
 * abbreviated too), a quoted option is refused outright (nothing on the list needs one), and
 * `Get-Content -Wait` would hold the turn until the shell timeout.
 */
function readOnlyPart(part: string): boolean {
  const p = part.replace(/\s+/g, " ").trim().toLowerCase();
  const entry = LIST.find((c) => p === c || p.startsWith(`${c} `));
  if (!entry) return false;
  if (hasGitOutputOption(part)) return false;
  const ws = words(part);
  if (ws.some((w) => /["']/.test(w) && bare(w).startsWith("-"))) return false;
  if (entry === "get-content" && ws.some((w) => isWaitParam(bare(w)))) return false;
  return true;
}

/** `-Wait` or an abbreviation PowerShell accepts for it (`-Wai`, `-Wa`), with or without `:value`. */
function isWaitParam(w: string): boolean {
  const name = w.split(":")[0];
  return name.length >= "-wa".length && "-wait".startsWith(name);
}

/** True when every part of `command` is a read-only command plan may run (see readOnlyPart). */
export function isReadOnlyCommand(command: string): boolean {
  const parts = splitCommand(command);
  if (!parts || parts.length === 0) return false;
  return parts.every(readOnlyPart);
}
