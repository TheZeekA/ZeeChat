// The agent's `shell` tool: runs one PowerShell command in the project folder, asking first.
// Each command is a fresh process (no state carries over). Timeout or Esc kills the whole
// process tree with `taskkill /T /F`. The result is never empty: its first line is the exit
// code (or why the command stopped), then the combined stdout+stderr, middle elided if long.

import { spawn } from "node:child_process";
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
}

export const DEFAULT_TIMEOUT_MS = 120_000;
export const MAX_TIMEOUT_MS = 600_000;
/** Floor for a requested timeout, so a model can't ask for a timeout nothing could beat. */
const MIN_TIMEOUT_MS = 1_000;
const MAX_OUTPUT = 30_000;
const KEEP = 15_000;
/** How long to wait for output pipes to close after the shell exits (orphans may hold them). */
const CLOSE_GRACE_MS = 1_000;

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
 * The script PowerShell runs. UTF-8 output; no progress bars (they would land in stderr);
 * the user's command on its own lines; then an exit code that reflects how it went: a native
 * program's own code when it failed, 1 when a cmdlet failed, else 0. An `exit n` inside the
 * command wins, since it never reaches the trailer.
 */
export function buildScript(command: string): string {
  return [
    "[Console]::OutputEncoding = [Text.Encoding]::UTF8",
    "$OutputEncoding = [Text.Encoding]::UTF8",
    "$ProgressPreference = 'SilentlyContinue'",
    "$global:LASTEXITCODE = 0",
    command,
    "$__zcOk = $?",
    "if ($__zcOk) { exit 0 }",
    "if ($global:LASTEXITCODE) { exit $global:LASTEXITCODE }",
    "exit 1",
  ].join("\n");
}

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

/** Kills the process and everything it started, and waits for taskkill to finish. */
function killTree(pid: number): Promise<void> {
  return new Promise((resolve) => {
    const k = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
    k.on("error", () => resolve());
    k.on("close", () => resolve());
  });
}

const seconds = (ms: number) => `${Number((ms / 1000).toFixed(1))} s`;

export function createShellTool(deps: ShellToolDeps): Tool {
  const which = deps.shell.name ?? "PowerShell";
  return {
    definition: {
      name: "shell",
      description:
        `Run a ${which} command in the project folder and return its exit code and combined output. ` +
        "Each command runs fresh in the project folder: no state (current folder, variables, environment) carries over between commands, so chain steps in one command when they depend on each other. " +
        `Default timeout 120000 ms (2 minutes); timeout_ms may raise it to at most 600000 (10 minutes). ` +
        "There is no input: interactive programs will fail or hang until the timeout. Long output keeps its start and end.",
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

      const d = await deps.permissions.askShell(command);
      if (d.kind === "deny") return denialText(d);
      if (signal?.aborted) return "Stopped by the user";

      // -EncodedCommand (base64 of UTF-16LE) carries the script verbatim: Node's argument
      // quoting and PowerShell's -Command parsing never see the user's quotes. It is the same
      // as `-Command "<script>"` otherwise.
      const encoded = Buffer.from(buildScript(command), "utf16le").toString("base64");
      return new Promise<string>((resolve) => {
        const out = new Output();
        let stopped: "timeout" | "abort" | undefined;
        let settled = false;
        let exitCode: number | null = null;
        let graceTimer: NodeJS.Timeout | undefined;

        const child = spawn(
          deps.shell.exe,
          ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", encoded],
          { cwd: deps.root, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] },
        );

        const decoders = { out: new StringDecoder("utf8"), err: new StringDecoder("utf8") };
        child.stdout?.on("data", (b: Buffer) => out.push(decoders.out.write(b)));
        child.stderr?.on("data", (b: Buffer) => out.push(decoders.err.write(b)));

        const finish = (head: string) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          clearTimeout(graceTimer);
          signal?.removeEventListener("abort", onAbort);
          child.stdout?.destroy();
          child.stderr?.destroy();
          out.push(decoders.out.end());
          out.push(decoders.err.end());
          const body = out.text().replace(/\s+$/, "");
          resolve(body ? `${head}\n${body}` : head);
        };
        const headline = () =>
          stopped === "timeout"
            ? `Timed out after ${seconds(timeoutMs)}`
            : stopped === "abort"
              ? "Stopped by the user"
              : `Exit code: ${exitCode ?? 1}`;

        const stop = async (why: "timeout" | "abort") => {
          if (stopped || settled || exitCode !== null) return;
          stopped = why;
          if (child.pid !== undefined) await killTree(child.pid);
          else child.kill();
        };
        const timer = setTimeout(() => void stop("timeout"), timeoutMs);
        const onAbort = () => void stop("abort");
        signal?.addEventListener("abort", onAbort, { once: true });

        child.on("error", (e) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
          resolve(`Error: could not start ${deps.shell.exe}: ${errMessage(e)}`);
        });
        child.on("exit", (code) => {
          exitCode = code ?? 1;
          // Pipes may stay open if something the command started outlives it; don't wait forever.
          graceTimer = setTimeout(() => finish(headline()), CLOSE_GRACE_MS);
        });
        child.on("close", () => finish(headline()));
      });
    },
  };
}
