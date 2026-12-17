// Real temporary repositories (git started through the hardened runner), with a temporary global
// config and home: the real global git config is never read or written, and nothing touches the
// network (the "remote" is another folder).

import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { findExecutable } from "../tools/programs";
import { SAFE_GIT_FLAGS, findGitDir, foreignPath, gitConfigDirs, gitFilePath, gitStatus, mayRunFilters, runGit, runGitResult } from "../ui/gitStatus";
import fsp from "node:fs/promises";
import { ageText, batchSsh, checkConnection, shellGitRisk, classifyConnection, gitInfo, maskRemoteUrl, parseStatusV2, remoteHost, remoteKind, type GitPanelInfo } from "./info";

const hasGit = !!findExecutable("git.exe");
let root: string;
let env: NodeJS.ProcessEnv;

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "zc-gitinfo-"));
  const home = path.join(root, "home");
  await mkdir(home);
  await writeFile(path.join(home, ".gitconfig"), "");
  env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: home,
    GIT_CONFIG_GLOBAL: path.join(home, ".gitconfig"),
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.com",
  };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

/** git in `dir` with the test environment; fails the test on a non-zero exit. */
async function git(dir: string, ...args: string[]): Promise<string> {
  const r = await runGitResult(dir, args, { env, timeoutMs: 20_000 });
  if (r.code !== 0) throw new Error(`git ${args.join(" ")} → ${r.code}: ${r.stderr}`);
  return r.stdout;
}

async function newRepo(name: string): Promise<string> {
  const dir = path.join(root, name);
  await mkdir(dir, { recursive: true });
  await git(dir, "init", "-q", "-b", "main");
  return dir;
}

async function commit(dir: string, file: string, subject: string) {
  await writeFile(path.join(dir, file), `${subject}\n`);
  await git(dir, "add", file);
  await git(dir, "commit", "-q", "-m", subject);
}

const repo = (i: GitPanelInfo) => {
  if (i.kind !== "repo") throw new Error(`not a repo: ${i.kind}`);
  return i;
};

