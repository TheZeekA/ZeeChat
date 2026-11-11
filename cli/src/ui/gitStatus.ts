// The header's git segment: the branch and whether the working tree has changes.
//
// Starting git in a folder can run code the folder brings with it (a copied repository's
// `.git/config` can set `core.fsmonitor`, filter drivers or hooks), so (controller ruling R14):
// - the branch is read from `.git/HEAD` without starting git, following a `.git` file's `gitdir:`
//   only when it stays inside the repository or its parent repository (submodules), both as
//   written and by real path;
// - `git status` (for the dirty mark) runs unless the user chose safe settings for the folder, and
//   always with fsmonitor and hooks switched off and no optional locks. Otherwise the branch shows
//   without a mark.
// - git itself is started by absolute path (ruling R19), found in the PATH's absolute folders only:
//   a bare `git` would run a `git.exe` planted in the folder. No git found: no mark.
// - only in the repository's own top folder (a `.git` right there): never against an enclosing
//   repository the folder merely sits in. (The `/git` panel, which the user opens on purpose, does
//   walk up to an enclosing repository, and applies every check here to that repository; see
//   git/info.ts.)
// - filter drivers (T10): git has no switch to turn every `filter.<name>.clean` off, so the mark is
//   skipped when the repository could name one: a `filter=` in its top `.gitattributes` or
//   `<git dir>/info/attributes`, or a `[filter …]`/`[include…]` section in its own config (and the
//   same files in the folder a `commondir` file names, or no mark when that can't be read). git runs
//   with GIT_CONFIG_NOSYSTEM/GIT_ATTR_NOSYSTEM (the machine-wide files are not the user's choice),
//   `--no-renames`, and `--ignore-submodules=all` (a submodule's own config is never read).

import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { findExecutable } from "../tools/programs";
import { killTree } from "../tools/shell";

export interface GitInfo {
  branch: string;
  /** Undefined: not known (the folder isn't trusted, or git couldn't tell): no mark shown. */
  dirty?: boolean;
}

const TIMEOUT_MS = 2000;
const HEAD_MAX_BYTES = 4096;

/** The flags every `git` this module starts gets: nothing from the repository's config may run. */
export const SAFE_GIT_FLAGS = ["-c", "core.fsmonitor=false", "-c", `core.hooksPath=${process.platform === "win32" ? "NUL" : "/dev/null"}`, "--no-optional-locks"];

/** Runs `git <args>` in `folder`: its stdout, or a rejection (non-zero exit, no git, timeout). */
export function runGit(
  folder: string,
  args: string[],
  timeoutMs = TIMEOUT_MS,
  spawnFn: typeof spawn = spawn,
  env: NodeJS.ProcessEnv = process.env,
  killTreeFn: (pids: number[]) => Promise<void> = (pids) => killTree(pids),
): Promise<string> {
  return new Promise((resolve, reject) => {
    // By absolute path only (R19): never a git.exe in the folder or on a relative PATH entry.
    const git = findExecutable("git.exe", env);
    if (!git) {
      reject(new Error("git not found"));
      return;
    }
    let out = "";
    let done = false;
    const finish = (f: () => void) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      f();
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawnFn(git, args, {
        cwd: folder,
        windowsHide: true,
        stdio: ["ignore", "pipe", "ignore"],
        // Never ask for anything: status doesn't, but no prompt may ever block the screen.
        env: { ...env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", GIT_CONFIG_NOSYSTEM: "1", GIT_ATTR_NOSYSTEM: "1" },
      });
    } catch (e) {
      reject(e instanceof Error ? e : new Error(String(e)));
      return;
    }
    const timer = setTimeout(() => {
      finish(() => reject(new Error("git timed out")));
      // The whole tree first, waited for (as runGitResult): git's children would outlive it.
      const pid = child.pid;
      void (async () => {
        if (pid !== undefined) await killTreeFn([pid]).catch(() => {});
        child.kill();
      })();
    }, timeoutMs);
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (d: string) => {
      if (out.length < 1_000_000) out += d;
    });
    child.on("error", (e) => finish(() => reject(e)));
    child.on("close", (code) => finish(() => (code === 0 ? resolve(out) : reject(new Error(`git exited with ${code}`)))));
  });
}

