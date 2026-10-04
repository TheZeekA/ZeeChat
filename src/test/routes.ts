import { __transport, type HttpEvent } from "../engine/http";

export interface RoutedRequest {
  url: string;
  method: string;
  body?: string | null;
}

export type Route = (req: RoutedRequest) => { status?: number; body?: string; chunks?: string[] } | undefined;

/** Scripts stream_request by URL (unmatched requests get 404). Returns the recorded requests. */
export function fakeHttpRoutes(route: Route): RoutedRequest[] {
  const reqs: RoutedRequest[] = [];
  __transport.createChannel = () => ({ onmessage: () => {} });
  __transport.invoke = async (cmd, args) => {
    if (cmd !== "stream_request") return undefined;
    const req = args.req as RoutedRequest;
    reqs.push(req);
    const ch = args.onEvent as { onmessage: (e: HttpEvent) => void };
    const r = route(req) ?? { status: 404, body: '{"error":"not found"}' };
    await Promise.resolve();
    ch.onmessage({ type: "status", code: r.status ?? 200, headers: {} });
    for (const c of r.chunks ?? [r.body ?? ""]) {
      await Promise.resolve();
      ch.onmessage({ type: "chunk", data: [...new TextEncoder().encode(c)] });
    }
    await Promise.resolve();
    ch.onmessage({ type: "done" });
    return undefined;
  };
  return reqs;
}

export const jsonBody = (v: unknown) => ({ body: JSON.stringify(v) });
