// `/git`'s quick actions: the commands they run (through the session's shell tool, so each is asked
// about like the agent's own), the prompts they send, and the checks on what the user types. No
// credential is ever put on a command line, printed or kept.

import type { ShellFamily } from "../permissions/gate";
import { remoteHost, remoteKind, safeRemoteName, type GitPanelInfo, type GitRemote } from "./info";

/** Said for an action while a reply is running (as the screen says it). */
export const BUSY_TEXT = "A reply is still running: wait for it, or press Esc to stop it.";

/** Said for a changing action while the plan agent is in use. */
export const PLAN_REFUSAL = "Switch to build to change the repository (Shift+Tab).";

/** Said when Git Credential Manager can't be found. */
export const NO_GCM_TEXT = "Git Credential Manager isn't installed (it comes with Git for Windows); sign in with your git tool and try Check connection again.";

/** Said for `s` on an ssh remote. */
export const SSH_SIGN_IN_TEXT =
  "This remote uses SSH: its keys are managed outside ZeeChat (ssh-add, the files in ~/.ssh, or your SSH agent). Add your key there, then press k to check the connection.";

export const COMMIT_PROMPT = [
  "Commit the changes in this repository.",
  "1. Look at what changed: run `git status`, then `git diff` and `git diff --staged`.",
  "2. Suggest one concise Conventional Commits message (`type(scope): summary`, with a short body only if it helps).",
  "3. Before staging, explain which files you will stage and why (leave out anything that looks like a secret, build output or an unrelated change, and say so).",
  "4. Stage those files and commit with that message. Don't push.",
  "Run every git command with the shell tool, one at a time, so each goes through the usual permission prompt.",
].join("\n");

export const GITIGNORE_PROMPT = [
  "This folder was just made a git repository. Write a `.gitignore` for it.",
  "Look at the project's files first (languages, package managers, build output, editor and OS files), and make sure secrets such as `.env` files and keys are ignored.",
  "Keep it short, with a comment per group, and tell me what it ignores.",
].join("\n");

