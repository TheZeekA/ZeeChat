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
});
