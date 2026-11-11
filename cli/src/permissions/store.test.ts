import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PermissionStore } from "./store";

let tmp: string;
let file: string;

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), "zc-perm-"));
  file = path.join(tmp, "data", "cli", "permissions.json");
});
afterEach(async () => {
  await fs.rm(tmp, { recursive: true, force: true });
});

describe("PermissionStore", () => {
  it("persists per folder", async () => {
    const a = new PermissionStore(file);
    await a.load();
    expect(a.rules("C:\\Proj")).toEqual([]);
    await a.addRules("C:\\Proj", ["npm test", "git status"]);
    await a.addRules("c:\\proj\\", ["npm test", "ls"]);
    await a.addRules("C:\\Other", ["cargo build"]);

    const raw = JSON.parse(await fs.readFile(file, "utf8"));
    expect(raw).toEqual({
      [path.resolve("C:\\Proj").toLowerCase()]: { shell: ["npm test", "git status", "ls"] },
      [path.resolve("C:\\Other").toLowerCase()]: { shell: ["cargo build"] },
    });

    const b = new PermissionStore(file);
    await b.load();
    expect(b.rules("c:\\PROJ")).toEqual(["npm test", "git status", "ls"]);
    expect(b.rules("C:\\Other")).toEqual(["cargo build"]);
    expect(b.rules("C:\\Nope")).toEqual([]);
    // No temp files left behind.
    expect(await fs.readdir(path.dirname(file))).toEqual(["permissions.json"]);
  });

  it("missing file is empty", async () => {
    const s = new PermissionStore(file);
    await s.load();
    expect(s.rules("C:\\Proj")).toEqual([]);
  });

  it("corrupt file is moved aside", async () => {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, "{ not json");
    const s = new PermissionStore(file);
    await s.load();
    expect(s.rules("C:\\Proj")).toEqual([]);
    expect(await fs.readFile(file + ".bad", "utf8")).toBe("{ not json");
    await expect(fs.stat(file)).rejects.toThrow();

    await s.addRules("C:\\Proj", ["npm test"]);
    const again = new PermissionStore(file);
    await again.load();
    expect(again.rules("C:\\Proj")).toEqual(["npm test"]);
  });

  it("wrong shape is treated as corrupt; bad entries are ignored", async () => {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, "[1, 2]");
    const s = new PermissionStore(file);
    await s.load();
    expect(await fs.readFile(file + ".bad", "utf8")).toBe("[1, 2]");

    const key = path.resolve("C:\\Proj").toLowerCase();
    await fs.writeFile(file, JSON.stringify({ [key]: { shell: ["npm test", 5] }, other: "x" }));
    const t = new PermissionStore(file);
    await t.load();
    expect(t.rules("C:\\Proj")).toEqual(["npm test"]);
    expect(t.rules("other")).toEqual([]);
  });

  it("mcp rules persist per folder next to shell rules; old files without mcp still load", async () => {
    const key = path.resolve("C:\\Proj").toLowerCase();
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, JSON.stringify({ [key]: { shell: ["npm test"] } }));
    const a = new PermissionStore(file);
    await a.load();
    expect(a.rules("C:\\Proj")).toEqual(["npm test"]);
    expect(a.mcpRules("C:\\Proj")).toEqual([]);
    await a.addMcpRule("c:\\proj", "mcp__gh__search");
    await a.addMcpRule("C:\\Proj", "mcp__gh__search");
    await a.addMcpRule("C:\\New", "mcp__x__y");
    expect(JSON.parse(await fs.readFile(file, "utf8"))).toEqual({
      [key]: { shell: ["npm test"], mcp: ["mcp__gh__search"] },
      [path.resolve("C:\\New").toLowerCase()]: { shell: [], mcp: ["mcp__x__y"] },
    });
    const b = new PermissionStore(file);
    await b.load();
    expect(b.mcpRules("C:\\PROJ")).toEqual(["mcp__gh__search"]);
    expect(b.mcpRules("C:\\New")).toEqual(["mcp__x__y"]);
  });

  it("removeRule removes a saved shell or mcp rule", async () => {
    const s = new PermissionStore(file);
    await s.load();
    await s.addRules("C:\\Proj", ["npm test", "git status"]);
    await s.addMcpRule("C:\\Proj", "mcp__gh__x");
    await s.removeRule("C:\\Proj", "shell", "npm test");
    await s.removeRule("C:\\Proj", "mcp", "mcp__gh__x");
    await s.removeRule("C:\\Proj", "mcp", "not-there");
    const again = new PermissionStore(file);
    await again.load();
    expect(again.rules("C:\\Proj")).toEqual(["git status"]);
    expect(again.mcpRules("C:\\Proj")).toEqual([]);
  });

  it("round-trips exact commands, edits and auto-approve; removing them writes them out", async () => {
    const key = path.resolve("C:\\Proj").toLowerCase();
    const a = new PermissionStore(file);
    await a.load();
    expect(a.exactRules("C:\\Proj", "powershell")).toEqual([]);
    expect(a.edits("C:\\Proj")).toBe(false);
    expect(a.auto("C:\\Proj")).toBe(false);
    await a.addExact("C:\\Proj", "powershell", 'python -c "print(1)"');
    await a.addExact("c:\\proj", "powershell", 'python -c "print(1)"');
    await a.addExact("C:\\Proj", "cmd", "dir /b");
    await a.setEdits("C:\\Proj", true);
    await a.setAuto("C:\\Proj", true);
    expect(JSON.parse(await fs.readFile(file, "utf8"))).toEqual({
      [key]: { shell: [], exact: { powershell: ['python -c "print(1)"'], cmd: ["dir /b"] }, edits: true, auto: true },
    });

    const b = new PermissionStore(file);
    await b.load();
    expect(b.exactRules("C:\\PROJ", "powershell")).toEqual(['python -c "print(1)"']);
    expect(b.exactRules("C:\\PROJ", "cmd")).toEqual(["dir /b"]);
    expect(b.exactRules("C:\\PROJ", "other")).toEqual([]);
    expect(b.edits("C:\\Proj")).toBe(true);
    expect(b.auto("C:\\Proj")).toBe(true);
    await b.removeExact("C:\\Proj", "powershell", 'python -c "print(1)"');
    await b.removeExact("C:\\Proj", "cmd", "dir /b");
    await b.setEdits("C:\\Proj", false);
    await b.setAuto("C:\\Proj", false);
    expect(JSON.parse(await fs.readFile(file, "utf8"))).toEqual({ [key]: { shell: [] } });
  });

  it("loads an older file unchanged, and keeps a folder that has only edits or auto", async () => {
    const old = path.resolve("C:\\Old").toLowerCase();
    const only = path.resolve("C:\\Only").toLowerCase();
    await fs.mkdir(path.dirname(file), { recursive: true });
    // Non-true values are not an approval: only `true` turns edits or auto-approve on.
    const bogus = path.resolve("C:\\Bogus").toLowerCase();
    // A flat `exact` list (an early build of this feature) didn't say which shell it was for: dropped.
    const flat = path.resolve("C:\\Flat").toLowerCase();
    await fs.writeFile(
      file,
      JSON.stringify({ [old]: { shell: ["npm test"] }, [only]: { auto: true }, [bogus]: { edits: "yes", auto: 1, exact: { powershell: [3], cmd: "x" } }, [flat]: { shell: [], exact: ["dir"] } }),
    );
    const s = new PermissionStore(file);
    await s.load();
    expect(s.rules("C:\\Old")).toEqual(["npm test"]);
    expect(s.exactRules("C:\\Old", "powershell")).toEqual([]);
    expect(s.exactRules("C:\\Flat", "powershell")).toEqual([]);
    expect(s.exactRules("C:\\Flat", "cmd")).toEqual([]);
    expect(s.edits("C:\\Old")).toBe(false);
    expect(s.auto("C:\\Old")).toBe(false);
    expect(s.auto("C:\\Only")).toBe(true);
    expect(s.edits("C:\\Bogus")).toBe(false);
    expect(s.auto("C:\\Bogus")).toBe(false);
    expect(s.exactRules("C:\\Bogus", "powershell")).toEqual([]);
    expect(s.exactRules("C:\\Bogus", "cmd")).toEqual([]);
  });
});
