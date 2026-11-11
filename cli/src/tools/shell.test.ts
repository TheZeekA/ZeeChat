import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ToolContext } from "../../../src/engine/tools/types";
import { Gate } from "../permissions/gate";
import { PermissionStore } from "../permissions/store";
import type { Decision, PermissionGate, PromptRequest } from "../permissions/types";
import { createShellTool, detectShell, killTree, ShellNotFoundError } from "./shell";

const PS = "powershell.exe";

let root: string;
const spawnedPids: number[] = [];

beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "zc-shell-")));
});
afterEach(async () => {
  // Never leave stray processes behind, even when a test fails.
  for (const pid of spawnedPids.splice(0)) {
    if (alive(pid)) {
      try {
        execFileSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
      } catch {
        /* already gone */
      }
    }
  }
  await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function gate(answer: Decision = { kind: "allow" }) {
  const asked: string[] = [];
  const g: PermissionGate = {
    async askEdit() {
      return answer;
    },
    async askShell(c) {
      asked.push(c);
      return answer;
    },
    async askOutside() {
      return answer;
    },
    async askMcp() {
      return answer;
    },
  };
  return { g, asked };
}

function tool(answer?: Decision) {
  const { g, asked } = gate(answer);
  return { t: createShellTool({ root, shell: { exe: PS }, permissions: g }), asked };
}

const ctx = (signal?: AbortSignal) => ({ signal }) as ToolContext;

async function waitFor<T>(fn: () => Promise<T | undefined>, ms: number): Promise<T> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await fn().catch(() => undefined);
    if (v !== undefined) return v;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error("waitFor timed out");
}

const readPid = (name: string) => async () => {
  const s = (await fs.readFile(path.join(root, name), "utf8")).replace(/^﻿/, "").trim();
  const n = Number(s);
  return s && Number.isInteger(n) && n > 0 ? n : undefined;
};

describe("shell tool", () => {
  it("returns exit code and output", async () => {
    const { t, asked } = tool();
    const out = await t.run({ command: "Write-Output 'héllo wörld'; (Get-Location).Path" }, ctx());
    expect(asked).toEqual(["Write-Output 'héllo wörld'; (Get-Location).Path"]);
    const lines = out.split(/\r?\n/);
    expect(lines[0]).toBe("Exit code: 0");
    expect(out).toContain("héllo wörld");
    expect(out.toLowerCase()).toContain(root.toLowerCase());
  }, 20000);

  it("nonzero exit code", async () => {
    const { t } = tool();
    expect((await t.run({ command: "Write-Output before; exit 3" }, ctx())).split(/\r?\n/)[0]).toBe("Exit code: 3");
    const native = await t.run({ command: 'cmd /c "echo oops 1>&2 & exit 5"' }, ctx());
    expect(native.split(/\r?\n/)[0]).toBe("Exit code: 5");
    expect(native).toContain("oops");
    const err = await t.run({ command: "Write-Error 'bad thing'" }, ctx());
    expect(err.split(/\r?\n/)[0]).toBe("Exit code: 1");
    expect(err).toContain("bad thing");
  }, 30000);

  it("silent success is non-empty", async () => {
    const { t } = tool();
    const out = await t.run({ command: "$x = 1" }, ctx());
    expect(out.trim()).toBe("Exit code: 0");
  }, 20000);

  it("passes quotes and special characters through untouched", async () => {
    const { t } = tool();
    const out = await t.run({ command: `Write-Output "a ""b"" 'c' \\d & e | f"` }, ctx());
    expect(out).toContain(`a "b" 'c' \\d & e | f`);
  }, 20000);

  it("elides long output keeping head and tail", async () => {
    const { t } = tool();
    const out = await t.run(
      { command: "Write-Output ('HEAD' + ('x' * 40000) + 'TAIL')" },
      ctx(),
    );
    expect(out.startsWith("Exit code: 0")).toBe(true);
    const body = out.slice(out.indexOf("\n") + 1);
    expect(body.startsWith("HEAD")).toBe(true);
    expect(body.trimEnd().endsWith("TAIL")).toBe(true);
    expect(body).toMatch(/\n\[… \d+ characters omitted …\]\n/);
    expect(body.length).toBeLessThan(30100);
  }, 20000);

  it("timeout kills", async () => {
    const { t } = tool();
    const started = Date.now();
    const out = await t.run({ command: "$PID | Out-File -Encoding ascii shellpid.txt; Start-Sleep 30", timeout_ms: 4000 }, ctx());
    const pid = await readPid("shellpid.txt")();
    if (pid) spawnedPids.push(pid);
    expect(out.split(/\r?\n/)[0]).toBe("Timed out after 4 s");
    expect(Date.now() - started).toBeLessThan(12000);
    expect(pid && alive(pid)).toBe(false);
  }, 20000);

  it("cmdlet errors are plain readable text without wrapper internals", async () => {
    const { t } = tool();
    for (const [command, text] of [
      ["Get-Item no-such-file.txt", "Cannot find path"],
      ["Write-Error 'bad thing'", "bad thing"],
      ["Write-Output (", "Missing closing"],
    ]) {
      const out = await t.run({ command }, ctx());
      expect(out.split(/\r?\n/)[0]).toBe("Exit code: 1");
      expect(out).toContain(text);
      for (const internal of ["CLIXML", "__zcOk", "FromBase64String", "_x000D_", "LASTEXITCODE"]) {
        expect(out).not.toContain(internal);
      }
    }
  }, 30000);

  it("an early return reports the status of the statement before it", async () => {
    const { t } = tool();
    const missing = await t.run({ command: "if (-not (Test-Path zz)) { Write-Output missing; return }" }, ctx());
    expect(missing.split(/\r?\n/)).toEqual(["Exit code: 0", "missing"]);
    const plain = await t.run({ command: "Write-Output a; return" }, ctx());
    expect(plain.split(/\r?\n/)).toEqual(["Exit code: 0", "a"]);
    const sameLine = await t.run({ command: "Get-Item no-such-file.txt; return" }, ctx());
    expect(sameLine.split(/\r?\n/)[0]).toBe("Exit code: 1");
    // The guard sits on the return's own line, so an error on another line never echoes it.
    const failed = await t.run({ command: "Get-Item no-such-file.txt\nreturn" }, ctx());
    expect(failed.split(/\r?\n/)[0]).toBe("Exit code: 1");
    expect(failed).not.toContain("__zcOk");
    // A return inside a nested function only leaves that function.
    const nested = await t.run({ command: "function f { return 'from f' }; f; Write-Output after" }, ctx());
    expect(nested.split(/\r?\n/)).toEqual(["Exit code: 0", "from f", "after"]);
  }, 30000);

  it("errors after a top-level return keep their line numbers", async () => {
    const { t } = tool();
    const out = await t.run({ command: "if ($false) { return }\nGet-Item no-such-file.txt" }, ctx());
    expect(out.split(/\r?\n/)[0]).toBe("Exit code: 1");
    expect(out).toContain("At line:2 char:1");
    expect(out).toContain("+ Get-Item no-such-file.txt");
    expect(out).not.toContain("__zcOk");
  }, 20000);

  it("formatted table output is not lost", async () => {
    const { t } = tool();
    const out = await t.run({ command: "Get-Location" }, ctx());
    expect(out.split(/\r?\n/)[0]).toBe("Exit code: 0");
    expect(out).toContain("Path");
    expect(out.toLowerCase()).toContain(root.toLowerCase());
  }, 20000);

  it("a trailing backtick cannot swallow the exit code check", async () => {
    const { t } = tool();
    const out = await t.run({ command: "Write-Output tick `" }, ctx());
    expect(out.split(/\r?\n/)).toEqual(["Exit code: 0", "tick"]);
  }, 20000);

  it("long commands run; too-long commands are an error, not a crash", async () => {
    const { t, asked } = tool();
    const ok = await t.run({ command: `Write-Output END # ${"x".repeat(15000)}` }, ctx());
    expect(ok.split(/\r?\n/)).toEqual(["Exit code: 0", "END"]);
    const long = await t.run({ command: `Write-Output END # ${"x".repeat(40000)}` }, ctx());
    expect(long).toMatch(/^Error: command too long/);
    expect(asked).toHaveLength(1);
  }, 20000);

  it("processes left holding the output are killed when the shell exits", async () => {
    const { t } = tool();
    const command =
      "$p = Start-Process powershell -ArgumentList '-NoProfile','-Command','Start-Sleep 60' -PassThru -NoNewWindow; " +
      "$p.Id | Out-File -Encoding ascii orphan.txt; Write-Output started";
    const started = Date.now();
    const out = await t.run({ command }, ctx());
    const orphan = await readPid("orphan.txt")();
    expect(orphan).toBeDefined();
    spawnedPids.push(orphan!);
    expect(out.split(/\r?\n/)).toEqual(["Exit code: 0", "started"]);
    expect(Date.now() - started).toBeLessThan(10000);
    await waitFor(async () => (!alive(orphan!) ? true : undefined), 2000);
  }, 20000);

  it("a failed tree kill still ends the turn", async () => {
    const { g } = gate();
    const t = createShellTool({ root, shell: { exe: PS }, permissions: g, killTree: async () => {} });
    const ac = new AbortController();
    const command =
      "$p = Start-Process powershell -ArgumentList '-NoProfile','-Command','Start-Sleep 60' -PassThru -NoNewWindow; " +
      "$p.Id | Out-File -Encoding ascii childpid.txt; Wait-Process -Id $p.Id";
    const running = t.run({ command }, ctx(ac.signal));
    spawnedPids.push(await waitFor(readPid("childpid.txt"), 15000));
    ac.abort();
    const t0 = Date.now();
    const out = await running;
    expect(out.split(/\r?\n/)[0]).toBe("Stopped by the user");
    expect(Date.now() - t0).toBeLessThan(4000);
  }, 30000);

  it("a missing project folder is named in the error", async () => {
    const { g, asked } = gate();
    const gone = path.join(root, "gone");
    const t = createShellTool({ root: gone, shell: { exe: PS }, permissions: g });
    const out = await t.run({ command: "Write-Output hi" }, ctx());
    expect(out).toMatch(/^Error: /);
    expect(out).toContain(gone);
    expect(out).not.toContain(PS);
    expect(asked).toHaveLength(0);
  });

  it("abort kills the process tree", async () => {
    const { t } = tool();
    const ac = new AbortController();
    const command =
      "$PID | Out-File -Encoding ascii shellpid.txt; " +
      "$p = Start-Process powershell -ArgumentList '-NoProfile','-Command','Start-Sleep 60' -PassThru -NoNewWindow; " +
      "$p.Id | Out-File -Encoding ascii childpid.txt; Wait-Process -Id $p.Id";
    const running = t.run({ command }, ctx(ac.signal));
    const shellPid = await waitFor(readPid("shellpid.txt"), 15000);
    spawnedPids.push(shellPid);
    const childPid = await waitFor(readPid("childpid.txt"), 15000);
    spawnedPids.push(childPid);
    expect(alive(shellPid)).toBe(true);
    expect(alive(childPid)).toBe(true);

    ac.abort();
    const t0 = Date.now();
    const out = await running;
    await waitFor(async () => (!alive(shellPid) && !alive(childPid) ? true : undefined), 2000 - (Date.now() - t0));
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(out.split(/\r?\n/)[0]).toBe("Stopped by the user");
  }, 40000);

  it("already aborted does not run", async () => {
    const { t } = tool();
    const ac = new AbortController();
    ac.abort();
    const out = await t.run({ command: "New-Item -ItemType File made.txt" }, ctx(ac.signal));
    expect(out.split(/\r?\n/)[0]).toBe("Stopped by the user");
    await expect(fs.access(path.join(root, "made.txt"))).rejects.toThrow();
  });

  it("denied command does not run", async () => {
    const { t, asked } = tool({ kind: "deny", reason: "not now" });
    const out = await t.run({ command: "New-Item -ItemType File made.txt" }, ctx());
    expect(asked).toHaveLength(1);
    expect(out).toBe("The user declined this action. Reason: not now");
    await new Promise((r) => setTimeout(r, 300));
    await expect(fs.access(path.join(root, "made.txt"))).rejects.toThrow();
  });

  it("missing command is an error", async () => {
    const { t, asked } = tool();
    expect(await t.run({}, ctx())).toMatch(/^Error: /);
    expect(asked).toHaveLength(0);
  });

  it("missing executable is an error", async () => {
    const { g } = gate();
    const t = createShellTool({ root, shell: { exe: path.join(root, "no-such-shell.exe") }, permissions: g });
    expect(await t.run({ command: "Write-Output hi" }, ctx())).toMatch(/^Error: /);
  });

  it("description says each command runs fresh and names the shell and timeouts", () => {
    const { g } = gate();
    const t = createShellTool({ root, shell: { exe: PS, name: "Windows PowerShell 5.1" }, permissions: g });
    const d = t.definition.description;
    expect(t.definition.name).toBe("shell");
    expect(d).toContain("Windows PowerShell 5.1");
    expect(d).toMatch(/fresh/i);
    expect(d).toMatch(/120000|2 minutes/);
    expect(d).toMatch(/600000|10 minutes/);
    expect(t.definition.parameters.required).toEqual(["command"]);
  });
});

describe("shell settings and other shells", () => {
  const CMD = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "cmd.exe");

  it("cmd shell runs and reports exit code", async () => {
    const shell = await detectShell("cmd");
    expect(shell.family).toBe("cmd");
    expect(shell.exe.toLowerCase()).toBe(CMD.toLowerCase());
    const { g, asked } = gate();
    const t = createShellTool({ root, shell, permissions: g });
    expect(t.definition.description).toMatch(/cmd\.exe/);
    expect(t.definition.description).toMatch(/cmd syntax/i);
    const out = await t.run({ command: 'echo héllo "q" & cd & exit /b 3' }, ctx());
    expect(asked).toEqual(['echo héllo "q" & cd & exit /b 3']);
    const lines = out.split(/\r?\n/);
    expect(lines[0]).toBe("Exit code: 3");
    expect(out).toContain('héllo "q"');
    expect(out.toLowerCase()).toContain(root.toLowerCase());
    expect((await t.run({ command: "echo ok" }, ctx())).split(/\r?\n/)[0]).toBe("Exit code: 0");
    // The command reaches cmd as typed: no extra parsing of !, &, ^ or quotes on the way.
    expect(await t.run({ command: 'echo x!y! "a & b" ^& 100% 日本' }, ctx())).toContain('x!y! "a & b" & 100% 日本');
    expect((await t.run({ command: "nosuchcommand-zc" }, ctx())).split(/\r?\n/)[0]).toBe("Exit code: 1");
    expect(await t.run({ command: "echo a\necho b" }, ctx())).toMatch(/^Error: .*one line/);
  }, 20000);

  it("other shell runs <exe> -c <command>", async () => {
    const { g } = gate();
    // PowerShell takes -c as -Command, so it stands in for any `-c` shell here.
    const t = createShellTool({ root, shell: { exe: PS, name: "myshell.exe", family: "other" }, permissions: g });
    expect(t.definition.description).toContain("myshell.exe");
    const out = await t.run({ command: "Write-Output 'other ok'; exit 4" }, ctx());
    expect(out.split(/\r?\n/)[0]).toBe("Exit code: 4");
    expect(out).toContain("other ok");
  }, 20000);

  it("cmd shell never auto-allows", async () => {
    const shell = await detectShell("cmd");
    const store = new PermissionStore(path.join(root, "data", "permissions.json"));
    await store.load();
    const asked: PromptRequest[] = [];
    const g = new Gate(
      root,
      store,
      async (req) => {
        asked.push(req);
        return { option: "deny" };
      },
      { layers: [{ source: "settings.json", trusted: true, rules: { shell: { "echo*": "allow", "*": "allow" } } }], shellFamily: shell.family },
    );
    const t = createShellTool({ root, shell, permissions: g });
    const out = await t.run({ command: "echo hi" }, ctx());
    expect(asked).toHaveLength(1);
    expect(asked[0].options.map((o) => o.value)).toEqual(["once", "deny"]);
    expect(out).not.toMatch(/^Exit code/);
  });

  it("shell.timeout default applied and clamped", async () => {
    const { g } = gate();
    const t = createShellTool({ root, shell: { exe: PS }, permissions: g, defaultTimeoutMs: 3000 });
    expect(t.definition.description).toContain("Default timeout 3000 ms");
    const started = Date.now();
    const out = await t.run({ command: "Start-Sleep 30" }, ctx());
    expect(out.split(/\r?\n/)[0]).toBe("Timed out after 3 s");
    expect(Date.now() - started).toBeLessThan(15000);
    const big = createShellTool({ root, shell: { exe: PS }, permissions: g, defaultTimeoutMs: 36_000_000 });
    expect(big.definition.description).toContain("Default timeout 600000 ms");
    const unset = createShellTool({ root, shell: { exe: PS }, permissions: g });
    expect(unset.definition.description).toContain("Default timeout 120000 ms");
  }, 30000);

  it("shell.env reaches the command", async () => {
    const { g } = gate();
    const env = { CI: "zc-ci-value", ZC_EXTRA: "two words" };
    const cmd = createShellTool({ root, shell: await detectShell("cmd"), permissions: g, env });
    expect(await cmd.run({ command: "echo %CI% %ZC_EXTRA%" }, ctx())).toContain("zc-ci-value two words");
    const ps = createShellTool({ root, shell: { exe: PS }, permissions: g, env });
    const out = await ps.run({ command: "Write-Output \"$env:CI|$env:ZC_EXTRA|$($env:Path.Length -gt 0)\"" }, ctx());
    expect(out).toContain("zc-ci-value|two words|True");
  }, 30000);

  it("tool_output max_bytes sets the elision size", async () => {
    const { g } = gate();
    const t = createShellTool({ root, shell: { exe: PS }, permissions: g, maxOutputChars: 2000 });
    const out = await t.run({ command: "Write-Output ('HEAD' + ('x' * 10000) + 'TAIL')" }, ctx());
    const body = out.slice(out.indexOf("\n") + 1);
    expect(body.startsWith("HEAD")).toBe(true);
    expect(body.trimEnd().endsWith("TAIL")).toBe(true);
    expect(body).toMatch(/\n\[… \d+ characters omitted …\]\n/);
    expect(body.length).toBeLessThan(2100);
  }, 20000);
});

