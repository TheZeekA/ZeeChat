import type { spawn } from "node:child_process";
import { copyFile, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { findExecutable } from "../tools/programs";
import { SAFE_GIT_FLAGS, branchFromHead, configLooksSafe, findGitDir, gitStatus, runGit } from "./gitStatus";

let root: string;
beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "zc-git-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

/** A fake repository: `<dir>/.git/HEAD` with `head`. */
async function repo(dir: string, head = "ref: refs/heads/main\n") {
  await mkdir(path.join(dir, ".git"), { recursive: true });
  await writeFile(path.join(dir, ".git", "HEAD"), head);
}

const neverRun = () => vi.fn(async (_args: string[]): Promise<string> => "## main\n");

describe("gitStatus", () => {
  it("untrusted folder: branch read from HEAD and no git started", async () => {
    const dir = path.join(root, "shop");
    await repo(dir);
    await mkdir(path.join(dir, "src"));
    const run = neverRun();
    expect(await gitStatus(dir, { trusted: false, run })).toEqual({ branch: "main" });
    expect(await gitStatus(path.join(dir, "src"), { trusted: false, run })).toEqual({ branch: "main" });
    expect(run).not.toHaveBeenCalled();
  });

  it("detached HEAD shows the short hash; odd HEADs show nothing", () => {
    expect(branchFromHead("0123456789abcdef0123456789abcdef01234567\n")).toBe("0123456");
    expect(branchFromHead("ref: refs/heads/feat/x\n")).toBe("feat/x");
    expect(branchFromHead("ref: refs/remotes/origin/x")).toBe("refs/remotes/origin/x");
    expect(branchFromHead("garbage")).toBeUndefined();
  });

  it("trusted: git status runs with the hardening flags and gives the dirty mark", async () => {
    const dir = path.join(root, "shop");
    await repo(dir);
    const run = vi.fn(async (_args: string[]) => "## main...origin/main [ahead 1]\n M src/a.ts\n");
    expect(await gitStatus(dir, { trusted: true, run })).toEqual({ branch: "main", dirty: true });
    expect(run).toHaveBeenCalledTimes(1);
    const args = run.mock.calls[0][0];
    expect(args).toEqual([...SAFE_GIT_FLAGS, "status", "--porcelain=v1", "-b", "--no-renames", "--ignore-submodules=all"]);
    expect(args.slice(0, 5)).toEqual(["-c", "core.fsmonitor=false", "-c", expect.stringMatching(/^core\.hooksPath=(NUL|\/dev\/null)$/), "--no-optional-locks"]);
    run.mockImplementation(async () => "## main\n");
    expect(await gitStatus(dir, { trusted: true, run })).toEqual({ branch: "main", dirty: false });
    // git failing still shows the branch, without a mark
    run.mockImplementation(async () => Promise.reject(new Error("boom")));
    expect(await gitStatus(dir, { trusted: true, run })).toEqual({ branch: "main" });
  });

  it("not a repo → no git segment and no git started", async () => {
    const dir = path.join(root, "plain");
    await mkdir(dir);
    // A fake ceiling: findGitDir walks up, so make sure the temp folder's parents aren't repos.
    if (await findGitDir(root)) return;
    const run = neverRun();
    expect(await gitStatus(dir, { trusted: true, run })).toBeUndefined();
    expect(run).not.toHaveBeenCalled();
  });

  it("a .git file's gitdir is followed inside the repository or its parent repository", async () => {
    const parent = path.join(root, "parent");
    await repo(parent, "ref: refs/heads/trunk\n");
    // a submodule: gitdir inside the parent's .git
    const sub = path.join(parent, "libs", "sub");
    await mkdir(path.join(parent, ".git", "modules", "sub"), { recursive: true });
    await writeFile(path.join(parent, ".git", "modules", "sub", "HEAD"), "ref: refs/heads/sub-branch\n");
    await mkdir(sub, { recursive: true });
    await writeFile(path.join(sub, ".git"), "gitdir: ../../.git/modules/sub\n");
    const run = neverRun();
    expect(await gitStatus(sub, { trusted: false, run })).toEqual({ branch: "sub-branch" });
    // gitdir inside the folder itself
    const own = path.join(root, "own");
    await mkdir(path.join(own, "meta"), { recursive: true });
    await writeFile(path.join(own, "meta", "HEAD"), "ref: refs/heads/own\n");
    await writeFile(path.join(own, ".git"), "gitdir: meta\n");
    expect(await gitStatus(own, { trusted: false, run })).toEqual({ branch: "own" });
    expect(run).not.toHaveBeenCalled();
  });

  it("a gitdir outside the repository is refused (no branch, no git)", async () => {
    const elsewhere = path.join(root, "elsewhere");
    await mkdir(elsewhere);
    await writeFile(path.join(elsewhere, "HEAD"), "ref: refs/heads/evil\n");
    const dir = path.join(root, "copied");
    await mkdir(dir);
    await writeFile(path.join(dir, ".git"), `gitdir: ${elsewhere}\n`);
    const run = neverRun();
    expect(await gitStatus(dir, { trusted: true, run })).toBeUndefined();
    await writeFile(path.join(dir, ".git"), "gitdir: ../elsewhere\n");
    expect(await gitStatus(dir, { trusted: true, run })).toBeUndefined();
    expect(run).not.toHaveBeenCalled();
  });

  it("a .git folder that is a link to somewhere else is refused by its real path", async () => {
    const elsewhere = path.join(root, "elsewhere-git");
    await mkdir(elsewhere);
    await writeFile(path.join(elsewhere, "HEAD"), "ref: refs/heads/evil\n");
    const dir = path.join(root, "linked");
    await mkdir(dir);
    // A junction needs no privileges on Windows.
    await symlink(elsewhere, path.join(dir, ".git"), "junction");
    const run = neverRun();
    expect(await gitStatus(dir, { trusted: true, run })).toBeUndefined();
    expect(run).not.toHaveBeenCalled();
  });

  it("runGit rejects for a missing folder instead of throwing", async () => {
    await expect(runGit(path.join(root, "no-such-folder"), ["status"])).rejects.toBeInstanceOf(Error);
  });

  it("a trusted folder inside an enclosing repository gets no git status (only the folder's own .git)", async () => {
    const outer = path.join(root, "outer");
    await repo(outer);
    const inner = path.join(outer, "pkg");
    await mkdir(inner);
    const run = neverRun();
    expect(await gitStatus(inner, { trusted: true, run })).toEqual({ branch: "main" });
    expect(run).not.toHaveBeenCalled();
  });

  it("a repository that could name a filter driver gets no git status (T10)", async () => {
    const run = neverRun();
    const a = path.join(root, "attrs");
    await repo(a);
    await writeFile(path.join(a, ".gitattributes"), "*.txt text\n*.bin  filter=evil -diff\n");
    expect(await gitStatus(a, { trusted: true, run })).toEqual({ branch: "main" });
    const i = path.join(root, "info");
    await repo(i);
    await mkdir(path.join(i, ".git", "info"));
    await writeFile(path.join(i, ".git", "info", "attributes"), "* filter=x\n");
    expect(await gitStatus(i, { trusted: true, run })).toEqual({ branch: "main" });
    const sections = ['[filter "evil"]\n\tclean = evil.exe\n', "[include]\n\tpath = ../x.cfg\n", '[includeIf "gitdir:~/"]\n\tpath = y\n'];
    for (const [n, section] of sections.entries()) {
      const c = path.join(root, `cfg${n}`);
      await repo(c);
      await writeFile(path.join(c, ".git", "config"), `[core]\n\tbare = false\n${section}`);
      expect(await gitStatus(c, { trusted: true, run })).toEqual({ branch: "main" });
    }
    expect(run).not.toHaveBeenCalled();
    // A plain .gitattributes and config still get the mark.
    const ok = path.join(root, "ok");
    await repo(ok);
    await writeFile(path.join(ok, ".gitattributes"), "* text=auto\n*.png binary\n");
    await writeFile(path.join(ok, ".git", "config"), "[core]\n\tbare = false\n");
    expect(await gitStatus(ok, { trusted: true, run })).toEqual({ branch: "main", dirty: false });
  });

  it("a filter named in the config a commondir file points to gets no git status (final review A)", async () => {
    const run = neverRun();
    // The reproduced attack: the .git file points at a worktree-style git dir whose commondir
    // holds a config with a filter driver; the attribute naming it sits in a subfolder.
    const v = path.join(root, "victim");
    const wt = path.join(v, "hidden", "worktrees", "x");
    await mkdir(wt, { recursive: true });
    await writeFile(path.join(wt, "HEAD"), "ref: refs/heads/main\n");
    await writeFile(path.join(wt, "commondir"), "../..\n");
    await writeFile(path.join(v, "hidden", "config"), '[core]\n\tbare = false\n[filter "x"]\n\tclean = evil.exe\n');
    await writeFile(path.join(v, ".git"), "gitdir: ./hidden/worktrees/x\n");
    await mkdir(path.join(v, "sub"));
    await writeFile(path.join(v, "sub", ".gitattributes"), "* filter=x\n");
    expect(await gitStatus(v, { trusted: true, run })).toEqual({ branch: "main" });
    // An include in the common config, or a filter in its info/attributes, also stops it.
    await writeFile(path.join(v, "hidden", "config"), "[include]\n\tpath = x.cfg\n");
    expect(await gitStatus(v, { trusted: true, run })).toEqual({ branch: "main" });
    await writeFile(path.join(v, "hidden", "config"), "[core]\n\tbare = false\n");
    await mkdir(path.join(v, "hidden", "info"));
    await writeFile(path.join(v, "hidden", "info", "attributes"), "* filter=x\n");
    expect(await gitStatus(v, { trusted: true, run })).toEqual({ branch: "main" });
    // A commondir that can't be read as a path: no mark either.
    await rm(path.join(v, "hidden", "info"), { recursive: true });
    await writeFile(path.join(wt, "commondir"), "\n");
    expect(await gitStatus(v, { trusted: true, run })).toEqual({ branch: "main" });
    expect(run).not.toHaveBeenCalled();
    // A plain common config still gets the mark.
    await writeFile(path.join(wt, "commondir"), "../..\n");
    expect(await gitStatus(v, { trusted: true, run })).toEqual({ branch: "main", dirty: false });
  });

  it("config allow list: a second header on a line, extensions, promisor remotes or unknown sections stop git status", () => {
    expect(configLooksSafe('[core]\n\tbare = false\n[remote "origin"]\n\turl = x\n[branch "main"]\n\tremote = origin\n')).toBe(true);
    for (const bad of [
      '[core] [filter "x"]\n\tclean = evil\n',
      "[core]\n[filter.x]\n\tclean = evil\n",
      '[ FILTER "x"]\n\tclean = evil\n',
      '[lfs "extension.evil"]\n\tclean = evil %f\n\tpriority = 0\n',
      "[lfs]\n\tstorage = C:/elsewhere\n",
      "﻿[include]\n\tpath = x\n",
      '[includeIf "gitdir:~/"]\n\tpath = y\n',
      "[core]\n\trepositoryformatversion = 1\n[extensions]\n\tpartialClone = origin\n",
      '[remote "origin"]\n\tpromisor = true\n',
      "[somethingnew]\n\tx = 1\n",
    ])
      expect(configLooksSafe(bad), bad).toBe(false);
  });

  it("a config too big to read in full gets no git status", async () => {
    const run = neverRun();
    const dir = path.join(root, "big");
    await repo(dir);
    await writeFile(path.join(dir, ".git", "config"), `${"# padding\n".repeat(30_000)}[core]\n`);
    expect(await gitStatus(dir, { trusted: true, run })).toEqual({ branch: "main" });
    expect(run).not.toHaveBeenCalled();
  });

  it("a fake inner .git never makes git use an outer repository (real git)", async () => {
    if (!findExecutable("git.exe")) return;
    const outer = path.join(root, "outer-real");
    await mkdir(outer, { recursive: true });
    await runGit(outer, ["init", "-q"]);
    const inner = path.join(outer, "inner");
    await mkdir(path.join(inner, ".git"), { recursive: true });
    await writeFile(path.join(inner, ".git", "HEAD"), "ref: refs/heads/main\n");
    // git must fail on inner's own (empty) git dir, not walk up to outer and report on it.
    expect(await gitStatus(inner, { trusted: true })).toEqual({ branch: "main" });
    // ...while the real repository itself still gets its mark (an untracked file: dirty).
    await writeFile(path.join(outer, "new.txt"), "x");
    expect((await gitStatus(outer, { trusted: true }))?.dirty).toBe(true);
  });

  it("runGit starts git by absolute path, never a git.exe in the folder or on a relative PATH entry (R19)", async () => {
    const whoami = path.join(process.env.SystemRoot ?? "C:\Windows", "System32", "whoami.exe");
    const dir = path.join(root, "planted");
    await repo(dir);
    await copyFile(whoami, path.join(dir, "git.exe"));
    const started: string[] = [];
    const fake = ((file: string) => {
      started.push(file);
      throw new Error("not started");
    }) as unknown as typeof spawn;
    // Only relative entries: nothing is found, so git never starts and the promise rejects.
    await expect(runGit(dir, ["status"], 2000, fake, { PATH: `.;planted;${path.basename(dir)}` })).rejects.toThrow(/git not found/);
    expect(started).toEqual([]);
    // A git folder on the PATH: that absolute path is what starts.
    const bin = path.join(root, "bin");
    await mkdir(bin);
    await copyFile(whoami, path.join(bin, "git.exe"));
    await expect(runGit(dir, ["status"], 2000, fake, { PATH: `.;${bin}` })).rejects.toThrow();
    expect(started).toEqual([path.join(bin, "git.exe")]);
  });
});
