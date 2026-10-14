// Streaming HTTP over the Rust `stream_request` command. Bytes arrive through a Tauri Channel.

import { Channel, invoke } from "@tauri-apps/api/core";
import { nanoid } from "nanoid";
import { AppError, toAppError } from "./ipc";

export type HttpEvent =
  | { type: "status"; code: number; headers: Record<string, string> }
  | { type: "chunk"; data: number[] }
  | { type: "done" }
  | { type: "error"; message: string };

export interface HttpResponse {
  status: number;
  headers: Record<string, string>;
  body: AsyncIterable<Uint8Array>;
}

export interface StreamRequestOptions {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  /** Binary body (multipart uploads), base64-encoded; sent instead of `body`. */
  bodyBase64?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  /** Give up (cancelling the request) when no event arrives for this long, before or after the status. */
  idleTimeoutMs?: number;
}

/** The server went quiet for longer than `idleTimeoutMs`; the request has been cancelled. */
export type StreamIdleError = AppError & { idleMs: number };

const streamIdleError = (idleMs: number): StreamIdleError =>
  Object.assign(new AppError("network", `No data from the server for ${Math.round(idleMs / 1000)} s`), { idleMs });

export const isStreamIdleError = (e: unknown): e is StreamIdleError =>
  e instanceof Error && typeof (e as Partial<StreamIdleError>).idleMs === "number";

interface ChannelLike {
  onmessage: (e: HttpEvent) => void;
}

/** Injectable transport so tests can script events without Tauri. */
export const __transport = {
  invoke: (cmd: string, args: Record<string, unknown>): Promise<unknown> => invoke(cmd, args),
  createChannel: (): ChannelLike => new Channel<HttpEvent>() as unknown as ChannelLike,
};

/** Simple async queue: producer pushes, consumer awaits. */
function createQueue<T>() {
  const items: T[] = [];
  const waiters: Array<(v: IteratorResult<T>) => void> = [];
  let closed = false;
  return {
    push(v: T) {
      if (closed) return;
      const w = waiters.shift();
      if (w) w({ value: v, done: false });
      else items.push(v);
    },
    close() {
      closed = true;
      for (const w of waiters.splice(0)) w({ value: undefined as unknown as T, done: true });
    },
    next(): Promise<IteratorResult<T>> {
      if (items.length) return Promise.resolve({ value: items.shift() as T, done: false });
      if (closed) return Promise.resolve({ value: undefined as unknown as T, done: true });
      return new Promise((res) => waiters.push(res));
    },
  };
}

function errorFor(message: string): AppError {
  return new AppError(message === "cancelled" ? "cancelled" : "network", message);
}

export function streamRequest(opts: StreamRequestOptions): Promise<HttpResponse> {
  const id = nanoid();
  const queue = createQueue<HttpEvent>();
  const channel = __transport.createChannel();
  channel.onmessage = (e) => {
    queue.push(e);
    if (e.type === "done" || e.type === "error") queue.close();
  };

  const onAbort = () => {
    void __transport.invoke("cancel_request", { id });
  };
  if (opts.signal) {
    if (opts.signal.aborted) onAbort();
    else opts.signal.addEventListener("abort", onAbort, { once: true });
  }

  const req = {
    id,
    url: opts.url,
    method: opts.method ?? "GET",
    headers: opts.headers ?? {},
    body: opts.body ?? null,
    timeoutMs: opts.timeoutMs ?? null,
    ...(opts.bodyBase64 !== undefined ? { bodyBase64: opts.bodyBase64 } : {}),
  };

  const invocation = __transport.invoke("stream_request", { req, onEvent: channel }).catch((e) => {
    queue.push({ type: "error", message: toAppError(e).message });
    queue.close();
  });

  /** The next event, or a StreamIdleError (after cancelling the request) when the server stays silent. */
  const next = (): Promise<IteratorResult<HttpEvent>> => {
    const ms = opts.idleTimeoutMs;
    if (!ms) return queue.next();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const idle = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        // Reject before closing the queue: closing settles the pending next() too, and must lose the race.
        reject(streamIdleError(ms));
        opts.signal?.removeEventListener("abort", onAbort);
        onAbort();
        queue.close();
      }, ms);
    });
    return Promise.race([queue.next(), idle]).finally(() => clearTimeout(timer));
  };

  const body: AsyncIterable<Uint8Array> = {
    [Symbol.asyncIterator]() {
      return {
        async next(): Promise<IteratorResult<Uint8Array>> {
          for (;;) {
            const r = await next();
            if (r.done) {
              opts.signal?.removeEventListener("abort", onAbort);
              return { value: undefined as unknown as Uint8Array, done: true };
            }
            const e = r.value;
            if (e.type === "chunk") return { value: Uint8Array.from(e.data), done: false };
            if (e.type === "error") {
              opts.signal?.removeEventListener("abort", onAbort);
              throw errorFor(e.message);
            }
            if (e.type === "done") {
              opts.signal?.removeEventListener("abort", onAbort);
              return { value: undefined as unknown as Uint8Array, done: true };
            }
            // a second status event is ignored
          }
        },
        async return(): Promise<IteratorResult<Uint8Array>> {
          onAbort();
          queue.close();
          return { value: undefined as unknown as Uint8Array, done: true };
        },
      };
    },
  };

  return new Promise<HttpResponse>((resolve, reject) => {
    void (async () => {
      let first: IteratorResult<HttpEvent>;
      try {
        first = await next();
      } catch (e) {
        reject(e);
        return;
      }
      if (first.done) {
        await invocation;
        reject(new AppError("network", "stream ended before a status was received"));
        return;
      }
      const e = first.value;
      if (e.type === "status") resolve({ status: e.code, headers: e.headers, body });
      else if (e.type === "error") reject(errorFor(e.message));
      else reject(new AppError("network", `unexpected first event: ${e.type}`));
    })();
  });
}

export async function readAllText(body: AsyncIterable<Uint8Array>): Promise<string> {
  const decoder = new TextDecoder("utf-8");
  let out = "";
  for await (const chunk of body) out += decoder.decode(chunk, { stream: true });
  return out + decoder.decode();
}
