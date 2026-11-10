// The agent's `shell` tool: runs one PowerShell command in the project folder, asking first.
// Each command is a fresh process (no state carries over). Timeout or Esc kills the whole
// process tree with `taskkill /T /F`. The result is never empty: its first line is the exit
// code (or why the command stopped), then the combined stdout+stderr, middle elided if long.

import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { Tool } from "../../../src/engine/tools/types";
import { denialText, type PermissionGate } from "../permissions/types";
import { errMessage, intArg, strArg } from "./common";

export type ShellName = "PowerShell 7" | "Windows PowerShell 5.1";

export interface ShellInfo {
  exe: string;
  name?: ShellName;
}

export interface ShellToolDeps {
  /** The project folder; every command starts here. */
  root: string;
  shell: ShellInfo;
  permissions: PermissionGate;
  /** Tree kill; tests replace it to simulate a failing taskkill. */
  killTree?: (pids: number[]) => Promise<void>;
}

export const DEFAULT_TIMEOUT_MS = 120_000;
export const MAX_TIMEOUT_MS = 600_000;
/** Floor for a requested timeout, so a model can't ask for a timeout nothing could beat. */
const MIN_TIMEOUT_MS = 1_000;
const MAX_OUTPUT = 30_000;
const KEEP = 15_000;
/** How long to wait for output pipes to close after the shell exits (orphans may hold them). */
const CLOSE_GRACE_MS = 1_000;
/** After a kill, the longest wait for the pipes to close before giving up on them. */
const FORCE_FINISH_MS = 2_000;

