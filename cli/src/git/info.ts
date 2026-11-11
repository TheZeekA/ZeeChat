// `/git`: what the repository panel shows (read-only), and the connection check.
//
// git runs only through the hardened path of `ui/gitStatus.ts` (the header's mark): git by absolute
// path, SAFE_GIT_FLAGS (no fsmonitor, no hooks, no optional locks), GIT_DIR/GIT_WORK_TREE pinned to
// the repository checked here, GIT_NO_LAZY_FETCH, no system config or attributes, and not at all
// when the repository could name a filter driver (`mayRunFilters`) or the user chose safe settings
// for the folder (`gitTrustedFor`, the header's rule). Every call has a time limit; a row whose
// command fails shows as unknown. Remote URLs are shown without their `user:password@` part, and
// what was taken out is handed to `onSecret` so the screen masks it everywhere.

import fs from "node:fs/promises";
import path from "node:path";
import { clean } from "../ui/lines";
import { SAFE_GIT_FLAGS, branchFromHead, findGitDir, gitConfigDirs, mayRunFilters, repoConfigTexts, runGitResult, type GitResult } from "../ui/gitStatus";

/** Shown instead of the panel's rows when git may not run for this repository. */
export const REFUSED_TEXT = "Git details aren't available for this repository's settings";

export interface GitRemote {
  name: string;
  /** Without credentials. */
  url: string;
}

export interface GitChanges {
  staged: number;
  unstaged: number;
  untracked: number;
}

export interface GitUser {
  name?: string;
  email?: string;
  /** Where they're set: the repository's own config, the user's global config, or nowhere. */
  scope: "repo" | "global" | "unset";
}

export type GitPanelInfo =
  | { kind: "none"; folder: string }
  | { kind: "refused"; folder: string; reason: string }
  | {
      kind: "repo";
      /** The repository's top folder. */
      top: string;
      /** The branch, or the short hash when detached; undefined: unknown. */
      branch?: string;
      detached?: boolean;
      upstream?: string;
      ahead?: number;
      behind?: number;
      /** undefined: unknown. */
      remotes?: GitRemote[];
      changes?: GitChanges;
      /** null: no commits yet; undefined: unknown. */
      lastCommit?: { hash7: string; subject: string; age: string } | null;
      user?: GitUser;
      /** Why push, pull and sign-in (git through the shell tool) are hidden; see shellGitRisk. */
      shellRisk?: string;
    };

/** Runs git with the hardened flags already in `args`; `extraEnv` over the hardened environment. */
export type GitRunner = (args: string[], opts?: { timeoutMs?: number; extraEnv?: Record<string, string> }) => Promise<GitResult>;

export interface GitInfoOptions {
  /** The header's rule (`gitTrustedFor`): false when the user chose safe settings for the folder. */
  trusted: boolean;
  /** Gets every credential taken out of a remote URL (the screen masks them from then on). */
  onSecret?(value: string): void;
  /** The environment git starts from (tests: a temporary GIT_CONFIG_GLOBAL and HOME). */
  env?: NodeJS.ProcessEnv;
  /** Tests: runs git instead of the real one (gets the env the real one would get). */
  run?: (args: string[], env: NodeJS.ProcessEnv, opts: { timeoutMs: number; extraEnv?: Record<string, string> }) => Promise<GitResult>;
  /** For tests: the clock the commit age counts from. */
  now?: number;
}

const TIMEOUT_MS = 3000;

/** One line of text from git, safe to draw: no control characters, no line breaks. */
export const oneLine = (s: string) => clean(s.replace(/[\r\n]+/g, " ")).trim();

/** `just now`, `5m ago`, `2h ago`, `3d ago`. */
export function ageText(thenMs: number, now: number): string {
  const s = Math.max(0, Math.floor((now - thenMs) / 1000));
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86_400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86_400)}d ago`;
}

/**
 * A remote URL without credentials: `https://user:token@host/x` → `https://host/x`, and the values
 * taken out (the user info whole, and each part, as written and decoded). Other forms are kept.
 */
