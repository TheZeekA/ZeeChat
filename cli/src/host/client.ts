// Talks to `zeechat-host` (the desktop's backend without a window) over its stdin/stdout:
// newline-delimited JSON, see src-tauri/src/host/protocol.rs.
//
// Nothing here prints protocol traffic: replies carry secrets (`get_secret`) and requests carry
// keys in headers. The host's stderr is kept only as a short tail for the "backend stopped" reason.

import { spawn } from "node:child_process";
import path from "node:path";
import type { Readable, Writable } from "node:stream";

/** The host process as the client needs it (a child process, or a fake in tests). */
export interface HostProcess {
  stdin: Writable;
  stdout: Readable;
  stderr: Readable | null;
  /** Called once when the process has ended; `error` is set when it could not be started. */
  onExit(fn: (code: number | null, signal: string | null, error?: string) => void): void;
  kill(): void;
}

export interface HostError {
  kind: string;
  message: string;
}

interface Pending {
  resolve: (v: unknown) => void;
  reject: (e: HostError) => void;
}

/** Characters of host stderr kept for the stop reason. */
const STDERR_TAIL = 2000;
/** How long `stop()` waits for the host to exit after closing its input before killing it. */
const STOP_GRACE_MS = 12_000;

/**
 * `ZEECHAT_HOST` if set (the user's own variable, made absolute so a bare name never goes through
 * the PATH search), else `zeechat-host.exe` beside this program (in a SEA, beside zeechat.exe).
 */
export function hostExePath(): string {
  const own = process.env.ZEECHAT_HOST?.trim();
  return own ? path.resolve(own) : path.join(path.dirname(process.execPath), "zeechat-host.exe");
}

/**
 * Calls a channel or event callback from the stdout handler. A throw there would escape as an
 * uncaught exception and end the program, and stop the rest of the chunk being read; it is
 * dropped instead (never logged: the payload can hold secrets).
 */
