import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { editorCommand, findProgram, launchSpec, openPlan } from "./open";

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

  it("never passes a path with cmd metacharacters through cmd /c: Notepad, directly, instead", () => {
    const e = { ...env(), EDITOR: "code", SystemRoot: "C:\\Windows" };
    for (const bad of ["C:\\src\\x&evil&y\\.zeechat\\settings.json", "C:\\a|b\\s.json", "C:\\%PATH%\\s.json", "C:\\a^b\\s.json", "C:\\(x)\\s.json", "C:\\a!b\\s.json"]) {
      expect(launchSpec("code", [bad], e)).toBeUndefined();
      expect(openPlan(bad, e, false)).toEqual([{ cmd: "C:\\Windows\\System32\\notepad.exe", args: [bad], cwd: "C:\\Windows\\System32" }]);
    }
    // A clean path still uses the shim.
    expect(openPlan("C:\\src\\ok\\s.json", e, false)[0].args.slice(0, 2)).toEqual(["/d", "/c"]);
  });

  it("nothing is started with the project folder (or the process folder) as its working folder", () => {
    const e = { ...env(), EDITOR: "code", SystemRoot: "C:\\Windows" };
    const plans = [...openPlan("C:\\src\\ok\\s.json", e, false), ...openPlan("C:\\src\\ok\\.zeechat\\commands", e, true), ...openPlan("C:\\x\\s.json", { SystemRoot: "C:\\Windows" }, false)];
    for (const p of plans) {
      expect(p.cwd).toBe("C:\\Windows\\System32");
      expect(path.isAbsolute(p.cmd)).toBe(true);
    }
  });

  it("relative PATH entries are never searched", () => {
    const stat = vi.spyOn(fsSync, "statSync");
    expect(findProgram("code", { PATH: `.;sub\\dir;${dir}`, PATHEXT: ".CMD" })?.toLowerCase()).toBe(path.join(dir, "code.cmd").toLowerCase());
    for (const [p] of stat.mock.calls) expect(path.isAbsolute(String(p))).toBe(true);
    stat.mockRestore();
  });
});
