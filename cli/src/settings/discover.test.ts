import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { findProjectSettings, projectRoot } from "./discover";
import { loadSettings } from "./load";

let root: string;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "zc-discover-"));
});
afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

async function put(rel: string, text = "{}"): Promise<string> {
  const p = path.join(root, rel);
  await fs.mkdir(path.dirname(p), { recursive: true });
  await fs.writeFile(p, text, "utf8");
  return p;
}

describe("findProjectSettings", () => {
  it("finds the project file in a parent folder", async () => {
    const file = await put("repo/zeechat-terminal-settings.json");
    await fs.mkdir(path.join(root, "repo", ".git"));
    await fs.mkdir(path.join(root, "repo", "src", "deep"), { recursive: true });
    expect(await findProjectSettings(path.join(root, "repo", "src", "deep"))).toBe(file);
  });

  it(".zeechat/settings.json wins in the same folder", async () => {
    await put("repo/zeechat-terminal-settings.json");
    const dot = await put("repo/.zeechat/settings.json");
    expect(await findProjectSettings(path.join(root, "repo"))).toBe(dot);
  });

  it("the nearest folder wins over a parent", async () => {
    await put("repo/.zeechat/settings.json");
    const near = await put("repo/pkg/zeechat-terminal-settings.json");
    expect(await findProjectSettings(path.join(root, "repo", "pkg"))).toBe(near);
  });

  it("stops at the git root: a file above the repo is ignored", async () => {
    await put("zeechat-terminal-settings.json");
    await fs.mkdir(path.join(root, "repo", ".git"), { recursive: true });
    await fs.mkdir(path.join(root, "repo", "src"), { recursive: true });
    expect(await findProjectSettings(path.join(root, "repo", "src"))).toBeUndefined();
  });

  it("a .git file (worktree) also marks the root", async () => {
    await put("zeechat-terminal-settings.json");
    await put("repo/.git", "gitdir: elsewhere");
    expect(await findProjectSettings(path.join(root, "repo"))).toBeUndefined();
  });

  it("a settings file in the git root itself is found", async () => {
    const file = await put("repo/zeechat-terminal-settings.json");
    await fs.mkdir(path.join(root, "repo", ".git"));
    expect(await findProjectSettings(path.join(root, "repo"))).toBe(file);
  });
});

describe("configPath", () => {
  it("replaces discovery of the project file", async () => {
    await put("repo/zeechat-terminal-settings.json", '{ "theme": "ember" }');
    await fs.mkdir(path.join(root, "repo", ".git"));
    const other = await put("elsewhere/test-settings.json", '{ "theme": "ocean" }');
    const r = await loadSettings({ folder: path.join(root, "repo"), dataDir: path.join(root, "data"), configPath: other, env: {} });
    expect(r.sources[0].settings.theme).toBe("ocean");
    expect(r.sources.map((s) => s.path)).toEqual([other]);
    expect(r.sources[0].scope).toBe("project");
  });

  it("a missing --config file is a warning", async () => {
    const r = await loadSettings({ folder: root, dataDir: path.join(root, "data"), configPath: path.join(root, "nope.json"), env: {} });
    expect(r.warnings.join("\n")).toContain("nope.json");
    expect(r.warnings.join("\n")).toContain("not found");
  });
});

describe("projectRoot (where Always allow approvals are saved)", () => {
  it("the settings file's folder, else the nearest git root, else the folder", async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), "zc-root-"));
    try {
      const repo = path.join(base, "repo");
      const sub = path.join(repo, "a", "b");
      await fs.mkdir(sub, { recursive: true });
      expect(await projectRoot(sub)).toBe(path.resolve(sub));
      await fs.mkdir(path.join(repo, ".git"));
      expect(await projectRoot(sub)).toBe(path.resolve(repo));
      expect(await projectRoot(sub, path.join(repo, "a", ".zeechat", "settings.json"))).toBe(path.join(repo, "a"));
      // A settings file that isn't above the folder (a --config file elsewhere) is not used.
      expect(await projectRoot(sub, path.join(base, "elsewhere", "zc.json"))).toBe(path.resolve(repo));
      // A .git or settings file in the user folder is too broad: the start folder is used.
      expect(await projectRoot(sub, undefined, repo)).toBe(path.resolve(sub));
      // ...and so is any folder above the user folder.
      expect(await projectRoot(sub, undefined, path.join(repo, "a"))).toBe(path.resolve(sub));
      expect(await projectRoot(sub, path.join(repo, "zeechat-terminal-settings.json"), repo)).toBe(path.resolve(sub));
    } finally {
      await fs.rm(base, { recursive: true, force: true });
    }
  });
});
