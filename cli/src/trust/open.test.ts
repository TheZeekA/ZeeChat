import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { editorCommand, findProgram, launchSpec, openInEditor, openPlan, safeDir, start } from "./open";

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

  it("a .cmd shim on PATH (code → code.cmd) runs through cmd /d /s /c with the whole line quoted", () => {
    expect(findProgram("code", env())?.toLowerCase()).toBe(path.join(dir, "code.cmd").toLowerCase());
    const spec = launchSpec("code", ["--wait", "f.json"], env());
    expect(spec?.cmd).toBe("C:\\Windows\\System32\\cmd.exe");
    expect(spec?.verbatim).toBe(true);
    expect(spec?.args.slice(0, 3)).toEqual(["/d", "/s", "/c"]);
    expect(spec?.args.slice(3).map((a) => a.toLowerCase())).toEqual([`""${path.join(dir, "code.cmd")}" "--wait" "f.json""`.toLowerCase()]);
  });

  it("safe folders default to C:\\Windows", () => {
    expect(safeDir({})).toBe("C:\\Windows\\System32");
    expect(openPlan("C:\\a\\d", {}, true)[0].cmd).toBe("C:\\Windows\\explorer.exe");
  });

  it("a shim and a file both under folders with spaces really start (VS Code's layout)", async () => {
    const shimDir = path.join(dir, "Microsoft VS Code", "bin");
    await fs.mkdir(shimDir, { recursive: true });
    const out = path.join(dir, "out.txt");
    await fs.writeFile(path.join(shimDir, "ed.cmd"), `@echo off\r\n>"${out}" echo [%~1]\r\n`);
    const file = path.join(dir, "my project", "zeechat-terminal-settings.json");
    const spec = launchSpec(path.join(shimDir, "ed.cmd"), [file], { ...env(), ComSpec: process.env.ComSpec || "C:\\Windows\\System32\\cmd.exe" })!;
    expect(await start(spec)).toBe(true);
    expect((await fs.readFile(out, "utf8")).trim()).toBe(`[${file}]`);
  });

  it("a shim that fails is not reported as opened", async () => {
    await fs.writeFile(path.join(dir, "bad.cmd"), "@exit /b 3\r\n");
    const spec = launchSpec(path.join(dir, "bad.cmd"), ["f.json"], { ...env(), ComSpec: process.env.ComSpec || "C:\\Windows\\System32\\cmd.exe" })!;
    expect(await start(spec)).toBe(false);
    expect(await start({ cmd: path.join(dir, "missing.exe"), args: [], cwd: dir })).toBe(false);
  });

  it("falls back to Notepad when the editor fails", async () => {
    const tried: string[] = [];
    const e = { ...env(), EDITOR: "code", SystemRoot: "C:\\Windows" };
    const ok = await openInEditor("C:\\src\\ok\\s.json", e, async (spec) => {
      tried.push(spec.cmd);
      return spec.cmd.endsWith("notepad.exe");
    });
    expect(ok).toBe(true);
    expect(tried).toEqual(["C:\\Windows\\System32\\cmd.exe", "C:\\Windows\\System32\\notepad.exe"]);
    expect(await openInEditor("C:\\src\\ok\\s.json", e, async () => false)).toBe(false);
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
    expect(openPlan("C:\\src\\ok\\s.json", e, false)[0].args.slice(0, 3)).toEqual(["/d", "/s", "/c"]);
  });

  it("nothing is started with the project folder (or the process folder) as its working folder", () => {
    const e = { ...env(), EDITOR: "code", SystemRoot: "C:\\Windows" };
    const plans = [...openPlan("C:\\src\\ok\\s.json", e, false), ...openPlan("C:\\src\\ok\\.zeechat\\commands", e, true), ...openPlan("C:\\x\\s.json", { SystemRoot: "C:\\Windows" }, false)];
    for (const p of plans) {
      expect(p.cwd).toBe("C:\\Windows\\System32");
      expect(path.isAbsolute(p.cmd)).toBe(true);
    }
  });

  it("a relative editor path or ComSpec is never used (it would be read against the current folder)", () => {
    expect(findProgram(".\\code.cmd", env())).toBeUndefined();
    expect(findProgram("bin\\code", env())).toBeUndefined();
    const spec = launchSpec("code", ["C:\\x\\s.json"], { ...env(), ComSpec: "cmd.exe", SystemRoot: "C:\\Windows" });
    expect(spec?.cmd).toBe("C:\\Windows\\System32\\cmd.exe");
  });

  it("relative PATH entries are never searched", () => {
    const stat = vi.spyOn(fsSync, "statSync");
    expect(findProgram("code", { PATH: `.;sub\\dir;${dir}`, PATHEXT: ".CMD" })?.toLowerCase()).toBe(path.join(dir, "code.cmd").toLowerCase());
    for (const [p] of stat.mock.calls) expect(path.isAbsolute(String(p))).toBe(true);
    stat.mockRestore();
  });
});