/** What `runGitResult` gives: the exit code (null when killed), stdout and stderr (each capped). */
export interface GitResult {
  code: number | null;
  stdout: string;
  stderr: string;
  /** It ran past its time and was stopped. */
  timedOut?: boolean;
}

/**
 * Like `runGit`, with the same absolute git and environment, but resolves with the exit code and
 * stderr as well (the `/git` panel tells "not set" from "failed", and reads a connection check's
 * error). `extraEnv` is laid over the hardened environment. Rejects only when git can't start.
 */
export function runGitResult(
  folder: string,
  args: string[],
  opts: { timeoutMs?: number; env?: NodeJS.ProcessEnv; extraEnv?: Record<string, string>; spawnFn?: typeof spawn; killTreeFn?: (pids: number[]) => Promise<void> } = {},
): Promise<GitResult> {
  const env = opts.env ?? process.env;
  const spawnFn = opts.spawnFn ?? spawn;
  const killTreeFn = opts.killTreeFn ?? ((pids: number[]) => killTree(pids));
  return new Promise((resolve, reject) => {
    const git = findExecutable("git.exe", env);
    if (!git) {
      reject(new Error("git not found"));
      return;
    }
    let stdout = "";
    let stderr = "";
    let done = false;
    let timedOut = false;
    let child: ReturnType<typeof spawn>;
    try {
      child = spawnFn(git, args, {
        cwd: folder,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", GIT_CONFIG_NOSYSTEM: "1", GIT_ATTR_NOSYSTEM: "1", ...(opts.extraEnv ?? {}) },
      });
    } catch (e) {
      reject(e instanceof Error ? e : new Error(String(e)));
      return;
    }
    const timer = setTimeout(() => {
      timedOut = true;
      // The whole tree first, and waited for: a network git leaves ssh.exe or git-remote-https
      // running otherwise, and once git itself is gone `taskkill /T` can't find its children.
      const pid = child.pid;
      void (async () => {
        if (pid !== undefined) await killTreeFn([pid]).catch(() => {});
        child.kill();
      })();
    }, opts.timeoutMs ?? TIMEOUT_MS);
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (d: string) => {
      if (stdout.length < 1_000_000) stdout += d;
    });
    child.stderr?.on("data", (d: string) => {
      if (stderr.length < 64_000) stderr += d;
    });
    child.on("error", (e) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      reject(e);
    });
    child.on("close", (code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ code: timedOut ? null : code, stdout, stderr, ...(timedOut ? { timedOut } : {}) });
    });
  });
}

/**
 * Git Credential Manager's program, found without starting anything: on the PATH's absolute
 * folders, or where Git for Windows puts it next to the git found the same way (R19).
 */
export async function findCredentialManager(env: NodeJS.ProcessEnv = process.env): Promise<string | undefined> {
  const onPath = findExecutable("git-credential-manager.exe", env);
  if (onPath) return onPath;
  const git = findExecutable("git.exe", env);
  if (!git) return undefined;
  // <Git>\cmd\git.exe or <Git>\bin\git.exe or <Git>\mingw64\bin\git.exe
  const roots = [path.dirname(path.dirname(git)), path.dirname(path.dirname(path.dirname(git)))];
  for (const root of roots) {
    for (const rel of ["mingw64/bin", "mingw64/libexec/git-core", "mingw32/bin", "mingw32/libexec/git-core", "clangarm64/bin"]) {
      for (const name of ["git-credential-manager.exe", "git-credential-manager-core.exe"]) {
        const p = path.join(root, rel, name);
        if (await isFile(p)) return p;
      }
    }
  }
  return undefined;
}

const isDir = (p: string) => fs.stat(p).then((s) => s.isDirectory(), () => false);
const isFile = (p: string) => fs.stat(p).then((s) => s.isFile(), () => false);