/** `pwsh.exe` when it is on the PATH (PowerShell 7), otherwise Windows PowerShell 5.1. */
export async function detectShell(
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ exe: string; name: ShellName }> {
  const pathVar = env.PATH ?? env.Path ?? "";
  for (const dir of pathVar.split(";")) {
    const d = dir.trim().replace(/^"(.*)"$/, "$1");
    if (!d) continue;
    const exe = path.join(d, "pwsh.exe");
    try {
      if ((await fs.stat(exe)).isFile()) return { exe, name: "PowerShell 7" };
    } catch {
      /* not here */
    }
  }
  const sysRoot = env.SystemRoot ?? env.SYSTEMROOT ?? "C:\\Windows";
  const builtin = path.join(sysRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  try {
    await fs.access(builtin);
    return { exe: builtin, name: "Windows PowerShell 5.1" };
  } catch {
    return { exe: "powershell.exe", name: "Windows PowerShell 5.1" };
  }
}

/**
 * The `-Command` text PowerShell runs. It is plain `-Command` and not `-EncodedCommand`,
 * because under `-EncodedCommand` Windows PowerShell 5.1 writes errors to stderr as CLIXML.
 *
 * The user's command travels as base64 of UTF-8, so neither Node's argument quoting nor
 * PowerShell's command-line parsing touches its quotes. The rest of the text is fixed and has
 * no double quotes. The command becomes the body of a function named `shell`, dot-sourced so
 * its variables live in the script scope, so that `Write-Error` reports `shell : …` and not
 * the wrapper text. The body ends with a line holding only `;` (so a trailing backtick can't
 * swallow what follows), then it records `$?` of the user's last statement.
 *
 * A top-level `return` leaves the function before that line, so the command is parsed and
 * `$global:__zcOk = $?; ` is inserted just before each `return` whose scope is the command
 * itself (not one inside a nested function or script block). That matches plain `-Command`,
 * which reports the status of the statement before the `return`. The insertion adds no
 * newline, so error line numbers stay the same. On a line holding such a `return`, columns
 * after it shift, and an error on that line echoes the inserted text.
 *
 * The output goes through `Out-Default` explicitly, because an `exit` straight after it would
 * otherwise drop formatted table output still buffered (`Get-Location` printed nothing).
 *
 * Exit code: 0 when the last statement succeeded; otherwise a native program's own code, or 1.
 * An `exit n` inside the command wins. A parse error prints PowerShell's message and exits 1.
 */
export function buildCommandArg(command: string): string {
  const src = Buffer.from(command, "utf8").toString("base64");
  return [
    "[Console]::OutputEncoding = [Text.Encoding]::UTF8; $OutputEncoding = [Text.Encoding]::UTF8; $ProgressPreference = 'SilentlyContinue'",
    `$__zcSrc = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${src}'))`,
    "try { $__zcAst = [scriptblock]::Create($__zcSrc + [char]10 + ';').Ast } " +
      "catch { $__zcE = $_.Exception; while ($__zcE.InnerException) { $__zcE = $__zcE.InnerException }; [Console]::Error.WriteLine($__zcE.Message); exit 1 }",
    "$__zcRets = @($__zcAst.FindAll({ param($__zcA) if ($__zcA -isnot [Management.Automation.Language.ReturnStatementAst]) { return $false }; " +
      "$__zcP = $__zcA.Parent; while ($__zcP -isnot [Management.Automation.Language.ScriptBlockAst]) { $__zcP = $__zcP.Parent }; " +
      "[object]::ReferenceEquals($__zcP, $__zcAst) }, $true) | Sort-Object { $_.Extent.StartOffset } -Descending)",
    "foreach ($__zcR in $__zcRets) { $__zcSrc = $__zcSrc.Insert($__zcR.Extent.StartOffset, '$global:__zcOk = $?; ') }",
    "Set-Item function:shell ([scriptblock]::Create($__zcSrc + [char]10 + ';' + [char]10 + '$global:__zcOk = $?'))",
    "Remove-Variable __zcSrc, __zcAst, __zcRets, __zcR -ErrorAction SilentlyContinue",
    "$global:LASTEXITCODE = 0; $global:__zcOk = $false",
    ". shell | Out-Default",
    "if ($global:__zcOk) { exit 0 }; if ($global:LASTEXITCODE) { exit $global:LASTEXITCODE }; exit 1",
  ].join("\n");
}

const WINDOWS_ARG_LIMIT = 32_000;

/** Keeps the first and last KEEP characters of a stream without holding all of it. */
class Output {
  private head = "";
  private tail = "";
  private total = 0;

  push(s: string) {
    if (!s) return;
    this.total += s.length;
    if (this.head.length < KEEP) {
      const take = KEEP - this.head.length;
      this.head += s.slice(0, take);
      s = s.slice(take);
    }
    if (s) {
      this.tail += s;
      if (this.tail.length > 4 * KEEP) this.tail = this.tail.slice(-KEEP);
    }
  }

  text(): string {
    if (this.total <= MAX_OUTPUT) return this.head + this.tail;
    const tail = this.tail.slice(-KEEP);
    const omitted = this.total - this.head.length - tail.length;
    return `${this.head}\n[… ${omitted} characters omitted …]\n${tail}`;
  }
}

/** Kills each process and everything it started, and waits for taskkill to finish. */
export function killTree(pids: number[]): Promise<void> {
  if (pids.length === 0) return Promise.resolve();
  return new Promise((resolve) => {
    const args = ["/T", "/F", ...pids.flatMap((p) => ["/PID", String(p)])];
    const k = spawn("taskkill", args, { windowsHide: true, stdio: "ignore" });
    k.on("error", () => resolve());
    k.on("close", () => resolve());
  });
}

/**
 * Processes started (directly or not) by `rootPid` after it has exited. Once a parent is gone,
 * `taskkill /T` on its pid finds nothing, but Windows still records each child's
 * ParentProcessId, so the tree is rebuilt from a process listing. Only processes created
 * after `since` count, so a reused pid can't pull in an unrelated process.
 */
export async function orphanedDescendants(exe: string, rootPid: number, since: number): Promise<number[]> {
  const listing = await new Promise<string>((resolve) => {
    let text = "";
    const p = spawn(
      exe,
      [
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "Get-CimInstance Win32_Process | ForEach-Object { '{0} {1} {2}' -f $_.ProcessId, $_.ParentProcessId, ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() }",
      ],
      { windowsHide: true, stdio: ["ignore", "pipe", "ignore"] },
    );
    p.stdout?.on("data", (b: Buffer) => (text += b.toString("utf8")));
    p.on("error", () => resolve(""));
    p.on("close", () => resolve(text));
  });
  const procs = listing
    .split(/\r?\n/)
    .map((l) => l.trim().split(/\s+/).map(Number))
    .filter((r) => r.length === 3 && r.every(Number.isFinite) && r[2] >= since);
  const tree = new Set([rootPid]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const [pid, ppid] of procs) {
      if (!tree.has(pid) && tree.has(ppid)) {
        tree.add(pid);
        grew = true;
      }
    }
  }
  tree.delete(rootPid);
  return [...tree];
}

const seconds = (ms: number) => `${Number((ms / 1000).toFixed(1))} s`;

