import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { editorCommand, findProgram, launchSpec } from "./open";

describe("editorCommand", () => {
  const file = "C:\\repo\\.zeechat\\settings.json";

  it("uses $VISUAL, then $EDITOR, then notepad", () => {
    expect(editorCommand(file, { VISUAL: "code", EDITOR: "vim" })).toEqual({ cmd: "code", args: [file] });
    expect(editorCommand(file, { EDITOR: "vim" })).toEqual({ cmd: "vim", args: [file] });
    expect(editorCommand(file, {})).toEqual({ cmd: "notepad.exe", args: [file] });
    expect(editorCommand(file, { VISUAL: "  ", EDITOR: "" })).toEqual({ cmd: "notepad.exe", args: [file] });
  });

  it("keeps the editor's own arguments and a quoted path", () => {
    expect(editorCommand(file, { EDITOR: "code --new-window" })).toEqual({ cmd: "code", args: ["--new-window", file] });
    expect(editorCommand(file, { EDITOR: '"C:\\Program Files\\Notepad++\\notepad++.exe" -multiInst' })).toEqual({
      cmd: "C:\\Program Files\\Notepad++\\notepad++.exe",
      args: ["-multiInst", file],
    });
  });
});

describe("launchSpec", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "zc-open-"));
    await fs.writeFile(path.join(dir, "code.cmd"), "@echo off\r\n");
    await fs.writeFile(path.join(dir, "ed.exe"), "");
  });
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });
  const env = () => ({ PATH: dir, PATHEXT: ".COM;.EXE;.BAT;.CMD", ComSpec: "C:\\Windows\\System32\\cmd.exe" });

  it("a .cmd shim on PATH (code → code.cmd) runs through cmd /c", () => {
    expect(findProgram("code", env())?.toLowerCase()).toBe(path.join(dir, "code.cmd").toLowerCase());
    const spec = launchSpec("code", ["--wait", "f.json"], env());
    expect(spec?.cmd).toBe("C:\\Windows\\System32\\cmd.exe");
    expect(spec?.args.slice(0, 2)).toEqual(["/d", "/c"]);
    expect(spec?.args.slice(2).map((a) => a.toLowerCase())).toEqual([path.join(dir, "code.cmd").toLowerCase(), "--wait", "f.json"]);
  });

  it("an .exe runs directly; a missing editor gives undefined (caller falls back to Notepad)", () => {
    expect(launchSpec("ed", ["f"], env())?.args).toEqual(["f"]);
    expect(launchSpec("nope", ["f"], env())).toBeUndefined();
    expect(launchSpec(path.join(dir, "ed.exe"), ["f"], env())?.cmd).toBe(path.join(dir, "ed.exe"));
  });
});
