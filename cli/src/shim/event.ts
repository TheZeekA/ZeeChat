// Stands in for `@tauri-apps/api/event` in the terminal program: `listen` subscribes to the
// host's app events (`{"event": name, "payload": …}` lines), e.g. `mcp-exited`.

import { currentHost } from "./core";

export interface Event<T> {
  event: string;
  id: number;
  payload: T;
}

export type EventCallback<T> = (event: Event<T>) => void;
export type UnlistenFn = () => void;

export async function listen<T>(event: string, handler: EventCallback<T>): Promise<UnlistenFn> {
  const host = currentHost();
  if (!host) throw { kind: "io", message: "ZeeChat backend is not running" };
  let n = 0;
  return host.on(event, (payload) => handler({ event, id: ++n, payload: payload as T }));
}
