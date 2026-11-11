// The agent's `shell` tool: runs one command in the project folder, asking first. The shell is
// PowerShell (round 1, the default), cmd.exe or another program (settings `shell.program`).
// Each command is a fresh process (no state carries over). Timeout or Esc kills the whole
// process tree with `taskkill /T /F`. The result is never empty: its first line is the exit
// code (or why the command stopped), then the combined stdout+stderr, middle elided if long.

import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { Tool } from "../../../src/engine/tools/types";
import { shellFamilyOf, type ShellFamily } from "../permissions/gate";
import type { SnapshotRecorder } from "../snapshots/recorder";
import { findExecutable, system32 } from "./programs";
import { denialText, type PermissionGate } from "../permissions/types";
import { DEFAULT_OUTPUT_CAPS, errMessage, intArg, strArg } from "./common";

export type { ShellFamily };

/** "PowerShell 7", "Windows PowerShell 5.1", "cmd.exe", or the program's file name. */
export type ShellName = string;

export interface ShellInfo {
  exe: string;
  name?: ShellName;
  /** Default "powershell". */
  family?: ShellFamily;
}

export interface DetectedShell {
  exe: string;
  name: ShellName;
  family: ShellFamily;
}

export interface ShellToolDeps {
  /** The project folder; every command starts here. */
  root: string;
  shell: ShellInfo;
  permissions: PermissionGate;
  /** Tree kill; tests replace it to simulate a failing taskkill. */
  killTree?: (pids: number[]) => Promise<void>;
  /** Settings `shell.timeout`: the default per command (clamped to MAX_TIMEOUT_MS). */
  defaultTimeoutMs?: number;
  /** Settings `shell.env`: added to (and overriding) the inherited environment. */
  env?: Record<string, string>;
  /** Characters of output kept before the middle is elided (settings `tool_output.max_bytes`). */
  maxOutputChars?: number;
  /** Undo snapshots: each command that runs is listed in the turn (its file changes can't be undone). */
  recorder?: SnapshotRecorder;
}

export const DEFAULT_TIMEOUT_MS = 120_000;
export const MAX_TIMEOUT_MS = 600_000;
/** Floor for a requested timeout, so a model can't ask for a timeout nothing could beat. */
const MIN_TIMEOUT_MS = 1_000;
/** How long to wait for output pipes to close after the shell exits (orphans may hold them). */
const CLOSE_GRACE_MS = 1_000;
/** After a kill, the longest wait for the pipes to close before giving up on them. */
const FORCE_FINISH_MS = 2_000;

/** Where Windows PowerShell 5.1 lives (it ships with Windows). */
export const windowsPowerShellPath = (env: NodeJS.ProcessEnv = process.env) => system32(path.join("WindowsPowerShell", "v1.0", "powershell.exe"), env);

/** `taskkill.exe` by full path: a bare name would run a `taskkill.exe` planted in the project folder. */
export const taskkillPath = (env: NodeJS.ProcessEnv = process.env) => system32("taskkill.exe", env);

/** The shell could not be found (by absolute path): zeechat refuses to start rather than guess. */
export class ShellNotFoundError extends Error {}

const exists = (p: string) => fs.stat(p).then((s) => s.isFile(), () => false);

async function windowsPowerShell(env: NodeJS.ProcessEnv): Promise<DetectedShell> {
  const builtin = windowsPowerShellPath(env);
  if (await exists(builtin)) return { exe: builtin, name: "Windows PowerShell 5.1", family: "powershell" };
  throw new ShellNotFoundError(`Windows PowerShell was not found at ${builtin}; set shell.program to the full path of a shell.`);
}

const notFound = (p: string) =>
  new ShellNotFoundError(
    `shell.program "${p}" was not found. A program name is looked up only in the PATH's absolute folders (never the project folder); use a full path otherwise.`,
  );

