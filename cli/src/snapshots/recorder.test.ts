import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { snapshotDir } from "../sessions/store";
import { writeTextFile } from "../tools/textfile";
import { Snapshots, type SnapshotRecorder } from "./recorder";

let tmp: string;
let data: string;
let proj: string;
beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), "zc-snap-"));
  data = path.join(tmp, "data");
  proj = path.join(tmp, "proj");
  await fs.mkdir(proj, { recursive: true });
});
afterEach(async () => {
  await fs.rm(tmp, { recursive: true, force: true });
});

const make = (sessionId = "s1", extra: Record<string, unknown> = {}) => new Snapshots({ dataDir: data, folder: proj, sessionId, ...extra });

describe("Snapshots", () => {
  it("the first write of a file in a turn stores its original bytes once; later writes only move 'after'", async () => {
    const f = path.join(proj, "a.txt");
    await fs.writeFile(f, "one");
    const s = make();
    s.beginTurn("t1");
    await writeTextFile(f, "two", { bom: false, recorder: s });
    await writeTextFile(f, "three", { bom: false, recorder: s });
    const [turn] = s.turns();
    expect(turn.files).toHaveLength(1);
    const rec = turn.files[0];
    const dir = path.join(snapshotDir(data, proj, "s1"), "t1");
    expect(await fs.readFile(path.join(dir, rec.original), "utf8")).toBe("one");
    expect(await fs.readFile(path.join(dir, rec.after!), "utf8")).toBe("three");
    expect(rec.originalHash).toMatch(/^[0-9a-f]{64}$/);
    expect(rec.afterHash).not.toBe(rec.originalHash);
    expect((await fs.readdir(dir)).filter((n) => n.endsWith(".bin"))).toHaveLength(2);
  });

  it("a new file is recorded as absent", async () => {
    const f = path.join(proj, "new.txt");
    const s = make();
    s.beginTurn("t1");
    await writeTextFile(f, "hi", { bom: false, recorder: s });
    const rec = s.index("t1")!.files[0];
    expect(rec.original).toBe("absent");
    expect(rec.originalHash).toBeUndefined();
    expect(rec.after).toBeDefined();
  });

  it("commands run in the turn are listed", async () => {
    const s = make("s1", { mask: (t: string) => t.replace("sekret", "***") });
    s.beginTurn("t1");
    s.command("npm test");
    s.command("echo sekret");
    s.beginTurn("t2");
    await s.flush();
    expect(s.index("t1")!.commands).toEqual(["npm test", "echo ***"]);
    expect(s.index("t2")).toBeUndefined();
  });

  it("the index survives a restart", async () => {
    const f = path.join(proj, "a.txt");
    await fs.writeFile(f, "one");
    const s = make();
    s.beginTurn("t1");
    await writeTextFile(f, "two", { bom: false, recorder: s });
    s.command("dir");
    await s.after(f);
    const again = make();
    expect(again.turns()).toEqual(s.turns());
    expect(again.turns()[0].commands).toEqual(["dir"]);
  });

  it("over the cap, the oldest other sessions are pruned, never this one", async () => {
    const blob = Buffer.alloc(700);
    for (const [id, age] of [["old", 3000], ["mid", 2000], ["mine", 5000]] as const) {
      const d = path.join(snapshotDir(data, proj, id), "t");
      await fs.mkdir(d, { recursive: true });
      await fs.writeFile(path.join(d, "0.bin"), blob);
      const when = new Date(Date.now() - age * 1000);
      await fs.utimes(path.dirname(d), when, when);
    }
    const s = make("mine", { capBytes: 1024 });
    const freed = await s.prune("mine");
    expect(freed).toBe(1400);
    const left = await fs.readdir(path.dirname(snapshotDir(data, proj, "mine")));
    expect(left).toEqual(["mine"]);
    expect(await s.prune("mine")).toBe(0);
  });

  it("recorder errors never fail the write", async () => {
    const f = path.join(proj, "a.txt");
    const errors: unknown[] = [];
    // The snapshot folder's place is taken by a file, so every recording fails.
    await fs.mkdir(path.dirname(snapshotDir(data, proj, "s1")), { recursive: true });
    await fs.writeFile(snapshotDir(data, proj, "s1"), "in the way");
    await fs.writeFile(f, "one");
    const s = make("s1", { onError: (e: unknown) => errors.push(e) });
    s.beginTurn("t1");
    await writeTextFile(f, "two", { bom: false, recorder: s });
    await writeTextFile(f, "three", { bom: false, recorder: s });
    expect(await fs.readFile(f, "utf8")).toBe("three");
    expect(errors).toHaveLength(1);

    const throwing: SnapshotRecorder = {
      before: () => Promise.reject(new Error("boom")),
      after: () => {
        throw new Error("boom");
      },
      command: () => {},
    };
    await writeTextFile(f, "four", { bom: false, recorder: throwing });
    expect(await fs.readFile(f, "utf8")).toBe("four");
  });

  it("a failed write records what is on disk, not a deletion", async () => {
    const f = path.join(proj, "dir");
    await fs.mkdir(f);
    const s = make();
    s.beginTurn("t1");
    // A folder can't be read as a file or written to: stand-in for any write that throws.
    await expect(writeTextFile(f, "x", { bom: false, recorder: s })).rejects.toThrow();
    const ro = path.join(proj, "ro.txt");
    await fs.writeFile(ro, "keep");
    await fs.chmod(ro, 0o444);
    await expect(writeTextFile(ro, "x", { bom: false, recorder: s })).rejects.toThrow();
    await fs.chmod(ro, 0o666);
    const rec = s.index("t1")!.files.find((r) => r.path === ro)!;
    expect(rec.afterHash).toBe(rec.originalHash);
    expect(rec.after).toBeDefined();
  });

  it("a turn id begun again continues blob numbering", async () => {
    const a = path.join(proj, "a.txt");
    const b = path.join(proj, "b.txt");
    await fs.writeFile(a, "A0");
    await fs.writeFile(b, "B0");
    const s = make();
    s.beginTurn("t1");
    await writeTextFile(a, "A1", { bom: false, recorder: s });
    const s2 = make();
    s2.beginTurn("t1");
    await writeTextFile(b, "B1", { bom: false, recorder: s2 });
    const dir = path.join(snapshotDir(data, proj, "s1"), "t1");
    const rec = s2.index("t1")!.files;
    expect(await fs.readFile(path.join(dir, rec[0].original), "utf8")).toBe("A0");
    expect(await fs.readFile(path.join(dir, rec[1].original), "utf8")).toBe("B0");
  });

  it("rejects an unsafe turn id", async () => {
    const errors: unknown[] = [];
    const s = make("s1", { onError: (e: unknown) => errors.push(e) });
    s.beginTurn("..\\evil");
    await s.before(path.join(proj, "a.txt"));
    expect(s.turns()).toEqual([]);
    expect(errors).toHaveLength(1);
  });
});
