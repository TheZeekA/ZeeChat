import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parse } from "jsonc-parser";
import { readUserSetting, setUserSetting } from "./writeSettings";

let dir: string;
let file: string;
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "zc-write-"));
  file = path.join(dir, "cli", "zeechat-terminal-settings.json");
});
afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

const write = async (text: string) => {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, text);
};

describe("setUserSetting", () => {
  it("sets a nested value, creating parents, keeping comments and CRLF", async () => {
    const before = ["{", "  // keep me", '  "model": "a/b", /* and me */', '  "mcp": {', "    // servers below", '    "servers": {}', "  }", "}", ""].join("\r\n");
    await write(before);
    await setUserSetting(file, ["mcp", "servers", "gh"], { command: ["npx", "-y", "gh-mcp@1.0.0"], env: { T: "{secret:T}" } });
    const after = await fs.readFile(file, "utf8");
    expect(after).toContain("// keep me");
    expect(after).toContain("/* and me */");
    expect(after).toContain("// servers below");
    expect(after.replace(/\r\n/g, "")).not.toContain("\n");
    expect(parse(after)).toEqual({ model: "a/b", mcp: { servers: { gh: { command: ["npx", "-y", "gh-mcp@1.0.0"], env: { T: "{secret:T}" } } } } });
    expect(await fs.readdir(path.dirname(file))).toEqual(["zeechat-terminal-settings.json"]);
  });

  it("undefined removes the key and leaves the rest byte-identical", async () => {
    const before = '{\n  // hi\n  "model": "a/b",\n  "mcp": { "servers": { "x": { "command": ["x.exe"], "enabled": false } } }\n}\n';
    await write(before);
    await setUserSetting(file, ["mcp", "servers", "x", "enabled"], undefined);
    const after = await fs.readFile(file, "utf8");
    expect(after.startsWith('{\n  // hi\n  "model": "a/b",')).toBe(true);
    expect(parse(after)).toEqual({ model: "a/b", mcp: { servers: { x: { command: ["x.exe"] } } } });
  });

  it("removing from a missing file creates nothing", async () => {
    await setUserSetting(file, ["mcp", "servers", "x"], undefined);
    await expect(fs.stat(file)).rejects.toThrow();
  });

  it("a missing file is created with $schema and the value", async () => {
    await setUserSetting(file, ["mcp", "disabled"], ["Files"], { schema: "file:///C:/s.json" });
    expect(parse(await fs.readFile(file, "utf8"))).toEqual({ $schema: "file:///C:/s.json", mcp: { disabled: ["Files"] } });
  });

  it("refuses a broken file, leaving it alone", async () => {
    const broken = '{ "model": "a/b" "mcp": {} }';
    await write(broken);
    const err = await setUserSetting(file, ["mcp", "disabled"], ["x"]).catch((e: Error) => e);
    expect(String(err)).toContain(":1:18");
    expect(await fs.readFile(file, "utf8")).toBe(broken);
  });

  it("is atomic: a hard link becomes its own file and the other name keeps the old text", async () => {
    const real = path.join(dir, "other.json");
    await fs.writeFile(real, '{ "model": "a/b" }');
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.link(real, file);
    await setUserSetting(file, ["model"], "c/d");
    expect(parse(await fs.readFile(file, "utf8")).model).toBe("c/d");
    expect(parse(await fs.readFile(real, "utf8")).model).toBe("a/b");
    expect((await fs.stat(file)).nlink).toBe(1);
  });

  it("a failed replace leaves the old file whole and no temp file behind", async () => {
    const before = '{ "model": "a/b" }';
    await write(before);
    const err = await setUserSetting(file, ["model"], "c/d", {
      rename: async () => {
        throw new Error("disk gone");
      },
    }).catch((e: Error) => e);
    expect(String(err)).toContain("disk gone");
    expect(await fs.readFile(file, "utf8")).toBe(before);
    expect(await fs.readdir(path.dirname(file))).toEqual(["zeechat-terminal-settings.json"]);
  });

  it("writes to the same file one after another, so concurrent changes all land", async () => {
    await write("{}");
    await Promise.all([
      setUserSetting(file, ["mcp", "servers", "a"], { command: ["a.exe"] }),
      setUserSetting(file, ["mcp", "servers", "b"], { command: ["b.exe"] }),
      setUserSetting(file, ["mcp", "disabled"], ["X"]),
    ]);
    expect(parse(await fs.readFile(file, "utf8"))).toEqual({ mcp: { servers: { a: { command: ["a.exe"] }, b: { command: ["b.exe"] } }, disabled: ["X"] } });
  });
});

describe("readUserSetting", () => {
  it("reads a value from the file, undefined when missing or absent", async () => {
    expect(await readUserSetting(file, ["mcp", "disabled"])).toBeUndefined();
    await write('{ // c\n "mcp": { "disabled": ["A"] } }');
    expect(await readUserSetting(file, ["mcp", "disabled"])).toEqual(["A"]);
    expect(await readUserSetting(file, ["mcp", "servers", "x"])).toBeUndefined();
  });
});