/**
 * The shell for settings `shell.program`, always as an absolute path (ruling R19): `pwsh` (PowerShell
 * 7 from the PATH), `powershell` (Windows PowerShell 5.1), `cmd` (System32's), a program name (found
 * in the PATH's absolute folders, never the project folder), or a full path (its family from its file
 * name). Unset: `pwsh.exe` when it is on the PATH, otherwise Windows PowerShell 5.1 (round 1). Throws
 * ShellNotFoundError when nothing is found.
 */
export async function detectShell(program?: string, env: NodeJS.ProcessEnv = process.env): Promise<DetectedShell> {
  const p = program?.trim();
  if (!p) {
    const pwsh = findExecutable("pwsh.exe", env);
    return pwsh ? { exe: pwsh, name: "PowerShell 7", family: "powershell" } : windowsPowerShell(env);
  }
  const base = path.win32.basename(p);
  const family = shellFamilyOf(base);
  const hasFolder = /[\\/]/.test(p);
  if (!hasFolder) {
    const lower = base.toLowerCase().replace(/\.exe$/, "");
    if (lower === "cmd") return { exe: system32("cmd.exe", env), name: "cmd.exe", family: "cmd" };
    if (lower === "powershell") return windowsPowerShell(env);
    const found = findExecutable(p, env);
    if (!found) throw notFound(p);
    if (lower === "pwsh") return { exe: found, name: "PowerShell 7", family: "powershell" };
    return { exe: found, name: base, family: "other" };
  }
  // A relative path would be read against the project folder.
  if (!/^(?:[a-z]:[\\/]|[\\/]{2})/i.test(p)) throw notFound(p);
  if (family === "powershell") return { exe: p, name: /^pwsh(\.exe)?$/i.test(base) ? "PowerShell 7" : "Windows PowerShell 5.1", family };
  return { exe: p, name: family === "cmd" ? "cmd.exe" : base, family };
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
/** cmd.exe refuses command lines longer than 8191 characters. */
const CMD_LINE_LIMIT = 8_000;

/** The environment variable that carries a cmd.exe command (see buildCmdLine). */
export const CMD_COMMAND_VAR = "ZEECHAT_SHELL_COMMAND";

/**
 * cmd.exe's command line (passed verbatim, not through Node's quoting). Output decoding: cmd
 * writes its own output (echo, dir, errors) in the console code page, and reads that code page
 * once per command line, so a `chcp 65001` in the same line comes too late. So an outer cmd
 * switches its hidden, per-command console to UTF-8 and then starts the real one, which then
 * writes UTF-8 (as do most programs that follow the console code page); the output is decoded
 * as UTF-8 like PowerShell's.
 *
 * The user's command reaches the inner cmd as `/d /s /c "<command>"` exactly: it travels in
 * CMD_COMMAND_VAR (quoted) and the outer line uses `!…!` delayed expansion, which happens after
 * the outer cmd has split the line on `&`, `|` and redirections, so the outer cmd never parses
 * the command. `/s` makes the inner cmd strip just the outer quotes; `/d` skips AutoRun. The exit
 * code is the inner cmd's: the user's last command's (`exit /b N`).
 */
export const buildCmdLine = (exe: string) => `/d /v:on /s /c "chcp 65001>nul & "${exe}" /d /s /c !${CMD_COMMAND_VAR}!"`;

/** `env` with `extra` on top; Windows names are case-insensitive, so `path` replaces `Path`. */
function mergeEnv(env: NodeJS.ProcessEnv, extra: Record<string, string>): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...env };
  for (const [k, v] of Object.entries(extra)) {
    for (const existing of Object.keys(out)) if (existing.toLowerCase() === k.toLowerCase()) delete out[existing];
    out[k] = v;
  }
  return out;
}

/** Keeps the first and last `max / 2` characters of a stream without holding all of it. */
class Output {
  private head = "";
  private tail = "";
  private total = 0;
  private readonly keep: number;

  constructor(private readonly max: number) {
    this.keep = Math.max(1, Math.floor(max / 2));
  }