function safely(fn: (v: unknown) => void, v: unknown): void {
  try {
    fn(v);
  } catch {
    // The callback's own failure; the protocol stream is fine.
  }
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export class HostClient {
  private nextId = 1;
  private nextChannel = 1;
  private pending = new Map<number, Pending>();
  private channels = new Map<number, (e: unknown) => void>();
  private listeners = new Map<string, Set<(payload: unknown) => void>>();
  private buf = "";
  private stderrTail = "";
  private hostFatal: string | undefined;
  private fatalFired = false;
  private stopping = false;
  private stoppedError: HostError | undefined;
  private readonly exited: Promise<void>;

  constructor(private readonly proc: HostProcess) {
    proc.stdout.setEncoding("utf8");
    proc.stdout.on("data", (d: string) => this.onData(d));
    proc.stderr?.setEncoding("utf8");
    proc.stderr?.on("data", (d: string) => {
      this.stderrTail = (this.stderrTail + d).slice(-STDERR_TAIL);
    });
    // A write to a dead host must not crash the program; the exit handler reports it.
    proc.stdin.on("error", () => {});
    this.exited = new Promise((resolve) => {
      proc.onExit((code, signal, error) => {
        this.onExit(code, signal, error);
        resolve();
      });
    });
  }

  /** Starts the host executable as a child process. */
  static start(exePath: string, env: NodeJS.ProcessEnv = process.env): HostClient {
    const child = spawn(exePath, [], { env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    let exited = false;
    const exitFns: Array<(code: number | null, signal: string | null, error?: string) => void> = [];
    const fire = (code: number | null, signal: string | null, error?: string) => {
      if (exited) return;
      exited = true;
      exitFns.forEach((fn) => fn(code, signal, error));
    };
    // 'exit' can come before the last output lines are read: wait (briefly) for stdout to end.
    // Not 'close': an MCP server that inherited the host's stderr could hold that open.
    child.on("exit", (code, signal) => {
      if (child.stdout.readableEnded) return fire(code, signal);
      const timer = setTimeout(() => fire(code, signal), 500);
      child.stdout.once("end", () => {
        clearTimeout(timer);
        fire(code, signal);
      });
    });
    // A missing or unstartable exe emits 'error' and never 'exit'.
    child.on("error", (e) => {
      const err = e as NodeJS.ErrnoException;
      fire(null, null, `could not start ${path.basename(exePath)} (${err.code ?? err.message})`);
    });
    return new HostClient({
      stdin: child.stdin,
      stdout: child.stdout,
      stderr: child.stderr,
      onExit: (fn) => void exitFns.push(fn),
      kill: () => void child.kill(),
    });
  }

  invoke<T>(cmd: string, args: Record<string, unknown> = {}): Promise<T> {
    if (this.stoppedError) return Promise.reject(this.stoppedError);
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      this.proc.stdin.write(JSON.stringify({ id, cmd, args }) + "\n");
    });
  }

  /** Registers a channel; send `{"__channel": id}` as the argument. */
  openChannel(onEvent: (e: unknown) => void): number {
    const id = this.nextChannel++;
    this.channels.set(id, onEvent);
    return id;
  }

  closeChannel(id: number): void {
    this.channels.delete(id);
  }

  /** Subscribes to an app event (e.g. `mcp-exited`, or `fatal` when the host stops unexpectedly). */
  on(event: string, fn: (payload: unknown) => void): () => void {
    let set = this.listeners.get(event);
    if (!set) this.listeners.set(event, (set = new Set()));
    set.add(fn);
    return () => void set.delete(fn);
  }

  /** Closes the host's input (it then cancels streams, stops MCP servers and exits) and waits. */
  async stop(): Promise<void> {
    if (!this.stopping) {
      this.stopping = true;
      this.proc.stdin.end();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          this.proc.kill();
          resolve();
        }, STOP_GRACE_MS);
        timer.unref?.();
      });
      await Promise.race([this.exited, timeout]);
      clearTimeout(timer);
    }
    await this.exited;
  }

  private onData(d: string) {
    this.buf += d;
    let nl: number;
    while ((nl = this.buf.indexOf("\n")) >= 0) {
      const line = this.buf.slice(0, nl).trim();
      this.buf = this.buf.slice(nl + 1);
      if (line) this.onLine(line);
    }
  }

  private onLine(line: string) {
    let msg: unknown;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (!isObject(msg)) return;
    if (typeof msg.channel === "number") {
      const fn = this.channels.get(msg.channel);
      if (fn) safely(fn, msg.event);
      return;
    }
    if (typeof msg.id === "number") {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      if ("error" in msg) {
        const e = msg.error;
        p.reject(
          isObject(e) && typeof e.kind === "string" && typeof e.message === "string"
            ? { kind: e.kind, message: e.message }
            : { kind: "unknown", message: String(JSON.stringify(e)) },
        );
      } else p.resolve(msg.ok);
      return;
    }
    if (typeof msg.event === "string") {
      if (msg.event === "fatal") {
        const m = isObject(msg.payload) ? msg.payload.message : undefined;
        this.hostFatal = typeof m === "string" ? m : "fatal error";
        this.emitFatal(`ZeeChat backend stopped: ${this.hostFatal}`);
        return;
      }
      this.emit(msg.event, msg.payload);
    }
  }

  private emit(event: string, payload: unknown) {
    for (const fn of [...(this.listeners.get(event) ?? [])]) safely(fn, payload);
  }

  private emitFatal(message: string) {
    if (this.fatalFired) return;
    this.fatalFired = true;
    this.emit("fatal", { message });
  }

  private reason(code: number | null, signal: string | null, error?: string): string {
    if (error) return error;
    if (this.hostFatal) return this.hostFatal;
    const last = this.stderrTail
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .pop();
    if (last) return last.length > 200 ? last.slice(0, 200) + "…" : last;
    if (signal) return `killed (${signal})`;
    return code === null ? "exited" : `exit code ${code}`;
  }

  private onExit(code: number | null, signal: string | null, error?: string) {
    const message = `ZeeChat backend stopped: ${this.stopping ? "closed" : this.reason(code, signal, error)}`;
    this.stoppedError = { kind: "io", message };
    const pending = [...this.pending.values()];
    this.pending.clear();
    this.channels.clear();
    for (const p of pending) p.reject({ kind: "io", message });
    if (!this.stopping) this.emitFatal(message);
  }
}