describe("detectShell", () => {
  it("program names and paths map to a family", async () => {
    const env = { PATH: path.join(root, "nope"), SystemRoot: process.env.SystemRoot };
    expect((await detectShell("powershell", env)).family).toBe("powershell");
    expect((await detectShell("powershell", env)).name).toBe("Windows PowerShell 5.1");
    expect(await detectShell("CMD", env)).toMatchObject({ family: "cmd", name: "cmd.exe" });
    const bash = "C:\\Program Files\\Git\\bin\\bash.exe";
    expect(await detectShell(bash, env)).toEqual({ exe: bash, name: "bash.exe", family: "other" });
    const pwsh = "C:\\Program Files\\PowerShell\\7\\pwsh.exe";
    expect(await detectShell(pwsh, env)).toEqual({ exe: pwsh, name: "PowerShell 7", family: "powershell" });
    expect((await detectShell(undefined, env)).family).toBe("powershell");
  });

  it("prefers pwsh.exe on the PATH", async () => {
    const dir = await fs.mkdtemp(path.join(root, "bin-"));
    await fs.writeFile(path.join(dir, "pwsh.exe"), "");
    const s = await detectShell(undefined, { PATH: `${path.join(root, "nope")};${dir}` });
    expect(s).toEqual({ exe: path.join(dir, "pwsh.exe"), name: "PowerShell 7", family: "powershell" });
    expect(await detectShell("pwsh", { PATH: dir })).toEqual({ exe: path.join(dir, "pwsh.exe"), name: "PowerShell 7", family: "powershell" });
  });

  it("falls back to Windows PowerShell 5.1", async () => {
    const s = await detectShell(undefined, { PATH: path.join(root, "nope"), SystemRoot: process.env.SystemRoot });
    expect(s.name).toBe("Windows PowerShell 5.1");
    expect(path.basename(s.exe).toLowerCase()).toBe("powershell.exe");
  });
});