  push(s: string) {
    if (!s) return;
    this.total += s.length;
    if (this.head.length < this.keep) {
      const take = this.keep - this.head.length;
      this.head += s.slice(0, take);
      s = s.slice(take);
    }
    if (s) {
      this.tail += s;
      if (this.tail.length > 4 * this.keep) this.tail = this.tail.slice(-this.keep);
    }
  }

  text(): string {
    if (this.total <= this.max) return this.head + this.tail;
    const tail = this.tail.slice(-this.keep);
    const omitted = this.total - this.head.length - tail.length;
    return `${this.head}\n[… ${omitted} characters omitted …]\n${tail}`;
  }
}

/** Kills each process and everything it started, and waits for taskkill to finish. */
export function killTree(pids: number[], spawnFn: typeof spawn = spawn): Promise<void> {
  if (pids.length === 0) return Promise.resolve();
  return new Promise((resolve) => {
    const args = ["/T", "/F", ...pids.flatMap((p) => ["/PID", String(p)])];
    let k: ChildProcess;
    try {
      k = spawnFn(taskkillPath(), args, { windowsHide: true, stdio: "ignore" });
    } catch {
      return resolve();
    }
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

const clampTimeout = (ms: number) => Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, ms));

/** "2 minutes", "90 seconds", "1.5 seconds". */
function spoken(ms: number): string {
  if (ms % 60_000 === 0) return ms === 60_000 ? "1 minute" : `${ms / 60_000} minutes`;
  const s = Number((ms / 1000).toFixed(1));
  return s === 1 ? "1 second" : `${s} seconds`;
}

/** What the description says about the shell's syntax, exit codes and background processes. */
function shellNotes(family: ShellFamily, which: string): { intro: string; background: string } {
  if (family === "cmd") {
    return {
      intro:
        `Run a cmd.exe command in the project folder and return its exit code and combined output. This is cmd.exe, not PowerShell: use cmd syntax (%VAR% for variables, & or && to chain, ^ to escape), on one line. ` +
        "The exit code is the last command's (exit /b N sets it). ",
      background: "start long-running servers in a new window (start \"\" <command>) to keep them.",
    };
  }
  if (family === "other") {
    return {
      intro:
        `Run a command with ${which} (as \`${which} -c "<command>"\`) in the project folder and return its exit code and combined output. Use ${which}'s own syntax. ` +
        `The exit code is ${which}'s own. `,
      background: "start long-running servers detached in a new window to keep them.",
    };
  }
  return {
    intro: `Run a ${which} command in the project folder and return its exit code and combined output. `,
    background: "start long-running servers in a new window (Start-Process without -NoNewWindow) to keep them.",
  };
}

/** The program's arguments for one command, or an error when it can't be sent. */
function commandLine(
  family: ShellFamily,
  exe: string,
  command: string,
  which: string,
): { args: string[]; verbatim?: boolean; env?: Record<string, string> } | { error: string } {
  if (family === "cmd") {
    if (/[\r\n]/.test(command)) return { error: "Error: cmd.exe runs one line; join the commands with & or && instead of new lines." };
    if (command.length + exe.length + 20 > CMD_LINE_LIMIT) {
      return { error: `Error: command too long (${command.length} characters); cmd.exe limits a command line to about 8000 characters. Split it up, or write a .cmd file and run that.` };
    }
    return { args: [buildCmdLine(exe)], verbatim: true, env: { [CMD_COMMAND_VAR]: `"${command}"` } };
  }
  if (family === "other") {
    if (command.length > WINDOWS_ARG_LIMIT) {
      return { error: `Error: command too long (${command.length} characters); Windows limits a command line to about 32000 characters. Split it up, or write a script and run it with ${which}.` };
    }
    return { args: ["-c", command] };
  }
  const commandArg = buildCommandArg(command);
  if (commandArg.length > WINDOWS_ARG_LIMIT) return { error: tooLong(command) };
  return { args: ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", commandArg] };
}

export function createShellTool(deps: ShellToolDeps): Tool {
  const family = deps.shell.family ?? "powershell";
  const which =
    family === "cmd" ? "cmd.exe" : family === "other" ? (deps.shell.name ?? path.win32.basename(deps.shell.exe)) : (deps.shell.name ?? "PowerShell");
  const kill = deps.killTree ?? killTree;
  const defaultTimeoutMs = clampTimeout(deps.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS);
  const maxOutput = deps.maxOutputChars ?? DEFAULT_OUTPUT_CAPS.shellChars;
  const notes = shellNotes(family, which);
  // Listing processes to reap orphans needs PowerShell, whatever shell runs the commands.
  // Every program by absolute path (R19): a bare name would be looked up in the project folder first.
  const exe = path.win32.isAbsolute(deps.shell.exe) ? deps.shell.exe : findExecutable(deps.shell.exe);
  const lister = family === "powershell" && exe ? exe : windowsPowerShellPath();
  const env = deps.env && Object.keys(deps.env).length ? mergeEnv(process.env, deps.env) : undefined;
  return {
    definition: {
      name: "shell",
      description:
        notes.intro +
        "Each command runs fresh in the project folder: no state (current folder, variables, environment) carries over between commands, so chain steps in one command when they depend on each other. " +
        `Default timeout ${defaultTimeoutMs} ms (${spoken(defaultTimeoutMs)}); timeout_ms may raise it to at most 600000 (10 minutes). ` +
        `There is no input: interactive programs will fail or hang until the timeout. If anything the command started keeps its output open after it exits, every process the command started is stopped; ${notes.background} Long output keeps its start and end.`,
      parameters: {
        type: "object",
        properties: {
          command: { type: "string", description: `The ${which} command to run.` },
          timeout_ms: { type: "number", description: `Timeout in milliseconds (default ${defaultTimeoutMs}, max 600000).` },
          description: { type: "string", description: "A few words on what the command does, shown to the user." },
        },
        required: ["command"],
      },
    },
    async run(args, ctx) {
      const command = strArg(args, "command");
      if (!command?.trim()) return "Error: command is required";
      const requested = intArg(args, "timeout_ms");
      const timeoutMs = requested && requested > 0 ? clampTimeout(requested) : defaultTimeoutMs;
      const signal = ctx.signal;
      if (signal?.aborted) return "Stopped by the user";

      if (!exe) return `Error: the shell ${deps.shell.exe} was not found on the PATH (only its absolute folders are searched); set shell.program to a full path.`;
      const line = commandLine(family, exe, command, which);
      if ("error" in line) return line.error;
      try {
        if (!(await fs.stat(deps.root)).isDirectory()) return `Error: the project folder ${deps.root} is not a folder`;
      } catch {
        return `Error: the project folder ${deps.root} does not exist`;
      }

      const d = await deps.permissions.askShell(command);
      if (d.kind === "deny") return denialText(d);
      if (signal?.aborted) return "Stopped by the user";

      try {
        deps.recorder?.command(command);
      } catch {
        // Recording never blocks a command.
      }
      const startedAt = Date.now();
      let child: ChildProcess;
      try {
        const childEnv = line.env ? mergeEnv(env ?? process.env, line.env) : env;
        const opts: SpawnOptions = { cwd: deps.root, windowsHide: true, stdio: ["ignore", "pipe", "pipe"], ...(childEnv ? { env: childEnv } : {}) };
        // Verbatim: Node would otherwise quote the cmd line again; argv[0] is then quoted by hand.
        if (line.verbatim) Object.assign(opts, { windowsVerbatimArguments: true, argv0: `"${exe}"` });
        child = spawn(exe, line.args, opts);
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        if (code === "ENAMETOOLONG" || code === "E2BIG") return tooLong(command);
        return `Error: could not start ${exe}: ${errMessage(e)}`;
      }

      return new Promise<string>((resolve) => {
        const out = new Output(maxOutput);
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
          const pids = await orphanedDescendants(lister, child.pid, startedAt - 1000);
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
          resolve(`Error: could not start ${exe}: ${errMessage(e)}`);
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
