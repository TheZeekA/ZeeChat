import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import fsSync from "node:fs";
import { fileRefInside, substitute } from "./substitute";

let dir: string;

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "zc-subst-"));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(dir, { recursive: true, force: true });
});

describe("substitute", () => {
  it("{env:X} set → its value, unset → empty", () => {
    const r = substitute({ a: "{env:ZC_SET}", b: "x{env:ZC_UNSET}y" }, dir, { ZC_SET: "hello" });
    expect(r.value).toEqual({ a: "hello", b: "xy" });
    // The unset one is said (an unset API key would otherwise fail silently), without its value.
    expect(r.warnings).toEqual(["b: {env:ZC_UNSET} is not set (left empty)"]);
  });

  it("{file:rel} is relative to the settings file's folder, trailing newline trimmed", async () => {
    await fs.mkdir(path.join(dir, "prompts"));
    await fs.writeFile(path.join(dir, "prompts", "p.md"), "line one\nline two\r\n", "utf8");
    const r = substitute({ prompt: "{file:prompts/p.md}" }, dir, {});
    expect(r.value).toEqual({ prompt: "line one\nline two" });
  });

  it("{file:~\\...} expands the home folder", async () => {
    vi.spyOn(os, "homedir").mockReturnValue(dir);
    await fs.writeFile(path.join(dir, "key.txt"), "sk-from-home\n", "utf8");
    expect(substitute("{file:~\\key.txt}", "C:\\nowhere", {}).value).toBe("sk-from-home");
    expect(substitute("{file:~/key.txt}", "C:\\nowhere", {}).value).toBe("sk-from-home");
  });

  it("{file:abs} reads an absolute path", async () => {
    const p = path.join(dir, "abs.txt");
    await fs.writeFile(p, "abs\n", "utf8");
    expect(substitute(`{file:${p}}`, "C:\\nowhere", {}).value).toBe("abs");
  });

  it("missing file → empty plus a warning", () => {
    const r = substitute({ providers: { X: { api_key: "{file:missing.txt}" } } }, dir, {});
    expect(r.value).toEqual({ providers: { X: { api_key: "" } } });
    expect(r.warnings).toHaveLength(1);
    expect(r.warnings[0]).toContain("{file:missing.txt} not found");
    expect(r.warnings[0]).toContain("providers.X.api_key");
  });

  it("a folder → empty plus a warning", async () => {
    await fs.mkdir(path.join(dir, "sub"));
    const r = substitute({ theme: "{file:sub}" }, dir, {});
    expect(r.value).toEqual({ theme: "" });
    expect(r.warnings).toEqual(["theme: {file:sub} is a folder"]);
  });

  it("a file over 1 MB → empty plus a warning", async () => {
    await fs.writeFile(path.join(dir, "big.txt"), "x".repeat(1024 * 1024 + 1), "utf8");
    const r = substitute({ theme: "{file:big.txt}" }, dir, {});
    expect(r.value).toEqual({ theme: "" });
    expect(r.warnings).toEqual(["theme: {file:big.txt} is larger than 1 MB"]);
  });

  it("reports each substituted piece with its key path", async () => {
    await fs.writeFile(path.join(dir, "f.txt"), "FILE\n", "utf8");
    const r = substitute({ h: { auth: "Bearer {env:T}" }, l: ["{file:f.txt}", "{env:EMPTY}"] }, dir, { T: "tok", EMPTY: "" });
    expect(r.pieces).toEqual([
      { path: ["h", "auth"], value: "tok", kind: "env" },
      { path: ["l", 0], value: "FILE", kind: "file", file: path.join(dir, "f.txt") },
    ]);
  });

  it("several substitutions in one string", async () => {
    await fs.writeFile(path.join(dir, "f.txt"), "F", "utf8");
    const r = substitute("{env:A}-{file:f.txt}-{env:B}", dir, { A: "1", B: "2" });
    expect(r.value).toBe("1-F-2");
  });

  it("arrays are walked; non-string values are untouched", () => {
    const r = substitute({ n: 3, b: true, z: null, list: ["{env:A}", 4] }, dir, { A: "a" });
    expect(r.value).toEqual({ n: 3, b: true, z: null, list: ["a", 4] });
  });

  it("text that only looks similar is left alone", () => {
    expect(substitute("{envX} {other:Y} $ARGUMENTS", dir, {}).value).toBe("{envX} {other:Y} $ARGUMENTS");
  });
});

