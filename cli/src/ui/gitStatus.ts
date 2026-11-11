// The header's git segment: the branch and whether the working tree has changes.
//
// Starting git in a folder can run code the folder brings with it (a copied repository's
// `.git/config` can set `core.fsmonitor`, filter drivers or hooks), so (controller ruling R14):
// - the branch is read from `.git/HEAD` without starting git, following a `.git` file's `gitdir:`
//   only when it stays inside the repository or its parent repository (submodules), both as
//   written and by real path;
// - `git status` (for the dirty mark) runs only in a folder the user trusted, and even then with
//   fsmonitor and hooks switched off and no optional locks. Elsewhere the branch shows without a mark.

import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";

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
export function runGit(folder: string, args: string[], timeoutMs = TIMEOUT_MS): Promise<string> {
  return new Promise((resolve, reject) => {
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
      child = spawn("git", args, {
        cwd: folder,
        windowsHide: true,
        stdio: ["ignore", "pipe", "ignore"],
        // Never ask for anything: status doesn't, but no prompt may ever block the screen.
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" },
      });
    } catch (e) {
      reject(e instanceof Error ? e : new Error(String(e)));
      return;
    }
    const timer = setTimeout(() => {
      finish(() => reject(new Error("git timed out")));
      child.kill();
    }, timeoutMs);
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (d: string) => {
      if (out.length < 1_000_000) out += d;
    });
    child.on("error", (e) => finish(() => reject(e)));
    child.on("close", (code) => finish(() => (code === 0 ? resolve(out) : reject(new Error(`git exited with ${code}`)))));
  });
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
      const m = /^gitdir:\s*(.+?)\s*$/m.exec((await readSmall(dotGit)) ?? "");
      if (!m) return undefined;
      const target = path.resolve(dir, m[1]);
      return (await allowed(target, dir)) ? target : undefined;
    }
    const up = path.dirname(dir);
    if (up === dir) return undefined;
    dir = up;
  }
}

/** A git dir may be used: inside the repository `root`, or inside an enclosing repository's `.git`; as written and by real path. */
async function allowed(gitDir: string, root: string): Promise<boolean> {
  const roots = [root];
  for (let d = path.dirname(root); ; d = path.dirname(d)) {
    if (await isDir(path.join(d, ".git"))) roots.push(path.join(d, ".git"));
    if (path.dirname(d) === d) break;
  }
  const ok = (p: string, rs: string[]) => rs.some((r) => inside(p, r));
  if (!ok(gitDir, roots)) return false;
  try {
    const real = await fs.realpath(gitDir);
    const realRoots = await Promise.all(roots.map((r) => fs.realpath(r).catch(() => r)));
    return ok(real, realRoots);
  } catch {
    return false;
  }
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
  /** The user trusted this folder: only then is `git status` run, for the dirty mark. */
  trusted: boolean;
  /** Runs git with these args (tests); default: `runGit` in the folder. */
  run?(args: string[]): Promise<string>;
}

/**
 * The branch (and, in a trusted folder, the dirty flag) of the repository holding `folder`;
 * undefined when it isn't in a repository.
 */
export async function gitStatus(folder: string, opts: GitStatusOptions): Promise<GitInfo | undefined> {
  const branch = await readBranch(folder);
  if (!branch) return undefined;
  if (!opts.trusted) return { branch };
  const run = opts.run ?? ((a: string[]) => runGit(folder, a));
  let out: string;
  try {
    out = await run([...SAFE_GIT_FLAGS, "status", "--porcelain=v1", "-b"]);
  } catch {
    return { branch };
  }
  const lines = out.split(/\r?\n/).filter((l) => l !== "");
  if (!lines.length || !lines[0].startsWith("## ")) return { branch };
  return { branch, dirty: lines.length > 1 };
}