export function createShellTool(deps: ShellToolDeps): Tool {
  const which = deps.shell.name ?? "PowerShell";
  const kill = deps.killTree ?? killTree;
  return {
    definition: {
      name: "shell",
      description:
        `Run a ${which} command in the project folder and return its exit code and combined output. ` +
        "Each command runs fresh in the project folder: no state (current folder, variables, environment) carries over between commands, so chain steps in one command when they depend on each other. " +
        `Default timeout 120000 ms (2 minutes); timeout_ms may raise it to at most 600000 (10 minutes). ` +
        "There is no input: interactive programs will fail or hang until the timeout. If anything the command started keeps its output open after it exits, every process the command started is stopped; start long-running servers in a new window (Start-Process without -NoNewWindow) to keep them. Long output keeps its start and end.",
      parameters: {
        type: "object",
        properties: {
          command: { type: "string", description: `The ${which} command to run.` },
          timeout_ms: { type: "number", description: "Timeout in milliseconds (default 120000, max 600000)." },
          description: { type: "string", description: "A few words on what the command does, shown to the user." },
        },
        required: ["command"],
      },
    },
    async run(args, ctx) {
      const command = strArg(args, "command");
      if (!command?.trim()) return "Error: command is required";
      const requested = intArg(args, "timeout_ms");
      const timeoutMs =
        requested && requested > 0
          ? Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, requested))
          : DEFAULT_TIMEOUT_MS;
      const signal = ctx.signal;
      if (signal?.aborted) return "Stopped by the user";

      const commandArg = buildCommandArg(command);
      if (commandArg.length > WINDOWS_ARG_LIMIT) return tooLong(command);
      try {
        if (!(await fs.stat(deps.root)).isDirectory()) return `Error: the project folder ${deps.root} is not a folder`;
      } catch {
        return `Error: the project folder ${deps.root} does not exist`;
      }

      const d = await deps.permissions.askShell(command);
      if (d.kind === "deny") return denialText(d);
      if (signal?.aborted) return "Stopped by the user";

      const startedAt = Date.now();
      let child: ChildProcess;
      try {
        child = spawn(deps.shell.exe, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", commandArg], {
          cwd: deps.root,
          windowsHide: true,
          stdio: ["ignore", "pipe", "pipe"],
        });
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        if (code === "ENAMETOOLONG" || code === "E2BIG") return tooLong(command);
        return `Error: could not start ${deps.shell.exe}: ${errMessage(e)}`;
      }

      return new Promise<string>((resolve) => {
        const out = new Output();
        let stopped: "timeout" | "abort" | undefined;
        let settled = false;
        let exitCode: number | null = null;
        let graceTimer: NodeJS.Timeout | undefined;
        let forceTimer: NodeJS.Timeout | undefined;

        const decoders = { out: new StringDecoder("utf8"), err: new StringDecoder("utf8") };
        child.stdout?.on("data", (b: Buffer) => out.push(decoders.out.write(b)));
        child.stderr?.on("data", (b: Buffer) => out.push(decoders.err.write(b)));

        const cleanup = () => {
          clearTimeout(timer);
          clearTimeout(graceTimer);
          clearTimeout(forceTimer);
          signal?.removeEventListener("abort", onAbort);
        };
        const finish = () => {
          if (settled) return;
          settled = true;
          cleanup();
          child.stdout?.destroy();
          child.stderr?.destroy();
          out.push(decoders.out.end());
          out.push(decoders.err.end());
          const body = out.text().replace(/\s+$/, "");
          const head =
            stopped === "timeout"
              ? `Timed out after ${seconds(timeoutMs)}`
              : stopped === "abort"
                ? "Stopped by the user"
                : `Exit code: ${exitCode ?? 1}`;
          resolve(body ? `${head}\n${body}` : head);
        };
        // Whatever happens to a kill, the turn must not hang on pipes that never close.
        const finishSoon = () => {
          if (!settled && !forceTimer) forceTimer = setTimeout(finish, FORCE_FINISH_MS);
        };
        // The shell has exited but something it started still holds the output pipes: kill every
        // process started during the command (not only the one holding the pipes).
        const reapOrphans = async () => {
          if (settled || child.pid === undefined) return;
          const pids = await orphanedDescendants(deps.shell.exe, child.pid, startedAt - 1000);
          if (!settled) await kill(pids);
          finishSoon();
        };

        const stop = async (why: "timeout" | "abort") => {
          if (stopped || settled) return;
          stopped = why;
          if (exitCode === null) {
            if (child.pid !== undefined) await kill([child.pid]);
            try {
              child.kill();
            } catch {
              /* already gone */
            }
            finishSoon();
          } else {
            clearTimeout(graceTimer);
            await reapOrphans();
          }
        };
        const timer = setTimeout(() => void stop("timeout"), timeoutMs);
        const onAbort = () => void stop("abort");
        signal?.addEventListener("abort", onAbort, { once: true });

        child.on("error", (e) => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(`Error: could not start ${deps.shell.exe}: ${errMessage(e)}`);
        });
        child.on("exit", (code) => {
          exitCode = code ?? 1;
          // If something the command started outlives it and keeps the pipes open, give it a
          // moment to finish writing, then kill every process started during the command.
          if (!stopped) graceTimer = setTimeout(() => void reapOrphans(), CLOSE_GRACE_MS);
        });
        child.on("close", finish);
      });
    },
  };
}

const tooLong = (command: string) =>
  `Error: command too long (${command.length} characters); Windows limits a command line to about 32000 characters, and the command is sent base64-encoded. Split it up, or write the script to a file and run that.`;