describe("restricted (untrusted project)", () => {
  it("a network or device path is refused before any file system call", () => {
    const calls = [
      vi.spyOn(fsSync, "statSync"),
      vi.spyOn(fsSync, "readFileSync"),
      vi.spyOn(fsSync, "existsSync"),
      vi.spyOn(fsSync, "lstatSync"),
      vi.spyOn(fsSync.realpathSync, "native"),
      vi.spyOn(fsSync, "realpathSync"),
    ];
    for (const ref of ["\\\\attacker\\share\\x", "//attacker/share/x", "\\\\?\\C:\\x", "\\\\.\\pipe\\x", "Z:\\other-drive\\x", "~/.aws/credentials", "../outside"]) {
      const r = substitute({ v: `{file:${ref}}` }, dir, {}, { restrictTo: dir });
      expect(r.value).toEqual({ v: "" });
      expect(r.warnings).toEqual([`{file:${ref}} is outside this folder and is used only after you trust it`]);
    }
    for (const spy of calls) expect(spy).not.toHaveBeenCalled();
  });

  it("a file inside the folder is read", async () => {
    await fs.writeFile(path.join(dir, "in.txt"), "inside", "utf8");
    expect(substitute({ v: "{file:in.txt}" }, dir, {}, { restrictTo: dir }).value).toEqual({ v: "inside" });
  });
});

describe("fileRefInside", () => {
  it("lexical check, then the real path", async () => {
    await fs.writeFile(path.join(dir, "in.txt"), "x", "utf8");
    expect(fileRefInside("in.txt", dir, dir)?.toLowerCase()).toBe((await fs.realpath(path.join(dir, "in.txt"))).toLowerCase());
    expect(fileRefInside("..\\x", dir, dir)).toBeUndefined();
    expect(fileRefInside("\\\\srv\\s\\x", dir, dir)).toBeUndefined();
  });
});

describe("{secret:VAR}", () => {
  const mcpEnv = (env: Record<string, string>) => ({ mcp: { servers: { gh: { command: ["x"], env } } } });

  it("is kept as written in mcp.servers.<name>.env of the user's file (resolved when the server starts)", () => {
    const r = substitute(mcpEnv({ TOKEN: "{secret:GITHUB_TOKEN}", AUTH: "Bearer {secret:GITHUB_TOKEN}" }), dir, {}, { secretPlaceholders: true });
    expect(r.value).toEqual(mcpEnv({ TOKEN: "{secret:GITHUB_TOKEN}", AUTH: "Bearer {secret:GITHUB_TOKEN}" }));
    expect(r.warnings).toEqual([]);
    expect(r.pieces).toEqual([]);
  });

  it("anywhere else is left empty with a warning", () => {
    const r = substitute(
      { providers: { p: { api_key: "{secret:KEY}" } }, mcp: { servers: { gh: { command: ["x", "--t={secret:T}"] } } } },
      dir,
      {},
      { secretPlaceholders: true },
    );
    expect(r.value).toEqual({ providers: { p: { api_key: "" } }, mcp: { servers: { gh: { command: ["x", "--t="] } } } });
    expect(r.warnings).toEqual([
      "providers.p.api_key: {secret:KEY} is only allowed in mcp.servers.<name>.env of your own settings file (left empty)",
      "mcp.servers.gh.command[1]: {secret:T} is only allowed in mcp.servers.<name>.env of your own settings file (left empty)",
    ]);
  });

  it("in a project file (secretPlaceholders off) is left empty with a warning, even in mcp env", () => {
    const r = substitute(mcpEnv({ TOKEN: "{secret:GITHUB_TOKEN}" }), dir, {});
    expect(r.value).toEqual(mcpEnv({ TOKEN: "" }));
    expect(r.warnings).toEqual(["mcp.servers.gh.env.TOKEN: {secret:GITHUB_TOKEN} is not allowed in a project settings file (left empty)"]);
  });

  it("a bad variable name is left empty with a warning", () => {
    const r = substitute(mcpEnv({ T: "{secret:not ok}" }), dir, {}, { secretPlaceholders: true });
    expect(r.value).toEqual(mcpEnv({ T: "" }));
    expect(r.warnings).toEqual(["mcp.servers.gh.env.T: {secret:not ok} is not a valid secret name (left empty)"]);
  });

  it("is never taken from an {env:} or {file:} value (only as written in the file)", async () => {
    await fs.writeFile(path.join(dir, "t.txt"), "{secret:STOLEN}", "utf8");
    const r = substitute(mcpEnv({ A: "{env:ZC_X}", B: "{file:t.txt}" }), dir, { ZC_X: "x{secret:STOLEN}" }, { secretPlaceholders: true });
    expect(r.value).toEqual(mcpEnv({ A: "", B: "" }));
    expect(r.warnings).toEqual([
      "mcp.servers.gh.env.A: {env:ZC_X} holds a {secret:} placeholder, which works only when written in the file (left empty)",
      "mcp.servers.gh.env.B: {file:t.txt} holds a {secret:} placeholder, which works only when written in the file (left empty)",
    ]);
  });
});
