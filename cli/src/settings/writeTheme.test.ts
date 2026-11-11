import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parse } from "jsonc-parser";
import { starterSettings } from "./init";
import { writeThemeSetting } from "./writeTheme";

let dir: string;
let file: string;
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "zc-theme-"));
  file = path.join(dir, "cli", "zeechat-terminal-settings.json");
});
afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

describe("writeThemeSetting", () => {
  it("writeTheme keeps comments and other keys byte-identical", async () => {
    const before = [
      "{",
      '  "$schema": "file:///C:/x/zeechat-terminal-settings.schema.json",',
      "  // my model, keep this comment",
      '  "model":   "Claude/opus",   /* odd spacing kept */',
      '  "theme": "scarlet",',
      '  "tui": { "mouse": false, },',
      "}",
      "",
    ].join("\r\n");
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, before);
    await writeThemeSetting(file, "ocean");
    const after = await fs.readFile(file, "utf8");
    expect(after).toBe(before.replace('"theme": "scarlet"', '"theme": "ocean"'));
    // No temp file left behind.
    expect(await fs.readdir(path.dirname(file))).toEqual(["zeechat-terminal-settings.json"]);
  });

  it("adds the key when missing, keeping LF endings and everything else", async () => {
    const before = '{\n  // hello\n  "model": "a/b"\n}\n';
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, before);
    await writeThemeSetting(file, "paper");
    const after = await fs.readFile(file, "utf8");
    expect(after).not.toContain("\r");
    expect(after.startsWith('{\n  // hello\n  "model": "a/b"')).toBe(true);
    expect(parse(after)).toEqual({ model: "a/b", theme: "paper" });
  });

  it("keeps CRLF when adding a key to a CRLF file", async () => {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, '{\r\n  "model": "a/b"\r\n}\r\n');
    await writeThemeSetting(file, "forest");
    const after = await fs.readFile(file, "utf8");
    expect(after.replace(/\r\n/g, "")).not.toContain("\n");
    expect(parse(after)).toEqual({ model: "a/b", theme: "forest" });
  });

  it("works on the starter file from zeechat config init", async () => {
    const starter = starterSettings("C:\\z\\zeechat-terminal-settings.schema.json", "global");
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, starter);
    await writeThemeSetting(file, "paper");
    const after = await fs.readFile(file, "utf8");
    expect(parse(after)).toEqual({ $schema: "file:///C:/z/zeechat-terminal-settings.schema.json", theme: "paper" });
    // Everything before the end is untouched.
    const cut = starter.lastIndexOf('"file:///');
    expect(after.slice(0, cut)).toBe(starter.slice(0, cut));
    await writeThemeSetting(file, "ocean");
    expect(parse(await fs.readFile(file, "utf8")).theme).toBe("ocean");
  });

  it("writeTheme creates the file with $schema", async () => {
    await writeThemeSetting(file, "ember", "file:///C:/Program%20Files/ZeeChat/cli/zeechat-terminal-settings.schema.json");
    const text = await fs.readFile(file, "utf8");
    expect(parse(text)).toEqual({ $schema: "file:///C:/Program%20Files/ZeeChat/cli/zeechat-terminal-settings.schema.json", theme: "ember" });
  });

  it("an empty file gets the same start as a missing one", async () => {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, "  \r\n");
    await writeThemeSetting(file, "ember", "file:///C:/s.json");
    expect(parse(await fs.readFile(file, "utf8"))).toEqual({ $schema: "file:///C:/s.json", theme: "ember" });
  });

  it("always saves atomically: a hard link becomes its own file; a symbolic link stays", async () => {
    await fs.mkdir(path.dirname(file), { recursive: true });
    const real = path.join(dir, "dotfiles", "settings.json");
    await fs.mkdir(path.dirname(real), { recursive: true });
    await fs.writeFile(real, '{ "theme": "scarlet" }');
    // Hard link (no privilege needed on NTFS): never rewritten in place, so the save is a new file.
    await fs.link(real, file);
    await writeThemeSetting(file, "ocean");
    expect(parse(await fs.readFile(file, "utf8")).theme).toBe("ocean");
    expect((await fs.stat(file)).nlink).toBe(1);
    expect(parse(await fs.readFile(real, "utf8")).theme).toBe("scarlet");
    expect(await fs.readdir(path.dirname(file))).toEqual(["zeechat-terminal-settings.json"]);
    // Symbolic link, where the system allows creating one: its target is replaced, the link stays.
    await fs.rm(file);
    try {
      await fs.symlink(real, file, "file");
    } catch {
      return;
    }
    await writeThemeSetting(file, "paper");
    expect((await fs.lstat(file)).isSymbolicLink()).toBe(true);
    expect(parse(await fs.readFile(real, "utf8")).theme).toBe("paper");
  });

  it("refuses a file with a syntax error, leaving it alone", async () => {
    await fs.mkdir(path.dirname(file), { recursive: true });
    const broken = '{ "model": "a/b" "theme": "x" }';
    await fs.writeFile(file, broken);
    const err = await writeThemeSetting(file, "ocean").catch((e: Error) => e);
    expect(String(err)).toContain(`${await fs.realpath(file)}:1:18`);
    expect(await fs.readFile(file, "utf8")).toBe(broken);
  });
});