/** `child` is `dir` or under it (case-insensitive on Windows). */
function inside(child: string, dir: string): boolean {
  const norm = (p: string) => (process.platform === "win32" ? path.resolve(p).toLowerCase() : path.resolve(p));
  const rel = path.relative(norm(dir), norm(child));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/** The first `max` bytes of a file as text, or undefined. */
async function readSmall(file: string, max = HEAD_MAX_BYTES): Promise<string | undefined> {
  let h: fs.FileHandle | undefined;
  try {
    h = await fs.open(file, "r");
    const buf = Buffer.alloc(max);
    const { bytesRead } = await h.read(buf, 0, max, 0);
    return buf.subarray(0, bytesRead).toString("utf8");
  } catch {
    return undefined;
  } finally {
    await h?.close().catch(() => {});
  }
}

/**
 * The git directory of the repository holding `folder`, without starting git: the nearest `.git`
 * folder, or a `.git` file's `gitdir:` when that stays inside the repository or inside a parent
 * repository's `.git` (a submodule). Undefined when there is none or it points elsewhere.
 */
export async function findGitDir(folder: string): Promise<string | undefined> {
  let dir = path.resolve(folder);
  for (;;) {
    const dotGit = path.join(dir, ".git");
    if (await isDir(dotGit)) return (await allowed(dotGit, dir)) ? dotGit : undefined;
    if (await isFile(dotGit)) {
      // As git reads it: the whole file minus trailing CR/LF, starting with exactly "gitdir: ".
      const raw = await readWhole(dotGit);
      if (typeof raw !== "string") return undefined;
      const text = raw.replace(/[\r\n]+$/, "");
      if (!text.startsWith("gitdir: ")) return undefined;
      const value = gitFilePath(text.slice("gitdir: ".length));
      if (value === undefined || foreignPath(value)) return undefined;
      const target = path.resolve(dir, value);
      // By text first: no file system call ever touches a path outside the repositories.
      const roots = await repoRoots(dir);
      if (!insideAny(target, roots)) return undefined;
      if (!(await isDir(target))) return undefined;
      return (await insideByRealPath(target, roots)) ? target : undefined;
    }
    const up = path.dirname(dir);
    if (up === dir) return undefined;
    dir = up;
  }
}

/** A git dir may be used: inside the repository `root`, or inside an enclosing repository's `.git`; as written and by real path. */
async function allowed(gitDir: string, root: string): Promise<boolean> {
  const roots = await repoRoots(root);
  return insideAny(gitDir, roots) && (await insideByRealPath(gitDir, roots));
}

/** Where a repository's git dirs may be: the repository `root` itself and each enclosing repository's `.git`. */
async function repoRoots(root: string): Promise<string[]> {
  const roots = [root];
  for (let d = path.dirname(root); ; d = path.dirname(d)) {
    if (await isDir(path.join(d, ".git"))) roots.push(path.join(d, ".git"));
    if (path.dirname(d) === d) break;
  }
  return roots;
}

const insideAny = (p: string, roots: string[]) => roots.some((r) => inside(p, r));

async function insideByRealPath(p: string, roots: string[]): Promise<boolean> {
  try {
    const real = await fs.realpath(p);
    const realRoots = await Promise.all(roots.map((r) => fs.realpath(r).catch(() => r)));
    return insideAny(real, realRoots);
  } catch {
    return false;
  }
}

/**
 * A path from a repository's file that must never reach the file system: a UNC or device path
 * (two slashes or backslashes first: `//server/share`, `//?/`, `//./`; looking one up can send the
 * user's Windows credentials to that server), or a drive-relative one (`C:foo`).
 */
export function foreignPath(p: string): boolean {
  return /^[\\/]{2}/.test(p) || /^[a-z]:(?![\\/])/i.test(p);
}

const exists = (p: string) => fs.stat(p).then(() => true, () => false);

/** `git status` for the dirty mark, after SAFE_GIT_FLAGS. */
export const STATUS_ARGS = [...SAFE_GIT_FLAGS, "status", "--porcelain=v1", "-b", "--no-renames", "--ignore-submodules=all"];

/**
 * Whether the repository could make `git status` run a filter driver it names: a `filter=` in its
 * top `.gitattributes` or `info/attributes`, or a filter or include section in its own config
 * (an include could define one elsewhere). Then no `git status`: the mark is not worth the risk.
 */
export async function mayRunFilters(folder: string, gitDir: string): Promise<boolean> {
  // A `commondir` file (a linked worktree's git dir) makes git read the config and info/attributes
  // of the folder it names as well (final review A). Filters the user defined
  // (git-lfs) can still be named by any `.gitattributes`; the config allow list keeps the repository from configuring them (no `lfs` section: its extensions run programs).
  const dirs = await gitConfigDirs(gitDir, folder);
  if (!dirs) return true;
  const attrs = [path.join(folder, ".gitattributes"), ...dirs.map((d) => path.join(d, "info", "attributes"))];
  for (const f of attrs) {
    const text = await readWhole(f);
    if (text === null || /(^|\s)filter\s*=/im.test(text ?? "")) return true;
  }
  for (const f of dirs.flatMap((d) => [path.join(d, "config"), path.join(d, "config.worktree")])) {
    const text = await readWhole(f);
    if (text === null || (text !== undefined && !configLooksSafe(text))) return true;
  }
  return false;
}

/**
 * The git dirs whose config (and info/attributes, hooks) git reads for `gitDir`: itself, and the
 * folder its `commondir` file names (a linked worktree). Undefined when a `commondir` exists but
 * names nothing: the caller treats that as risky.
 */
export async function gitConfigDirs(gitDir: string, root: string): Promise<string[] | undefined> {
  const dirs = [gitDir];
  const commondir = await readWhole(path.join(gitDir, "commondir"));
  if (commondir === null) return undefined;
  if (commondir !== undefined) {
    // Exactly as git reads it (setup.c): the whole file minus trailing CR/LF. Anything that could
    // make our reading differ from git's is risky: no git runs.
    const value = gitFilePath(commondir);
    if (value === undefined || foreignPath(value)) return undefined;
    const target = path.resolve(gitDir, value);
    // The same rule as a `.git` file's gitdir: inside the repository or an enclosing repository's
    // `.git`, by text before any file system call, then by real path.
    const roots = await repoRoots(path.resolve(root));
    if (!insideAny(target, roots)) return undefined;
    if (!(await isDir(target))) return undefined;
    if (!(await insideByRealPath(target, roots))) return undefined;
    try {
      dirs.push(await fs.realpath(target));
    } catch {
      return undefined;
    }
  }
  return dirs;
}

/**
 * A path git takes from a small file (`commondir`, or a `.git` file after `gitdir: `): the text
 * minus trailing CR/LF, as git takes it; undefined when it is empty or has anything that could make
 * a reading differ from git's: another control character (so a second line too), or leading or
 * trailing whitespace.
 */
export function gitFilePath(raw: string): string | undefined {
  const v = raw.replace(/[\r\n]+$/, "");
  if (!v || /[\x00-\x1f\x7f]/.test(v) || v !== v.trim()) return undefined;
  return v;
}

/**
 * The text of every config file git reads from the repository itself (`config` and
 * `config.worktree` in each of gitConfigDirs); null when one can't be read in full, or the
 * `commondir` can't be followed.
 */
export async function repoConfigTexts(gitDir: string, root: string): Promise<string[] | null> {
  const dirs = await gitConfigDirs(gitDir, root);
  if (!dirs) return null;
  const out: string[] = [];
  for (const f of dirs.flatMap((d) => [path.join(d, "config"), path.join(d, "config.worktree")])) {
    const text = await readWhole(f);
    if (text === null) return null;
    if (text !== undefined) out.push(text);
  }
  return out;
}

const CONFIG_MAX_BYTES = 256 * 1024;

/**
 * A whole small file: its text; undefined when it doesn't exist; null when it can't be read in
 * full (too big, unreadable): git would read all of it, so the caller treats that as risky.
 */
async function readWhole(file: string): Promise<string | undefined | null> {
  let size: number;
  try {
    const st = await fs.stat(file);
    if (!st.isFile()) return null;
    size = st.size;
  } catch (e) {
    return (e as NodeJS.ErrnoException)?.code === "ENOENT" || (e as NodeJS.ErrnoException)?.code === "ENOTDIR" ? undefined : null;
  }
  if (size >= CONFIG_MAX_BYTES) return null;
  const text = await readSmall(file, CONFIG_MAX_BYTES);
  return text === undefined ? null : text;
}

/**
 * Sections a repository's config may have for `git status` to run (review of the 2.1 fixes): an
 * allow list, since every bypass found was a section (or a key) that wasn't on a deny list. Every
 * `[` in the file is read as a section header, wherever it is (git accepts a second header on the
 * same line); a `[` inside a value only costs the mark. `filter`, `include`/`includeIf`,
 * `extensions` (partial clones fetch, and a fetch runs `core.sshCommand`) and anything unknown stop it.
 */
const SAFE_SECTIONS = new Set(["core", "remote", "branch", "user", "pull", "push", "fetch", "init", "gc", "pack", "color", "status", "advice", "merge", "rebase", "log", "i18n", "gui", "submodule", "credential", "http", "safe", "maintenance", "index", "feature", "checkout", "rerere", "help", "column", "commit", "tag", "diff"]);

export function configLooksSafe(text: string): boolean {
  // Lazy fetches of a partial clone run the transport (core.sshCommand, remote.*.uploadpack).
  if (/promisor|partialclone/i.test(text)) return false;
  for (const m of text.matchAll(/\[\s*([^\]\s"]*)/g)) {
    const name = m[1].split(".")[0].toLowerCase();
    if (!SAFE_SECTIONS.has(name)) return false;
  }
  return true;
}

/** The branch named by a HEAD file: `ref: refs/heads/main` → `main`; a detached hash → its first 7 characters. */
export function branchFromHead(head: string): string | undefined {
  const text = head.trim();
  const ref = /^ref:\s*(\S+)$/.exec(text);
  if (ref) return ref[1].replace(/^refs\/heads\//, "") || undefined;
  if (/^[0-9a-f]{40}([0-9a-f]{24})?$/i.test(text)) return text.slice(0, 7);
  return undefined;
}

/** The branch of the repository holding `folder`, read from its HEAD file (no git started). */
export async function readBranch(folder: string): Promise<string | undefined> {
  const gitDir = await findGitDir(folder);
  if (!gitDir) return undefined;
  const head = await readSmall(path.join(gitDir, "HEAD"));
  return head === undefined ? undefined : branchFromHead(head);
}

export interface GitStatusOptions {
  /** `git status` may run (for the dirty mark): false when the user chose safe settings for the folder. */
  trusted: boolean;
  /** Runs git with these args (tests); default: `runGit` in the folder. */
  run?(args: string[]): Promise<string>;
}

/**
 * The branch (and, in a trusted folder, the dirty flag) of the repository holding `folder`;
 * undefined when it isn't in a repository.
 */
export async function gitStatus(folder: string, opts: GitStatusOptions): Promise<GitInfo | undefined> {
  const gitDir = await findGitDir(folder);
  const head = gitDir === undefined ? undefined : await readSmall(path.join(gitDir, "HEAD"));
  const branch = head === undefined ? undefined : branchFromHead(head);
  if (!branch || !gitDir) return undefined;
  if (!opts.trusted) return { branch };
  // The folder's own repository only, and none that could name a filter driver.
  if (!(await exists(path.join(folder, ".git")))) return { branch };
  if (await mayRunFilters(folder, gitDir)) return { branch };
  // GIT_DIR/GIT_WORK_TREE: git uses exactly the repository checked above, never one it would find
  // by walking up (a fake inner `.git` made git use an unchecked outer one). GIT_NO_LAZY_FETCH:
  // status never fetches missing objects (a fetch runs the transport).
  const env = { ...process.env, GIT_DIR: gitDir, GIT_WORK_TREE: folder, GIT_NO_LAZY_FETCH: "1", GIT_CEILING_DIRECTORIES: path.dirname(path.resolve(folder)) };
  const run = opts.run ?? ((a: string[]) => runGit(folder, a, TIMEOUT_MS, spawn, env));
  let out: string;
  try {
    out = await run(STATUS_ARGS);
  } catch {
    return { branch };
  }
  const lines = out.split(/\r?\n/).filter((l) => l !== "");
  if (!lines.length || !lines[0].startsWith("## ")) return { branch };
  return { branch, dirty: lines.length > 1 };
}
