// An in-process stand-in for `zeechat-host`: a stream pair speaking the host's wire protocol
// (newline-delimited JSON, see src-tauri/src/host/protocol.rs). Tests script its replies.

import { PassThrough } from "node:stream";
import type { HostProcess } from "./client";

export interface FakeRequest {
  id: number;
  cmd: string;
  args: Record<string, unknown>;
}

export interface FakeHost {
  proc: HostProcess;
  /** Every request received, in order. */
  requests: FakeRequest[];
  /** True once the client closed the host's stdin. */
  stdinEnded: boolean;
  /** Writes a raw output line (an object is JSON-encoded). */
  send(line: unknown): void;
  reply(id: number, ok: unknown): void;
  fail(id: number, kind: string, message: string): void;
  channel(channel: number, event: unknown): void;
  event(name: string, payload: unknown): void;
  /** Writes to the host's stderr. */
  stderr(text: string): void;
  /** Ends the process with this exit code. */
  exit(code: number | null, signal?: string | null): void;
}

export type FakeHandler = (req: FakeRequest, host: FakeHost) => void;

/** `handler` sees each request; without one, requests stay pending until the test answers. */
export function createFakeHost(handler?: FakeHandler): FakeHost {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const exitListeners: Array<(code: number | null, signal: string | null) => void> = [];
  let exited = false;

  const host: FakeHost = {
    requests: [],
    stdinEnded: false,
    proc: {
      stdin,
      stdout,
      stderr,
      onExit: (fn) => void exitListeners.push(fn),
      kill: () => host.exit(null, "SIGTERM"),
    },
    send(line) {
      stdout.write((typeof line === "string" ? line : JSON.stringify(line)) + "\n");
    },
    reply: (id, ok) => host.send({ id, ok }),
    fail: (id, kind, message) => host.send({ id, error: { kind, message } }),
    channel: (channel, event) => host.send({ channel, event }),
    event: (name, payload) => host.send({ event: name, payload }),
    stderr: (text) => void stderr.write(text),
    exit(code, signal = null) {
      if (exited) return;
      exited = true;
      stdout.end();
      stderr.end();
      // Like a real child: 'exit' after the output has been flushed.
      setImmediate(() => exitListeners.forEach((fn) => fn(code, signal)));
    },
  };

  let buf = "";
  stdin.setEncoding("utf8");
  stdin.on("data", (d: string) => {
    buf += d;
    let nl: number;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      if (!line.trim()) continue;
      const req = JSON.parse(line) as FakeRequest;
      host.requests.push(req);
      handler?.(req, host);
    }
  });
  // The real host shuts down when its input ends.
  stdin.on("end", () => {
    host.stdinEnded = true;
    host.exit(0);
  });
  return host;
}