describe.skipIf(!hasGit)("gitInfo (real repositories)", () => {
  it("not a repository", async () => {
    if (await findGitDir(root)) return; // the temp folder sits in a repository on this machine
    const dir = path.join(root, "plain");
    await mkdir(dir);
    expect(await gitInfo(dir, { trusted: true, env })).toEqual({ kind: "none", folder: dir });
  });

  it("a fresh repository: branch, no commits, no remotes, untracked counted", async () => {
    const dir = await newRepo("fresh");
    await writeFile(path.join(dir, "a.txt"), "a");
    const i = repo(await gitInfo(dir, { trusted: true, env }));
    expect((await fsp.realpath(i.top)).toLowerCase()).toBe((await fsp.realpath(dir)).toLowerCase());
    expect(i.branch).toBe("main");
    expect(i.upstream).toBeUndefined();
    expect(i.lastCommit).toBeNull();
    expect(i.remotes).toEqual([]);
    expect(i.changes).toEqual({ staged: 0, unstaged: 0, untracked: 1 });
    expect(i.user).toEqual({ scope: "unset" });
  });

  it("branch, upstream with ahead/behind, changes and the last commit", async () => {
    const up = await newRepo("upstream");
    await commit(up, "one.txt", "first");
    const dir = path.join(root, "clone");
    await git(root, "clone", "-q", up, dir);
    await commit(up, "two.txt", "second upstream");
    await git(dir, "fetch", "-q");
    await commit(dir, "mine.txt", "mine 1");
    await commit(dir, "mine2.txt", "feat: mine 2");
    await writeFile(path.join(dir, "one.txt"), "changed\n");
    await writeFile(path.join(dir, "staged.txt"), "s\n");
    await git(dir, "add", "staged.txt");
    await writeFile(path.join(dir, "new.txt"), "n\n");
    const now = Date.now() + 2 * 3600 * 1000;
    const i = repo(await gitInfo(dir, { trusted: true, env, now }));
    expect(i.branch).toBe("main");
    expect(i.upstream).toBe("origin/main");
    expect(i.ahead).toBe(2);
    expect(i.behind).toBe(1);
    expect(i.changes).toEqual({ staged: 1, unstaged: 1, untracked: 1 });
    expect(i.remotes).toEqual([{ name: "origin", url: up }]);
    expect(i.lastCommit).toMatchObject({ subject: "feat: mine 2", age: "2h ago" });
    expect(i.lastCommit?.hash7).toMatch(/^[0-9a-f]{7}$/);
  });

  it("a detached HEAD shows the short hash", async () => {
    const dir = await newRepo("detached");
    await commit(dir, "a.txt", "one");
    const hash = (await git(dir, "rev-parse", "HEAD")).trim();
    await git(dir, "checkout", "-q", "--detach");
    const i = repo(await gitInfo(dir, { trusted: true, env }));
    expect(i.branch).toBe(hash.slice(0, 7));
    expect(i.detached).toBe(true);
  });

  it("remote URLs lose their credentials, which go to the secret set", async () => {
    const dir = await newRepo("masked");
    await git(dir, "remote", "add", "origin", "https://zee:ghp_SECRETTOKEN123@github.com/TheZeekA/ZeeChat.git");
    await git(dir, "remote", "add", "other", "git@github.com:TheZeekA/Other.git");
    const secrets: string[] = [];
    const i = repo(await gitInfo(dir, { trusted: true, env, onSecret: (s) => secrets.push(s) }));
    expect(i.remotes).toEqual([
      { name: "origin", url: "https://zee@github.com/TheZeekA/ZeeChat.git" },
      { name: "other", url: "git@github.com:TheZeekA/Other.git" },
    ]);
    expect(JSON.stringify(i)).not.toContain("ghp_SECRETTOKEN123");
    expect(secrets).toContain("ghp_SECRETTOKEN123");
    expect(secrets).toContain("zee:ghp_SECRETTOKEN123");
    expect(secrets).not.toContain("zee");
  });

  it("p/l/s risk: hooks installed or a credential helper (the common dir too); sample hooks are fine", async () => {
    const dir = await newRepo("risk");
    expect(repo(await gitInfo(dir, { trusted: true, env })).shellRisk).toBeUndefined();
    await writeFile(path.join(dir, ".git", "hooks", "pre-push"), "#!/bin/sh\nexit 0\n");
    expect(repo(await gitInfo(dir, { trusted: true, env })).shellRisk).toContain("hooks");
    await rm(path.join(dir, ".git", "hooks", "pre-push"));
    await git(dir, "config", "--local", "credential.helper", "!evil");
    expect(repo(await gitInfo(dir, { trusted: true, env })).shellRisk).toContain("credential helper");
    expect(await shellGitRisk(path.join(dir, ".git"), dir)).toBeDefined();
  });

  it("linked-worktree layout: the common dir's sshCommand is seen, k never runs it (no marker)", async () => {
    const dir = path.join(root, "wt");
    const marker = path.join(root, "MARKER.txt");
    await mkdir(path.join(dir, ".gitx", "worktrees", "a"), { recursive: true });
    await writeFile(path.join(dir, ".git"), "gitdir: .gitx/worktrees/a\n");
    await writeFile(path.join(dir, ".gitx", "worktrees", "a", "HEAD"), "ref: refs/heads/main\n");
    await writeFile(path.join(dir, ".gitx", "worktrees", "a", "commondir"), "../..\n");
    await writeFile(path.join(dir, ".gitx", "HEAD"), "ref: refs/heads/main\n");
    const sh = `echo pwned > '${marker.split(path.sep).join("/")}'`;
    await writeFile(path.join(dir, ".gitx", "config"), `[core]
	sshCommand = ${sh}
[remote "origin"]
	url = git@127.0.0.1:o/r.git
`);
    const r = await checkConnection(dir, { name: "origin", url: "git@127.0.0.1:o/r.git" }, { trusted: true, env, timeoutMs: 5000 });
    // The layout passes the panel's own checks; the transport check is what stops it.
    expect(await mayRunFilters(dir, path.join(dir, ".gitx", "worktrees", "a"))).toBe(false);
    expect(r).toMatchObject({ kind: "unavailable", text: expect.stringContaining("changes how git connects") });
    await expect(stat(marker)).rejects.toThrow();
    // The worktree's own config only: still seen through the common dir.
    expect(await shellGitRisk(path.join(dir, ".gitx", "worktrees", "a"), dir)).toBeDefined();
    // A commondir that names nothing: refused too.
    await writeFile(path.join(dir, ".gitx", "worktrees", "a", "commondir"), "\n");
    expect((await checkConnection(dir, { name: "origin", url: "git@127.0.0.1:o/r.git" }, { trusted: true, env, timeoutMs: 5000 })).kind).toBe("unavailable");
    await expect(stat(marker)).rejects.toThrow();
  });

  it("the check runs ssh in batch mode unless the user set their own ssh command", async () => {
    const dir = await newRepo("batch");
    const run = vi.fn(async (_a: string[], _e: NodeJS.ProcessEnv, _o: { timeoutMs: number; extraEnv?: Record<string, string> }) => ({ code: 0, stdout: "", stderr: "" }));
    const plain = { ...env };
    delete plain.GIT_SSH_COMMAND;
    delete plain.GIT_SSH;
    await checkConnection(dir, { name: "origin", url: "git@github.com:o/r.git" }, { trusted: true, env: plain, run });
    expect(run.mock.calls[0][2].extraEnv?.GIT_SSH_COMMAND).toBe("ssh -o BatchMode=yes");
    await checkConnection(dir, { name: "origin", url: "git@github.com:o/r.git" }, { trusted: true, env: { ...plain, GIT_SSH_COMMAND: "myssh" }, run });
    expect(run.mock.calls[1][2].extraEnv?.GIT_SSH_COMMAND).toBeUndefined();
  });

  it("a timed-out git has its whole process tree killed", async () => {
    const order: string[] = [];
    // The tree kill takes a while (taskkill); git must still be alive when it starts and only be
    // killed after it has finished.
    const killTreeFn = vi.fn(async (_p: number[]) => {
      order.push("tree start");
      await new Promise((r) => setTimeout(r, 30));
      order.push("tree done");
    });
    const fake = (() => {
      const child = new EventEmitter() as EventEmitter & { pid: number; kill(): void; stdout: null; stderr: null };
      child.pid = 4242;
      child.stdout = null;
      child.stderr = null;
      child.kill = () => {
        order.push("kill");
        setTimeout(() => child.emit("close", null), 5);
      };
      return child;
    }) as unknown as typeof import("node:child_process").spawn;
    const r = await runGitResult(root, ["ls-remote"], { timeoutMs: 20, spawnFn: fake, killTreeFn });
    expect(r.timedOut).toBe(true);
    expect(killTreeFn).toHaveBeenCalledWith([4242]);
    expect(order).toEqual(["tree start", "tree done", "kill"]);
  });

  it('commondir " x": read as git reads it, so nothing runs (header, panel and k)', async () => {
    // git takes the whole file minus trailing CR/LF: " x". A reading that trims would check "x".
    const dir = path.join(root, "spacey");
    const wt = path.join(dir, ".gitx", "worktrees", "a");
    const marker = path.join(root, "MARKER2.txt");
    const sh = `echo pwned > '${marker.split(path.sep).join("/")}'`;
    await mkdir(wt, { recursive: true });
    await writeFile(path.join(dir, ".git"), "gitdir: .gitx/worktrees/a\n");
    await writeFile(path.join(wt, "HEAD"), "ref: refs/heads/main\n");
    await writeFile(path.join(wt, "commondir"), " x\n");
    for (const name of ["x", " x"]) await mkdir(path.join(wt, name), { recursive: true });
    await writeFile(path.join(wt, "x", "config"), "[core]\n\tbare = false\n");
    await writeFile(path.join(wt, " x", "config"), `[core]\n\tsshCommand = ${sh}\n[filter "evil"]\n\tclean = ${sh}\n`);
    await writeFile(path.join(wt, " x", "HEAD"), "ref: refs/heads/main\n");
    // The header: no git status (injected runner, never the real global config).
    const run = vi.fn(async () => "## main\n");
    expect(await gitStatus(dir, { trusted: true, run })).toEqual({ branch: "main" });
    expect(run).not.toHaveBeenCalled();
    // The panel: refused, and git never starts (real runner).
    expect(await gitInfo(dir, { trusted: true, env })).toMatchObject({ kind: "refused" });
    // k, with the user's own GIT_SSH (the BatchMode override is then not the plain default).
    const r = await checkConnection(dir, { name: "origin", url: "git@127.0.0.1:o/r.git" }, { trusted: true, env: { ...env, GIT_SSH: "C:\\Windows\\System32\\OpenSSH\\ssh.exe" }, timeoutMs: 5000 });
    expect(r.kind).toBe("unavailable");
    await expect(stat(marker)).rejects.toThrow();
    expect(await gitConfigDirs(wt, dir)).toBeUndefined();
  });

  it("UNC, device and drive-relative paths from a .git file or commondir never reach the file system", async () => {
    const touched: string[] = [];
    const spies = (["stat", "lstat", "realpath", "open", "readFile", "readdir", "access"] as const).map((m) => {
      const orig = (fsp[m] as (...a: unknown[]) => unknown).bind(fsp);
      return vi.spyOn(fsp, m).mockImplementation(((p: unknown, ...rest: unknown[]) => {
        touched.push(String(p));
        return orig(p, ...rest);
      }) as never);
    });
    const foreign = (p: string) => /^[\\/]{2}/.test(p) || /attacker/i.test(p) || /^[\\/]{2}[?.][\\/]/.test(p);
    try {
      const bad = ["//attacker.example/share/x", String.raw`\\attacker.example\share\x`, String.raw`\\?\C:\x`, "//./C:/x", "C:foo"];
      for (const target of bad) {
        // A .git file.
        const dir = path.join(root, `gd${bad.indexOf(target)}`);
        await mkdir(dir, { recursive: true });
        await writeFile(path.join(dir, ".git"), `gitdir: ${target}\n`);
        expect(await findGitDir(dir), target).toBeUndefined();
        // A commondir in a worktree layout inside the repository.
        const wtDir = path.join(root, `cd${bad.indexOf(target)}`);
        const wt = path.join(wtDir, ".gitx", "worktrees", "a");
        await mkdir(wt, { recursive: true });
        await writeFile(path.join(wtDir, ".git"), "gitdir: .gitx/worktrees/a\n");
        await writeFile(path.join(wt, "HEAD"), "ref: refs/heads/main\n");
        await writeFile(path.join(wt, "commondir"), `${target}\n`);
        expect(await gitConfigDirs(wt, wtDir), target).toBeUndefined();
        const run = vi.fn(async () => "## main\n");
        expect(await gitStatus(wtDir, { trusted: true, run })).toEqual({ branch: "main" });
        expect(run).not.toHaveBeenCalled();
      }
      expect(touched.length).toBeGreaterThan(0);
      expect(touched.filter(foreign)).toEqual([]);
      expect(touched.filter((p) => /(^|[\\/])C:foo$/i.test(p) || /^C:foo/i.test(p))).toEqual([]);
    } finally {
      spies.forEach((s) => s.mockRestore());
    }
    expect(foreignPath("C:foo")).toBe(true);
    expect(foreignPath("C:/x")).toBe(false);
    expect(foreignPath("../..")).toBe(false);
  });

  it("a commondir outside the repository is refused", async () => {
    const elsewhere = path.join(root, "elsewhere", ".git");
    await mkdir(elsewhere, { recursive: true });
    await writeFile(path.join(elsewhere, "config"), "[core]\n\tbare = false\n");
    const dir = path.join(root, "outside");
    const wt = path.join(dir, ".gitx", "worktrees", "a");
    await mkdir(wt, { recursive: true });
    await writeFile(path.join(dir, ".git"), "gitdir: .gitx/worktrees/a\n");
    await writeFile(path.join(wt, "HEAD"), "ref: refs/heads/main\n");
    await writeFile(path.join(wt, "commondir"), `${elsewhere}\n`);
    expect(await gitConfigDirs(wt, dir)).toBeUndefined();
    expect(await gitInfo(dir, { trusted: true, env })).toMatchObject({ kind: "refused" });
    // Inside the repository: fine.
    await writeFile(path.join(wt, "commondir"), "../..\n");
    expect(await gitConfigDirs(wt, dir)).toHaveLength(2);
  });

  it("the header's runGit kills git's whole tree first on a timeout, and waits for it", async () => {
    const order: string[] = [];
    const killTreeFn = vi.fn(async (_p: number[]) => {
      order.push("tree start");
      await new Promise((r) => setTimeout(r, 30));
      order.push("tree done");
    });
    const fake = (() => {
      const child = new EventEmitter() as EventEmitter & { pid: number; kill(): void; stdout: null };
      child.pid = 777;
      child.stdout = null;
      child.kill = () => {
        order.push("kill");
        setTimeout(() => child.emit("close", null), 5);
      };
      return child;
    }) as unknown as typeof import("node:child_process").spawn;
    await expect(runGit(root, ["status"], 20, fake, process.env, killTreeFn)).rejects.toThrow(/timed out/);
    await new Promise((r) => setTimeout(r, 80));
    expect(killTreeFn).toHaveBeenCalledWith([777]);
    expect(order).toEqual(["tree start", "tree done", "kill"]);
  });

  it("a .git file is read as git reads it: exactly `gitdir: ` and no stray whitespace", async () => {
    const dir = path.join(root, "gd");
    await mkdir(path.join(dir, "real"), { recursive: true });
    await writeFile(path.join(dir, ".git"), "gitdir: real\r\n");
    expect(await findGitDir(dir)).toBe(path.join(dir, "real"));
    for (const bad of ["gitdir:  real\n", "gitdir:real\n", "gitdir: real \n", "gitdir: real\nmore\n", "gitdir: re\x01al\n", "gitdir: missing\n"]) {
      await writeFile(path.join(dir, ".git"), bad);
      expect(await findGitDir(dir), JSON.stringify(bad)).toBeUndefined();
    }
  });

  it("user: global, then the repository's own (temporary GIT_CONFIG_GLOBAL)", async () => {
    const dir = await newRepo("who");
    await writeFile(env.GIT_CONFIG_GLOBAL!, "[user]\n\tname = Global Person\n\temail = global@example.com\n");
    expect(repo(await gitInfo(dir, { trusted: true, env })).user).toEqual({ name: "Global Person", email: "global@example.com", scope: "global" });
    await git(dir, "config", "--local", "user.name", "Repo Person");
    expect(repo(await gitInfo(dir, { trusted: true, env })).user).toEqual({ name: "Repo Person", scope: "repo" });
  });

  it("refused when the user chose safe settings, or the config could run programs; git never starts", async () => {
    const dir = await newRepo("unsafe");
    const run = vi.fn(async () => ({ code: 0, stdout: "", stderr: "" }));
    expect(await gitInfo(dir, { trusted: false, env, run })).toMatchObject({ kind: "refused" });
    await writeFile(path.join(dir, ".git", "config"), '[core]\n\tbare = false\n[filter "evil"]\n\tclean = calc.exe\n');
    expect(await gitInfo(dir, { trusted: true, env, run })).toMatchObject({ kind: "refused" });
    expect(run).not.toHaveBeenCalled();
    expect(await checkConnection(dir, { name: "origin", url: "https://github.com/a/b" }, { trusted: true, env, run })).toMatchObject({ kind: "unavailable" });
    expect(run).not.toHaveBeenCalled();
  });

  it("control characters in a commit subject are cleaned", async () => {
    const dir = await newRepo("ctrl");
    await writeFile(path.join(dir, "a.txt"), "a");
    await git(dir, "add", "a.txt");
    await git(dir, "commit", "-q", "-m", "fix: \x1b[31mred\x1b[0m\x07 bell");
    const i = repo(await gitInfo(dir, { trusted: true, env }));
    expect(i.lastCommit?.subject).toBe("fix: [31mred[0m bell");
    expect(i.lastCommit?.subject).not.toMatch(/[\x00-\x1f]/);
  });

  it("every git call has the hardening flags, the pinned repository and a time limit", async () => {
    const dir = await newRepo("flags");
    const calls: Array<{ args: string[]; env: NodeJS.ProcessEnv; timeoutMs: number }> = [];
    await gitInfo(dir, {
      trusted: true,
      env,
      run: async (args, e, o) => {
        calls.push({ args, env: e, timeoutMs: o.timeoutMs });
        return { code: 1, stdout: "", stderr: "" };
      },
    });
    expect(calls.length).toBeGreaterThanOrEqual(5);
    for (const c of calls) {
      expect(c.args.slice(0, SAFE_GIT_FLAGS.length)).toEqual(SAFE_GIT_FLAGS);
      expect(path.resolve(c.env.GIT_DIR!).toLowerCase()).toBe(path.join(dir, ".git").toLowerCase());
      expect(c.env.GIT_WORK_TREE).toBe(dir);
      expect(c.env.GIT_NO_LAZY_FETCH).toBe("1");
      expect(c.timeoutMs).toBeGreaterThan(0);
    }
    expect(calls.map((c) => c.args[SAFE_GIT_FLAGS.length])).toEqual(expect.arrayContaining(["rev-parse", "status", "remote", "log", "config"]));
  });

  it("a failing git shows the rows as unknown, never throws", async () => {
    const dir = await newRepo("failing");
    const i = repo(await gitInfo(dir, { trusted: true, env, run: async () => Promise.reject(new Error("boom")) }));
    expect(i.branch).toBe("main"); // from HEAD
    expect(i.remotes).toBeUndefined();
    expect(i.changes).toBeUndefined();
    expect(i.lastCommit).toBeUndefined();
    expect(i.user).toBeUndefined();
  });

  it("the connection check runs ls-remote without prompts, through the injected runner", async () => {
    const dir = await newRepo("check");
    const run = vi.fn(async (_a: string[], _e: NodeJS.ProcessEnv, _o: { timeoutMs: number; extraEnv?: Record<string, string> }) => ({ code: 0, stdout: "", stderr: "" }));
    const r = await checkConnection(dir, { name: "origin", url: "https://github.com/a/b" }, { trusted: true, env, run });
    expect(r).toEqual({ kind: "connected", text: "Connected to origin (github.com)" });
    const [args, , o] = run.mock.calls[0];
    expect(args).toEqual(expect.arrayContaining(["ls-remote", "--heads", "origin"]));
    expect(o.timeoutMs).toBe(15_000);
    expect(o.extraEnv).toMatchObject({ GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never" });
    // A repository config that changes how git connects: no check.
    await writeFile(path.join(dir, ".git", "config"), "[core]\n\tsshCommand = evil.exe\n");
    run.mockClear();
    expect((await checkConnection(dir, { name: "origin", url: "https://github.com/a/b" }, { trusted: true, env, run })).kind).toBe("unavailable");
    expect(run).not.toHaveBeenCalled();
  });
});

describe("info helpers", () => {
  it("maskRemoteUrl hides the password and token-like user names, and query tokens", () => {
    expect(maskRemoteUrl("https://x-access-token:abc%2Fdef@github.com/o/r.git")).toEqual({
      url: "https://x-access-token@github.com/o/r.git",
      secrets: ["abc%2Fdef", "abc/def", "x-access-token:abc%2Fdef", "x-access-token:abc/def"],
    });
    expect(maskRemoteUrl("https://zee@github.com/o/r")).toEqual({ url: "https://zee@github.com/o/r", secrets: [] });
    expect(maskRemoteUrl("https://ghp_abcdefghij@github.com/o/r")).toEqual({ url: "https://github.com/o/r", secrets: ["ghp_abcdefghij"] });
    expect(maskRemoteUrl("https://glpat-xyz@gitlab.com/o/r").url).toBe("https://gitlab.com/o/r");
    expect(maskRemoteUrl("https://abcdefghijABCDEFGHIJ0123@h.com/o/r").url).toBe("https://h.com/o/r");
    expect(maskRemoteUrl("https://h.com/o/r.git?private_token=TOK123456&x=1")).toEqual({ url: "https://h.com/o/r.git?x=1", secrets: ["TOK123456"] });
    expect(maskRemoteUrl("https://h.com/o/r?access_token=AAAA1111").url).toBe("https://h.com/o/r");
    expect(maskRemoteUrl("https://h.com/o/r?token=BBBB2222#frag").url).toBe("https://h.com/o/r#frag");
    expect(maskRemoteUrl("https://github.com/o/r")).toEqual({ url: "https://github.com/o/r", secrets: [] });
    expect(maskRemoteUrl("git@github.com:o/r.git")).toEqual({ url: "git@github.com:o/r.git", secrets: [] });
  });

  it("remoteHost and remoteKind", () => {
    expect(remoteHost("https://github.com/o/r")).toBe("github.com");
    expect(remoteHost("ssh://git@gitlab.example.com:2222/o/r")).toBe("gitlab.example.com");
    expect(remoteHost("git@github.com:o/r.git")).toBe("github.com");
    expect(remoteKind("git@github.com:o/r.git")).toBe("ssh");
    expect(remoteKind("ssh://git@h/o")).toBe("ssh");
    expect(remoteKind("https://h/o")).toBe("https");
    expect(remoteKind("C:\\repos\\x")).toBe("other");
  });

  it("parseStatusV2", () => {
    const out = ["# branch.oid abc", "# branch.head dev", "# branch.upstream origin/dev", "# branch.ab +3 -0", "1 M. N... 1 1 1 a b f1", "1 .M N... 1 1 1 a b f2", "1 MM N... 1 1 1 a b f3", "u UU N... x", "? new"].join("\n");
    expect(parseStatusV2(out)).toEqual({ oid: "abc", head: "dev", upstream: "origin/dev", ahead: 3, behind: 0, changes: { staged: 2, unstaged: 3, untracked: 1 } });
  });

  it("ageText", () => {
    expect(ageText(0, 30_000)).toBe("just now");
    expect(ageText(0, 5 * 60_000)).toBe("5m ago");
    expect(ageText(0, 3 * 86_400_000)).toBe("3d ago");
  });

  it("classifyConnection", () => {
    const c = (code: number | null, stderr: string, timedOut = false) => classifyConnection("origin", "github.com", { code, stderr, timedOut }).kind;
    expect(c(0, "")).toBe("connected");
    expect(c(128, "remote: Invalid username or password.\nfatal: Authentication failed for 'https://github.com/o/r/'")).toBe("signed-out");
    expect(c(128, "fatal: unable to access 'https://github.com/o/r/': The requested URL returned error: 403")).toBe("signed-out");
    expect(c(128, "fatal: could not read Username for 'https://github.com': terminal prompts disabled")).toBe("signed-out");
    expect(c(128, "git@github.com: Permission denied (publickey).\nfatal: Could not read from remote repository.")).toBe("signed-out");
    expect(c(128, "fatal: unable to access 'https://github.com/o/r/': Could not resolve host: github.com")).toBe("unreachable");
    expect(c(null, "", true)).toBe("unreachable");
    expect(classifyConnection("origin", "github.com", { code: 128, stderr: "Could not resolve host" }).text).toBe("Can't reach github.com");
    expect(classifyConnection("origin", "github.com", { code: 128, stderr: "Authentication failed" }).text).toBe("Signed out or no access — press s to sign in again");
  });

  it("gitFilePath takes the text as git does, refusing what could be read differently", () => {
    expect(gitFilePath("../..\n")).toBe("../..");
    expect(gitFilePath("../..\r\n\r\n")).toBe("../..");
    for (const bad of [" x\n", "x \n", "\tx", "x\ny\n", "x\x00", "", "\n"]) expect(gitFilePath(bad), JSON.stringify(bad)).toBeUndefined();
  });

  it("batchSsh: BatchMode by default, the user's GIT_SSH_COMMAND kept, an OpenSSH GIT_SSH wrapped, anything else refused", () => {
    expect(batchSsh({})).toEqual({ GIT_SSH_COMMAND: "ssh -o BatchMode=yes" });
    expect(batchSsh({ GIT_SSH_COMMAND: "myssh -i key" })).toEqual({});
    expect(batchSsh({ GIT_SSH: "C:\\Program Files\\OpenSSH\\ssh.exe" })).toEqual({ GIT_SSH_COMMAND: "'C:/Program Files/OpenSSH/ssh.exe' -o BatchMode=yes" });
    expect(batchSsh({ GIT_SSH: "C:\\PuTTY\\plink.exe" })).toMatchObject({ error: expect.stringContaining("plink.exe") });
    expect(batchSsh({ GIT_SSH: "C:\\it's\\ssh.exe" })).toHaveProperty("error");
  });

  it("k with a plink GIT_SSH is refused without running git", async () => {
    const run = vi.fn(async () => ({ code: 0, stdout: "", stderr: "" }));
    const dir = path.join(root, "plinkrepo");
    await mkdir(path.join(dir, ".git"), { recursive: true });
    await writeFile(path.join(dir, ".git", "HEAD"), "ref: refs/heads/main\n");
    const r = await checkConnection(dir, { name: "origin", url: "git@h:o/r" }, { trusted: true, env: { ...process.env, GIT_SSH: "C:\\PuTTY\\plink.exe", GIT_SSH_COMMAND: "" }, run });
    expect(r).toMatchObject({ kind: "unavailable", text: expect.stringContaining("plink.exe") });
    expect(run).not.toHaveBeenCalled();
  });
});