/** A harmless real program, copied into `dir` under `name` (a "planted" exe). */
async function plant(dir: string, name: string): Promise<string> {
  const p = path.join(dir, name);
  await fs.copyFile(path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "whoami.exe"), p);
  return p;
}

describe("programs start by absolute path, never from the project folder (R19)", () => {
  const sys = process.env.SystemRoot ?? "C:\\Windows";
  const inRoot = (p: string) => p.toLowerCase().startsWith(root.toLowerCase());

  it("killTree runs System32's taskkill, not a taskkill.exe in the current folder", async () => {
    await plant(root, "taskkill.exe");
    const calls: string[] = [];
    const fake = ((file: string) => {
      calls.push(file);
      throw new Error("not started");
    }) as unknown as typeof import("node:child_process").spawn;
    const cwd = process.cwd();
    process.chdir(root);
    try {
      await killTree([999_999], fake);
    } finally {
      process.chdir(cwd);
    }
    expect(calls).toEqual([path.join(sys, "System32", "taskkill.exe")]);
  });

  it("bare shell names resolve to absolute paths outside the project folder", async () => {
    await plant(root, "pwsh.exe");
    await plant(root, "cmd.exe");
    await plant(root, "zcsh.exe");
    const env = { PATH: `.;${root.slice(root.lastIndexOf("\\") + 1)};${path.join(sys, "System32")}`, SystemRoot: sys };
    const cwd = process.cwd();
    process.chdir(root);
    try {
      for (const program of ["cmd", "cmd.exe", "CMD.EXE", "powershell", "powershell.exe", "whoami.exe", "whoami", undefined]) {
        const s = await detectShell(program, env);
        expect(path.isAbsolute(s.exe), String(program)).toBe(true);
        expect(inRoot(s.exe), String(program)).toBe(false);
      }
      expect((await detectShell("cmd.exe", env)).exe).toBe(path.join(sys, "System32", "cmd.exe"));
      expect((await detectShell("cmd.exe", env)).family).toBe("cmd");
      expect((await detectShell("powershell.exe", env)).exe).toBe(path.join(sys, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"));
      // Only relative PATH entries hold these: nothing is found, and zeechat says so.
      await expect(detectShell("pwsh", env)).rejects.toBeInstanceOf(ShellNotFoundError);
      await expect(detectShell("zcsh.exe", env)).rejects.toThrow(/shell\.program "zcsh\.exe" was not found/);
      await expect(detectShell(".\\zcsh.exe", env)).rejects.toBeInstanceOf(ShellNotFoundError);
      await expect(detectShell("tools\\zcsh.exe", env)).rejects.toBeInstanceOf(ShellNotFoundError);
    } finally {
      process.chdir(cwd);
    }
  });

  it("a bare shell exe given to the tool is resolved, not run from the project folder", async () => {
    await plant(root, "powershell.exe");
    const t = createShellTool({ root, shell: { exe: "powershell.exe" }, permissions: gate().g, killTree: async () => {} });
    // A normal console searches the current folder first; this test harness may switch that off.
    const saved = process.env.NoDefaultCurrentDirectoryInExePath;
    delete process.env.NoDefaultCurrentDirectoryInExePath;
    let out: string;
    try {
      out = await t.run({ command: "Write-Output ok" }, ctx());
    } finally {
      if (saved !== undefined) process.env.NoDefaultCurrentDirectoryInExePath = saved;
    }
    // The planted copy is whoami: it would print the user name, not "ok".
    expect(out).toBe("Exit code: 0\nok");
  }, 20000);
});
