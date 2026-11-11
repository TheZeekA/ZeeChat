import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { gitStatus, runGit } from "./gitStatus";

describe("gitStatus", () => {
  it("git status parsed (branch, dirty)", async () => {
    const calls: string[][] = [];
    const run = (out: string) => async (args: string[]) => {
      calls.push(args);
      return out;
    };
    expect(await gitStatus("C:\\p", run("## main...origin/main [ahead 1]\n"))).toEqual({ branch: "main", dirty: false });
    expect(calls[0]).toEqual(["status", "--porcelain=v1", "-b"]);
    expect(await gitStatus("C:\\p", run("## feat/x\n M src/a.ts\n?? b.txt\n"))).toEqual({ branch: "feat/x", dirty: true });
    expect(await gitStatus("C:\\p", run("## No commits yet on main\r\n"))).toEqual({ branch: "main", dirty: false });
    expect(await gitStatus("C:\\p", run("## HEAD (no branch)\n"))).toEqual({ branch: "HEAD", dirty: false });
  });

  it("not a repo → no git segment", async () => {
    expect(await gitStatus("C:\\p", async () => Promise.reject(new Error("fatal: not a git repository")))).toBeUndefined();
    expect(await gitStatus("C:\\p", async () => "")).toBeUndefined();
  });

  it("a real folder that is not a repository gives undefined", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "zc-git-"));
    try {
      await writeFile(path.join(dir, "a.txt"), "x");
      // GIT_CEILING_DIRECTORIES keeps git from finding a repository above the temp folder.
      const prev = process.env.GIT_CEILING_DIRECTORIES;
      process.env.GIT_CEILING_DIRECTORIES = path.dirname(dir);
      try {
        expect(await gitStatus(dir)).toBeUndefined();
      } finally {
        if (prev === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
        else process.env.GIT_CEILING_DIRECTORIES = prev;
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("runGit rejects for a missing folder instead of throwing", async () => {
    await expect(runGit(path.join(os.tmpdir(), "zc-no-such-folder-x9"), ["status"])).rejects.toBeInstanceOf(Error);
  });
});
