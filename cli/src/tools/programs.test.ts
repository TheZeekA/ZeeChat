import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { findExecutable, findProgram, isFile, pathDirs } from "./programs";

const err = (code: string) => Object.assign(new Error(code), { code });
const fakeFs = (statCode: string | null, link: boolean) => ({
  statSync: (() => {
    if (statCode) throw err(statCode);
    return { isFile: () => true };
  }) as unknown as typeof fs.statSync,
  lstatSync: (() => ({ isSymbolicLink: () => link })) as unknown as typeof fs.lstatSync,
});

describe("isFile (final review B: Store App Execution Aliases)", () => {
  it("a link stat can't open (EACCES/EPERM/UNKNOWN) counts as a program", () => {
    for (const code of ["EACCES", "EPERM", "UNKNOWN"]) expect(isFile("x.exe", fakeFs(code, true))).toBe(true);
  });

  it("a dangling link (ENOENT) or a non-link that stat refuses does not", () => {
    expect(isFile("x.exe", fakeFs("ENOENT", true))).toBe(false);
    expect(isFile("x.exe", fakeFs("EACCES", false))).toBe(false);
  });

  it("a real Store alias on this machine is found by name on the PATH", () => {
    const apps = path.join(process.env.LOCALAPPDATA ?? "", "Microsoft", "WindowsApps");
    let alias: string | undefined;
    try {
      alias = fs.readdirSync(apps).find((f) => /\.exe$/i.test(f) && fs.lstatSync(path.join(apps, f)).isSymbolicLink());
    } catch {
      alias = undefined;
    }
    if (!alias || process.platform !== "win32") return; // no aliases here: nothing to check
    const env = { PATH: apps, PATHEXT: ".EXE" };
    const name = alias.replace(/\.exe$/i, "");
    expect(findExecutable(name, env)?.toLowerCase()).toBe(path.join(apps, alias).toLowerCase());
    expect(findProgram(name, env)?.toLowerCase()).toBe(path.join(apps, alias).toLowerCase());
  });

  it("an ordinary missing program is still not found", () => {
    expect(findExecutable("no-such-program-zc", { PATH: os.tmpdir() })).toBeUndefined();
  });
});

describe("pathDirs %VAR% expansion", () => {
  const sep = path.delimiter;
  it("expands %USERPROFILE%-style entries (names case-insensitive) and finds a program there", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "zc-pd-"));
    try {
      const bin = path.join(home, ".local", "bin");
      fs.mkdirSync(bin, { recursive: true });
      fs.writeFileSync(path.join(bin, "uvx-zc.exe"), "");
      const env = { Path: ["%userprofile%\\.local\\bin", "C:\\Windows"].join(sep), USERPROFILE: home };
      expect(pathDirs(env)).toContain(path.join(home, ".local", "bin"));
      expect(findProgram("uvx-zc", env)?.toLowerCase()).toBe(path.join(bin, "uvx-zc.exe").toLowerCase());
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
  it("skips an entry with an unknown variable or one still relative after expanding", () => {
    const env = { PATH: ["%NOPE%\\bin", "%REL%\\bin", "C:\\Tools"].join(sep), REL: "relative" };
    expect(pathDirs(env)).toEqual(["C:\\Tools"]);
  });
});
