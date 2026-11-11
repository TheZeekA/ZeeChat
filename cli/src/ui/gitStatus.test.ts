import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SAFE_GIT_FLAGS, branchFromHead, findGitDir, gitStatus, runGit } from "./gitStatus";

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
    expect(args).toEqual([...SAFE_GIT_FLAGS, "status", "--porcelain=v1", "-b"]);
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
});