export function maskRemoteUrl(url: string): { url: string; secrets: string[] } {
  let out = url.trim();
  const secrets = new Set<string>();
  const keep = (v: string) => {
    if (!v) return;
    secrets.add(v);
    try {
      secrets.add(decodeURIComponent(v));
    } catch {
      // not percent-encoded
    }
  };
  // Tokens in the query: `?private_token=…`, `access_token=…`, `token=…` go, with their values.
  const q = out.indexOf("?");
  if (q >= 0) {
    const [query, hash = ""] = out.slice(q + 1).split(/#(.*)/s);
    const params = query.split("&").filter((p) => {
      const m = /^(private_token|access_token|token)=(.*)$/i.exec(p);
      if (m) keep(m[2]);
      return !m;
    });
    out = out.slice(0, q) + (params.length ? `?${params.join("&")}` : "") + (hash ? `#${hash}` : "");
  }
  const m = /^([a-z][a-z0-9+.-]*:\/\/)([^/?#]*)@(.*)$/i.exec(out);
  if (!m) return { url: out, secrets: [...secrets] };
  const info = m[2];
  const colon = info.indexOf(":");
  const user = colon < 0 ? info : info.slice(0, colon);
  const password = colon < 0 ? "" : info.slice(colon + 1);
  keep(password);
  if (password) keep(info);
  // A plain user name stays visible; one that looks like a token is hidden too.
  const userIsToken = looksLikeToken(user);
  if (userIsToken) keep(user);
  const shownUser = user && !userIsToken ? `${user}@` : "";
  return { url: m[1] + shownUser + m[3], secrets: [...secrets] };
}

/** A user-info part that is really a token: 20+ characters of `[A-Za-z0-9_-]`, or a known token prefix. */
export function looksLikeToken(s: string): boolean {
  return /^[A-Za-z0-9_-]{20,}$/.test(s) || /^(ghp_|gho_|ghu_|ghs_|ghr_|github_pat_|glpat-)/i.test(s);
}

/** The host of a remote URL (`https://host/…`, `ssh://user@host:22/…`, `git@host:path`), or undefined. */
export function remoteHost(url: string): string | undefined {
  const u = /^[a-z][a-z0-9+.-]*:\/\/(?:[^/?#@]*@)?(\[[^\]]+\]|[^/:?#]+)/i.exec(url);
  if (u) return u[1].toLowerCase();
  const scp = /^(?:[^@/\s]+@)?([^:/\s]+):(?!\/\/)/.exec(url);
  return scp ? scp[1].toLowerCase() : undefined;
}

/** The kind of a remote URL, for the sign-in help. */
export function remoteKind(url: string): "https" | "http" | "ssh" | "other" {
  if (/^https:\/\//i.test(url)) return "https";
  if (/^http:\/\//i.test(url)) return "http";
  if (/^ssh:\/\//i.test(url) || /^[^@/\s:]+@[^:/\s]+:(?!\/\/)/.test(url)) return "ssh";
  return "other";
}

/** `git status --porcelain=v2 -b` → branch, upstream, ahead/behind and the change counts. */
export function parseStatusV2(out: string): {
  head?: string;
  oid?: string;
  upstream?: string;
  ahead?: number;
  behind?: number;
  changes: GitChanges;
} {
  const r: ReturnType<typeof parseStatusV2> = { changes: { staged: 0, unstaged: 0, untracked: 0 } };
  for (const line of out.split(/\r?\n/)) {
    if (line.startsWith("# branch.oid ")) r.oid = line.slice(13).trim();
    else if (line.startsWith("# branch.head ")) r.head = line.slice(14).trim();
    else if (line.startsWith("# branch.upstream ")) r.upstream = line.slice(18).trim();
    else if (line.startsWith("# branch.ab ")) {
      const m = /^\+(\d+) -(\d+)$/.exec(line.slice(12).trim());
      if (m) {
        r.ahead = Number(m[1]);
        r.behind = Number(m[2]);
      }
    } else if (line.startsWith("1 ") || line.startsWith("2 ")) {
      const xy = line.slice(2, 4);
      if (xy[0] !== ".") r.changes.staged++;
      if (xy[1] !== ".") r.changes.unstaged++;
    } else if (line.startsWith("u ")) r.changes.unstaged++;
    else if (line.startsWith("? ")) r.changes.untracked++;
  }
  return r;
}

/** The folder holding the nearest `.git` (folder or file) at or above `folder`. */
async function findTop(folder: string): Promise<string | undefined> {
  for (let dir = path.resolve(folder); ; ) {
    try {
      await fs.lstat(path.join(dir, ".git"));
      return dir;
    } catch {
      // keep walking up
    }
    const up = path.dirname(dir);
    if (up === dir) return undefined;
    dir = up;
  }
}

/** The repository's git dir and top folder, when git may run there (else why not). */
async function hardenedRepo(folder: string, trusted: boolean): Promise<{ top: string; gitDir: string } | { none: true } | { refused: string }> {
  const top = await findTop(folder);
  if (!top) return { none: true };
  if (!trusted) return { refused: "you chose safe settings for this folder" };
  const gitDir = await findGitDir(top);
  if (!gitDir) return { refused: "its .git points outside the repository" };
  if (await mayRunFilters(top, gitDir)) return { refused: "its config or attributes could run programs" };
  return { top, gitDir };
}

/** The pinned environment for git in `top` (as the header's `git status` gets it). */
function pinnedEnv(base: NodeJS.ProcessEnv, top: string, gitDir: string): NodeJS.ProcessEnv {
  return { ...base, GIT_DIR: gitDir, GIT_WORK_TREE: top, GIT_NO_LAZY_FETCH: "1", GIT_CEILING_DIRECTORIES: path.dirname(top) };
}

function runnerFor(top: string, env: NodeJS.ProcessEnv, opts: Pick<GitInfoOptions, "run">): GitRunner {
  return (args, o = {}) => {
    const timeoutMs = o.timeoutMs ?? TIMEOUT_MS;
    const full = [...SAFE_GIT_FLAGS, ...args];
    if (opts.run) return opts.run(full, env, { timeoutMs, ...(o.extraEnv ? { extraEnv: o.extraEnv } : {}) });
    return runGitResult(top, full, { timeoutMs, env, ...(o.extraEnv ? { extraEnv: o.extraEnv } : {}) });
  };
}

/** A run's stdout when it exited 0; undefined otherwise (never throws). */
async function ok(p: Promise<GitResult>): Promise<GitResult | undefined> {
  try {
    return await p;
  } catch {
    return undefined;
  }
}

/** `config --get <key>`: the value; "" when not set (exit 1); undefined when git failed. */
async function configValue(git: GitRunner, key: string, local: boolean): Promise<string | undefined> {
  const r = await ok(git(["config", ...(local ? ["--local"] : []), "--get", key]));
  if (!r) return undefined;
  if (r.code === 0) return oneLine(r.stdout);
  if (r.code === 1) return "";
  return undefined;
}

async function readUser(git: GitRunner): Promise<GitUser | undefined> {
  const [ln, le] = await Promise.all([configValue(git, "user.name", true), configValue(git, "user.email", true)]);
  if (ln === undefined && le === undefined) return undefined;
  if (ln || le) return { ...(ln ? { name: ln } : {}), ...(le ? { email: le } : {}), scope: "repo" };
  const [gn, ge] = await Promise.all([configValue(git, "user.name", false), configValue(git, "user.email", false)]);
  if (gn === undefined && ge === undefined) return undefined;
  if (gn || ge) return { ...(gn ? { name: gn } : {}), ...(ge ? { email: ge } : {}), scope: "global" };
  return { scope: "unset" };
}

/** The panel's rows for the repository holding `folder`. Never throws. */
export async function gitInfo(folder: string, opts: GitInfoOptions): Promise<GitPanelInfo> {
  const repo = await hardenedRepo(folder, opts.trusted);
  if ("none" in repo) return { kind: "none", folder };
  if ("refused" in repo) return { kind: "refused", folder, reason: repo.refused };
  const { top, gitDir } = repo;
  const git = runnerFor(top, pinnedEnv(opts.env ?? process.env, top, gitDir), opts);
  const now = opts.now ?? Date.now();

  const [revParse, status, remotesOut, log, user] = await Promise.all([
    ok(git(["rev-parse", "--show-toplevel"])),
    ok(git(["status", "--porcelain=v2", "-b", "--no-renames", "--ignore-submodules=all"])),
    ok(git(["remote", "-v"])),
    ok(git(["log", "-1", "--format=%H%x00%ct%x00%s"])),
    readUser(git).catch(() => undefined),
  ]);

  const info: Extract<GitPanelInfo, { kind: "repo" }> = { kind: "repo", top: revParse?.code === 0 && revParse.stdout.trim() ? path.resolve(oneLine(revParse.stdout)) : top };

  let noCommits = false;
  if (status?.code === 0) {
    const s = parseStatusV2(status.stdout);
    noCommits = s.oid === "(initial)";
    if (s.head === "(detached)") {
      if (s.oid && /^[0-9a-f]{7,}$/i.test(s.oid)) {
        info.branch = s.oid.slice(0, 7);
        info.detached = true;
      }
    } else if (s.head) info.branch = oneLine(s.head);
    if (s.upstream) {
      info.upstream = oneLine(s.upstream);
      if (s.ahead !== undefined) info.ahead = s.ahead;
      if (s.behind !== undefined) info.behind = s.behind;
    }
    info.changes = s.changes;
  }
  if (info.branch === undefined) {
    // git couldn't tell: the HEAD file (no git started).
    const head = await fs.readFile(path.join(gitDir, "HEAD"), "utf8").catch(() => undefined);
    const b = head === undefined ? undefined : branchFromHead(head);
    if (b) info.branch = oneLine(b);
  }

  if (remotesOut?.code === 0) {
    const seen = new Map<string, string>();
    for (const line of remotesOut.stdout.split(/\r?\n/)) {
      const m = /^(\S+)\s+(.+?)\s+\((fetch|push)\)$/.exec(line);
      if (!m || seen.has(m[1])) continue;
      const masked = maskRemoteUrl(m[2]);
      for (const s of masked.secrets) opts.onSecret?.(s);
      seen.set(m[1], masked.url);
    }
    info.remotes = [...seen].map(([name, url]) => ({ name: oneLine(name), url: oneLine(url) }));
  }

  if (log?.code === 0) {
    const [hash, ct, ...subject] = log.stdout.replace(/\r?\n$/, "").split("\0");
    if (hash && /^[0-9a-f]{7,}$/i.test(hash.trim())) {
      info.lastCommit = { hash7: hash.trim().slice(0, 7), subject: oneLine(subject.join(" ")), age: ageText(Number(ct) * 1000, now) };
    }
  } else if (noCommits) info.lastCommit = null;

  if (user) info.user = user;
  const risk = await shellGitRisk(gitDir, top).catch(() => "this repository's settings can't be read in full");
  if (risk) info.shellRisk = risk;
  return info;
}

// ---- the connection check (`k`) ----

export type ConnectionResult = { kind: "connected" | "signed-out" | "unreachable" | "unavailable"; text: string };

const AUTH_PATTERNS = [
  /authentication failed/i,
  /\b40[13]\b/,
  /could not read username/i,
  /could not read password/i,
  /permission denied \(publickey/i,
  /terminal prompts disabled/i,
  /cannot prompt because user interactivity has been disabled/i,
  /repository not found/i,
  /access denied/i,
  /invalid username or password/i,
];

/** A check's outcome from git's exit code and stderr. */
export function classifyConnection(remote: string, host: string | undefined, r: Pick<GitResult, "code" | "stderr" | "timedOut">): ConnectionResult {
  const where = host ?? remote;
  if (r.code === 0) return { kind: "connected", text: `Connected to ${remote}${host ? ` (${host})` : ""}` };
  if (!r.timedOut && AUTH_PATTERNS.some((p) => p.test(r.stderr))) return { kind: "signed-out", text: "Signed out or no access — press s to sign in again" };
  return { kind: "unreachable", text: `Can't reach ${where}` };
}

/**
 * Keys in a repository's own config that change how git connects (run programs, send credentials
 * elsewhere): with any of them the check doesn't run. The panel's allow list (configLooksSafe)
 * already keeps out `url`, `protocol` and unknown sections.
 */
const TRANSPORT_RISKY = /sshcommand|gitproxy|askpass|uploadpack|receivepack|proxy|\bvcs\b|helper|\[\s*(credential|http)\b|extraheader|sslverify|cookiefile/i;

/** Every config git reads from the repository (a linked worktree's common dir too) is free of TRANSPORT_RISKY keys. */
async function transportSafe(gitDir: string, root: string): Promise<boolean> {
  const texts = await repoConfigTexts(gitDir, root);
  return texts !== null && !texts.some((t) => TRANSPORT_RISKY.test(t));
}

/**
 * Why `p`, `l` and `s` (git run by the shell tool, without the panel's hardening) are hidden, or
 * undefined: the repository's config (common dir too) sets something that runs programs or changes
 * how git connects (a credential helper, an ssh command, fsmonitor, a hooks path), or a hook is
 * installed (a file in `hooks` that isn't a `.sample`).
 */
export async function shellGitRisk(gitDir: string, root: string): Promise<string | undefined> {
  const texts = await repoConfigTexts(gitDir, root);
  const dirs = await gitConfigDirs(gitDir, root);
  if (texts === null || !dirs) return "this repository's settings can't be read in full";
  if (texts.some((t) => TRANSPORT_RISKY.test(t) || /fsmonitor|hookspath/i.test(t))) return "this repository's settings set a credential helper, an ssh command, fsmonitor or a hooks path";
  for (const d of dirs) {
    let names: string[] = [];
    try {
      names = await fs.readdir(path.join(d, "hooks"));
    } catch {
      continue;
    }
    if (names.some((n) => !n.toLowerCase().endsWith(".sample"))) return "this repository has git hooks installed";
  }
  return undefined;
}

/**
 * The ssh environment for the check (defence in depth). GIT_SSH_COMMAND beats any core.sshCommand,
 * so it is always set: to `ssh -o BatchMode=yes` (never asks for a passphrase or a host key), or
 * left as the user's own GIT_SSH_COMMAND. A GIT_SSH alone loses to core.sshCommand, so it is turned
 * into a GIT_SSH_COMMAND with BatchMode when it is OpenSSH's ssh; any other program (plink can't
 * take BatchMode) refuses the check.
 */
export function batchSsh(env: NodeJS.ProcessEnv): Record<string, string> | { error: string } {
  if (env.GIT_SSH_COMMAND) return {};
  const own = env.GIT_SSH;
  if (!own) return { GIT_SSH_COMMAND: "ssh -o BatchMode=yes" };
  const name = path.win32.basename(own).toLowerCase();
  if ((name === "ssh" || name === "ssh.exe") && !/['\x00-\x1f]/.test(own)) {
    // git runs GIT_SSH_COMMAND through its shell: single quotes, forward slashes.
    return { GIT_SSH_COMMAND: `'${own.replace(/\\/g, "/")}' -o BatchMode=yes` };
  }
  return { error: `Your GIT_SSH (${path.win32.basename(own)}) can't be told not to prompt, so ZeeChat doesn't check the connection; use your own git tool.` };
}

/** A remote's name git may be given as an argument. */
export const safeRemoteName = (name: string) => /^[\w.][\w.-]*$/.test(name);

/**
 * `k`: `git ls-remote --heads <remote>` (15 s, no prompts of any kind: GIT_TERMINAL_PROMPT=0,
 * GCM_INTERACTIVE=never), only where the panel may run git and the repository's config doesn't
 * change how git connects.
 */
export async function checkConnection(folder: string, remote: GitRemote, opts: GitInfoOptions & { timeoutMs?: number }): Promise<ConnectionResult> {
  const host = remoteHost(remote.url);
  const kind = remoteKind(remote.url);
  if (!safeRemoteName(remote.name) || kind === "other") return { kind: "unavailable", text: `Can't check ${remote.name}: its URL isn't https or ssh.` };
  const repo = await hardenedRepo(folder, opts.trusted);
  if (!("top" in repo)) return { kind: "unavailable", text: REFUSED_TEXT };
  if (!(await transportSafe(repo.gitDir, repo.top))) return { kind: "unavailable", text: "This repository's config changes how git connects; check the connection with your own git tool." };
  const git = runnerFor(repo.top, pinnedEnv(opts.env ?? process.env, repo.top, repo.gitDir), opts);
  const base = opts.env ?? process.env;
  const ssh = batchSsh(base);
  if ("error" in ssh) return { kind: "unavailable", text: ssh.error };
  let r: GitResult;
  try {
    r = await git(["-c", "protocol.ext.allow=never", "-c", "credential.interactive=never", "ls-remote", "--heads", remote.name], {
      timeoutMs: opts.timeoutMs ?? 15_000,
      extraEnv: { GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never", GCM_GUI_PROMPT: "0", GIT_ASKPASS: "", SSH_ASKPASS: "", ...ssh },
    });
  } catch {
    return { kind: "unavailable", text: "git isn't available." };
  }
  return classifyConnection(remote.name, host, r);
}
