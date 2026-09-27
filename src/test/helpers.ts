import type { StreamEvent } from "../engine/types";
import { __transport, type HttpEvent } from "../engine/http";

const fixtures = import.meta.glob("./fixtures/*.txt", { query: "?raw", import: "default", eager: true }) as Record<string, string>;

export const fixture = (name: string): string => {
  const f = fixtures[`./fixtures/${name}`];
  if (f === undefined) throw new Error(`missing fixture ${name}`);
  return f;
};

export const bodyOf = (s: string): AsyncIterable<Uint8Array> =>
  (async function* () {
    yield new TextEncoder().encode(s);
  })();

/** Splits a string into byte chunks of `size` to exercise boundary handling. */
export const chunkedBody = (s: string, size: number): AsyncIterable<Uint8Array> =>
  (async function* () {
    const bytes = new TextEncoder().encode(s);
    for (let i = 0; i < bytes.length; i += size) yield bytes.slice(i, i + size);
  })();

export async function collect(it: AsyncIterable<StreamEvent>): Promise<StreamEvent[]> {
  const out: StreamEvent[] = [];
  for await (const e of it) out.push(e);
  return out;
}

export interface RecordedCall {
  cmd: string;
  args: Record<string, unknown>;
}

/** Scripts the Rust HTTP transport: responds to stream_request with `status` then `body`. */
export function fakeHttp(status: number, body: string, headers: Record<string, string> = {}): RecordedCall[] {
  const calls: RecordedCall[] = [];
  __transport.createChannel = () => ({ onmessage: () => {} });
  __transport.invoke = async (cmd, args) => {
    calls.push({ cmd, args });
    if (cmd === "stream_request") {
      const ch = args.onEvent as { onmessage: (e: HttpEvent) => void };
      await Promise.resolve();
      ch.onmessage({ type: "status", code: status, headers });
      await Promise.resolve();
      ch.onmessage({ type: "chunk", data: [...new TextEncoder().encode(body)] });
      await Promise.resolve();
      ch.onmessage({ type: "done" });
    }
    return undefined;
  };
  return calls;
}

/** Scripts a sequence of responses: the n-th stream_request gets the n-th entry (last one repeats). */
export function fakeHttpSequence(responses: Array<{ status: number; body: string; headers?: Record<string, string> }>): RecordedCall[] {
  const calls: RecordedCall[] = [];
  let n = 0;
  __transport.createChannel = () => ({ onmessage: () => {} });
  __transport.invoke = async (cmd, args) => {
    calls.push({ cmd, args });
    if (cmd === "stream_request") {
      const r = responses[Math.min(n++, responses.length - 1)];
      const ch = args.onEvent as { onmessage: (e: HttpEvent) => void };
      await Promise.resolve();
      ch.onmessage({ type: "status", code: r.status, headers: r.headers ?? {} });
      await Promise.resolve();
      ch.onmessage({ type: "chunk", data: [...new TextEncoder().encode(r.body)] });
      await Promise.resolve();
      ch.onmessage({ type: "done" });
    }
    return undefined;
  };
  return calls;
}

/** Scripts a transport-level failure (connection refused etc.) for stream_request. */
export function fakeHttpFailure(message: string): RecordedCall[] {
  const calls: RecordedCall[] = [];
  __transport.createChannel = () => ({ onmessage: () => {} });
  __transport.invoke = async (cmd, args) => {
    calls.push({ cmd, args });
    if (cmd === "stream_request") {
      const ch = args.onEvent as { onmessage: (e: HttpEvent) => void };
      await Promise.resolve();
      ch.onmessage({ type: "error", message });
    }
    return undefined;
  };
  return calls;
}
