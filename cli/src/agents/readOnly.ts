// The plan agent's shell (Global Constraints): a command runs only when every part starts with one
// of the read-only commands below and a settings allow rule or saved approval allows it, never
// after a prompt. The splitter already refuses redirection, sub-expressions and the call operator.

import { splitCommand } from "../permissions/match";

/** The commands plan may run (case-insensitive), each followed by nothing or its arguments. */
export const PLAN_SHELL_COMMANDS = ["git status", "git diff", "git log", "dir", "Get-ChildItem", "Get-Content"] as const;

export const PLAN_SHELL_REFUSAL =
  "Error: plan mode can only run read-only commands that an allow rule permits (git status, git diff, git log, dir, Get-ChildItem, Get-Content). Ask the user to switch to build (Shift+Tab).";

const LIST = PLAN_SHELL_COMMANDS.map((c) => c.toLowerCase());

/** `git diff`/`git log` can write their output to a file with `--output`. */
const WRITES = /(?:^|\s)--output(?:[=\s]|$)/i;

/** True when every part of `command` starts with a plan list entry (as whole words) and writes nothing. */
export function isReadOnlyCommand(command: string): boolean {
  const parts = splitCommand(command);
  if (!parts || parts.length === 0) return false;
  return parts.every((part) => {
    const p = part.replace(/\s+/g, " ").trim().toLowerCase();
    if (WRITES.test(p)) return false;
    return LIST.some((c) => p === c || p.startsWith(`${c} `));
  });
}