/** A PowerShell single-quoted string: nothing inside is expanded; quotes (and the typographic ones PowerShell also takes as quotes) are doubled. */
export function psQuote(s: string): string {
  return `'${s.replace(new RegExp(`['${String.fromCharCode(0x2018, 0x2019, 0x201a, 0x201b)}]`, "g"), (q) => q + q)}'`;
}

/** Characters cmd.exe gives a meaning to even inside double quotes (or that end them). */
const CMD_UNSAFE = /["%&|^<>!]/;

/**
 * `s` as one argument for the session's shell: PowerShell single quotes (`'` doubled); cmd.exe
 * double quotes, refusing what cmd would still expand inside them; a POSIX shell's single quotes
 * (each `'` closes the quotes, adds a double-quoted `'` and reopens them). Undefined when it can't be quoted safely for that shell.
 */
export function shellQuote(family: ShellFamily, s: string): string | undefined {
  if (family === "powershell") return psQuote(s);
  if (family === "cmd") return CMD_UNSAFE.test(s) ? undefined : `"${s}"`;
  return `'${s.replace(/'/g, `'"'"'`)}'`;
}

/** Why `s` can't go to this shell, or undefined. */
export function quoteProblem(family: ShellFamily, s: string): string | undefined {
  return shellQuote(family, s.trim()) === undefined ? `Your shell is cmd.exe, which can't take " % & | ^ < > or ! here; leave them out, or switch shell.program to PowerShell.` : undefined;
}

const CONTROL = new RegExp(`[\x00-\x1f\x7f-\x9f${String.fromCharCode(0x2028, 0x2029)}]`);

/** A repository URL the user typed: undefined when fine, else what is wrong. */
export function validateRemoteUrl(raw: string): string | undefined {
  const url = raw.trim();
  if (!url) return "Type the repository's URL.";
  if (CONTROL.test(url) || /[\s"'`‘’“”]/.test(url)) return "The URL can't have spaces, quotes or control characters.";
  if (url.startsWith("-")) return "The URL can't start with -.";
  if (/[&|^%<>!]/.test(url)) return "The URL can't have & | ^ % < > or !.";
  if (/^https:\/\/[^/?#]+\/\S+/i.test(url) || /^ssh:\/\/[^/?#]+\/\S+/i.test(url)) {
    if (/^https:\/\/[^/?#]*@/i.test(url)) return "Leave the user name and password out of the URL; git asks for them when it needs them.";
    return undefined;
  }
  if (/^[\w.-]+@[\w.-]+:[^/\s].*$/.test(url) || /^[\w.-]+@[\w.-]+:\/[^/].*$/.test(url)) return undefined;
  return "Use an https://…, ssh://… or git@host:path URL.";
}

/** A name or email to put in git's config: undefined when fine, else what is wrong. */
export function validateUserField(which: "name" | "email", raw: string): string | undefined {
  const v = raw.trim();
  if (!v) return which === "name" ? "Type your name." : "Type your email address.";
  if (CONTROL.test(v)) return "No control characters, please.";
  if (v.length > 200) return "That's too long.";
  if (which === "email" && !/^[^\s<>@]+@[^\s<>@]+$/.test(v)) return "That doesn't look like an email address.";
  if (v.includes('"')) return 'No double quotes ("), please.';
  if (which === "name" && /[<>]/.test(v)) return "The name can't have < or >.";
  return undefined;
}

/** The remote a push, pull, check or sign-in uses: the upstream's, else origin, else the first. */
export function pickRemote(info: GitPanelInfo): GitRemote | undefined {
  if (info.kind !== "repo" || !info.remotes?.length) return undefined;
  const up = info.upstream;
  if (up) {
    const hit = [...info.remotes].sort((a, b) => b.name.length - a.name.length).find((r) => up.startsWith(`${r.name}/`));
    if (hit) return hit;
  }
  return info.remotes.find((r) => r.name === "origin") ?? info.remotes[0];
}

const SAFE_BRANCH = /^[\w./-]+$/;

/** `p`: the push command, or why there is none. */
export function pushCommand(info: GitPanelInfo, family: ShellFamily = "powershell"): { command: string } | { error: string } {
  if (info.kind !== "repo") return { error: "This folder isn't a repository." };
  if (info.upstream) return { command: "git push" };
  const origin = info.remotes?.find((r) => r.name === "origin");
  if (!origin) return { error: "Nothing to push to: no upstream branch and no origin (press r to connect a repository)." };
  if (!info.branch || info.detached || !SAFE_BRANCH.test(info.branch) || info.branch.startsWith("-")) return { error: "Switch to a branch first: there's no branch to push." };
  const b = shellQuote(family, info.branch);
  if (b === undefined) return { error: "This branch's name can't be passed to your shell; push it with your git tool." };
  return { command: `git push -u origin ${b}` };
}

/** `l`: the pull command, or why there is none. */
export function pullCommand(info: GitPanelInfo): { command: string } | { error: string } {
  if (info.kind !== "repo") return { error: "This folder isn't a repository." };
  if (!info.upstream) return { error: "This branch has no upstream to pull from (push it first with p)." };
  return { command: "git pull --ff-only" };
}

/** `r`: `git remote add origin <url>`, or `set-url` when origin exists. */
export function connectCommand(info: GitPanelInfo, url: string, family: ShellFamily = "powershell"): { command: string; replaces: boolean } | { error: string } {
  const replaces = info.kind === "repo" && !!info.remotes?.some((r) => r.name === "origin");
  const q = shellQuote(family, url.trim());
  if (q === undefined) return { error: quoteProblem(family, url)! };
  return { command: `git remote ${replaces ? "set-url" : "add"} origin ${q}`, replaces };
}

/** `u`: the two `git config` commands. */
export function userCommands(name: string, email: string, global: boolean, family: ShellFamily = "powershell"): { commands: string[] } | { error: string } {
  const scope = global ? "--global " : "";
  const n = shellQuote(family, name.trim());
  const e = shellQuote(family, email.trim());
  if (n === undefined || e === undefined) return { error: quoteProblem(family, n === undefined ? name : email)! };
  return { commands: [`git config ${scope}user.name ${n}`, `git config ${scope}user.email ${e}`] };
}

/** `s`: how to sign in again for this remote. */
export type ReconnectPlan = { kind: "command"; command: string; via: "github" | "fetch" } | { kind: "explain"; text: string };

export function reconnectPlan(remote: GitRemote, hasCredentialManager: boolean): ReconnectPlan {
  const kind = remoteKind(remote.url);
  if (kind === "ssh") return { kind: "explain", text: SSH_SIGN_IN_TEXT };
  if (kind === "other" || !safeRemoteName(remote.name)) return { kind: "explain", text: `ZeeChat can't sign in to ${remote.name}'s kind of URL; sign in with your git tool.` };
  if (!hasCredentialManager) return { kind: "explain", text: NO_GCM_TEXT };
  if (remoteHost(remote.url) === "github.com") return { kind: "command", command: "git credential-manager github login", via: "github" };
  // GCM reads `credential.interactive` like GCM_INTERACTIVE, in any shell.
  return { kind: "command", command: `git -c credential.interactive=always fetch --dry-run ${remote.name}`, via: "fetch" };
}
