// Stands in for `@tauri-apps/api/core` in the terminal program (aliased at bundle and test time).
// `invoke` and `Channel` forward to `zeechat-host` through the HostClient set with `setHost`.

import type { HostClient, HostError } from "../host/client";

let host: HostClient | undefined;

/** Sets (or clears) the host every `invoke` goes to. */
export function setHost(client: HostClient | undefined): void {
  host = client;
}

const noHost = (): HostError => ({ kind: "io", message: "ZeeChat backend is not running" });

/** Same surface as Tauri's Channel: assign `onmessage`, pass the channel as a command argument. */
export class Channel<T = unknown> {
  onmessage: (response: T) => void;

  constructor(onmessage?: (response: T) => void) {
    this.onmessage = onmessage ?? (() => {});
  }
}

export type InvokeArgs = Record<string, unknown>;

/** Replaces each Channel in `value` (at any depth) with `{"__channel": id}`, opening it on `client`. */
function serialise(value: unknown, client: HostClient, opened: number[]): unknown {
  if (value instanceof Channel) {
    const ch = value;
    const id = client.openChannel((e) => ch.onmessage(e));
    opened.push(id);
    return { __channel: id };
  }
  if (Array.isArray(value)) return value.map((v) => serialise(v, client, opened));
  if (value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = serialise(v, client, opened);
    return out;
  }
  return value;
}

/** Rejects with the host's `{kind, message}` (which `toAppError` in src/engine/ipc.ts maps). */
export async function invoke<T>(cmd: string, args: InvokeArgs = {}): Promise<T> {
  const client = host;
  if (!client) throw noHost();
  const opened: number[] = [];
  const payload = serialise(args, client, opened) as InvokeArgs;
  try {
    return await client.invoke<T>(cmd, payload);
  } finally {
    // The host writes every channel event before the command's reply, so nothing is lost.
    for (const id of opened) client.closeChannel(id);
  }
}

/** For listeners in `event.ts`. */
export function currentHost(): HostClient | undefined {
  return host;
}
