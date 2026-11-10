import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { isInside, resolvePath } from "./paths";

let tmp: string;
let root: string;
let outside: string;

beforeEach(async () => {
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "zc-paths-")));
  root = path.join(tmp, "proj");
  outside = path.join(tmp, "elsewhere");
  await fs.mkdir(path.join(root, "src"), { recursive: true });
  await fs.mkdir(outside, { recursive: true });
  await fs.writeFile(path.join(root, "src", "a.ts"), "x");
  await fs.writeFile(path.join(outside, "secret.txt"), "s");
});

afterEach(async () => {
  await fs.rm(tmp, { recursive: true, force: true });
});

const flipDrive = (p: string) =>
  /^[a-z]:/.test(p) ? p[0].toUpperCase() + p.slice(1) : /^[A-Z]:/.test(p) ? p[0].toLowerCase() + p.slice(1) : p;

describe("path guard catches escapes", () => {
  it("treats a relative path below the root as inside", async () => {
    const r = await resolvePath(root, "src/a.ts");
    expect(r.inside).toBe(true);
    expect(r.abs.toLowerCase()).toBe(path.join(root, "src", "a.ts").toLowerCase());
  });

  it("treats the root itself as inside", async () => {
    expect((await resolvePath(root, ".")).inside).toBe(true);
  });

  it("catches ..\\x", async () => {
    expect((await resolvePath(root, "..\\x")).inside).toBe(false);
    expect((await resolvePath(root, "src\\..\\..\\elsewhere\\secret.txt")).inside).toBe(false);
  });

  it("catches an absolute path elsewhere", async () => {
    expect((await resolvePath(root, "C:\\Windows\\win.ini")).inside).toBe(false);
    expect((await resolvePath(root, path.join(outside, "secret.txt"))).inside).toBe(false);
  });

  it("does not treat a sibling with the root as a name prefix as inside", async () => {
    await fs.mkdir(root + "2");
    expect((await resolvePath(root, root + "2")).inside).toBe(false);
    expect((await resolvePath(root, "..\\proj2\\f.txt")).inside).toBe(false);
  });

  it("compares drive letters case-insensitively (inside)", async () => {
    const r = await resolvePath(flipDrive(root), flipDrive(path.join(root, "src", "a.ts")));
    expect(r.inside).toBe(true);
    expect((await resolvePath(root, flipDrive(path.join(root, "src")))).inside).toBe(true);
  });

  it("catches a junction inside the root pointing outside", async () => {
    await fs.symlink(outside, path.join(root, "link"), "junction");
    expect((await resolvePath(root, "link\\secret.txt")).inside).toBe(false);
    expect((await resolvePath(root, "link")).inside).toBe(false);
    // A file that does not exist yet behind the junction: still outside.
    expect((await resolvePath(root, "link\\new\\file.txt")).inside).toBe(false);
  });

  it("catches a dangling junction pointing outside", async () => {
    const gone = path.join(tmp, "gone");
    await fs.mkdir(gone);
    await fs.symlink(gone, path.join(root, "dangling"), "junction");
    await fs.rm(gone, { recursive: true });
    expect((await resolvePath(root, "dangling\\x.txt")).inside).toBe(false);
  });

  it("treats a new file in a new folder inside the root as inside", async () => {
    const r = await resolvePath(root, "new\\deeper\\file.txt");
    expect(r.inside).toBe(true);
    expect(r.abs.toLowerCase()).toBe(path.join(root, "new", "deeper", "file.txt").toLowerCase());
  });

  it("isInside respects separator boundaries and drive roots", () => {
    expect(isInside("C:\\proj", "C:\\project2")).toBe(false);
    expect(isInside("C:\\proj", "c:\\PROJ\\x")).toBe(true);
    expect(isInside("C:\\", "C:\\anything")).toBe(true);
    expect(isInside("C:\\proj", "D:\\proj")).toBe(false);
  });
});
