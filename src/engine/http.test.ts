import { streamRequest, readAllText, __transport, type HttpEvent } from "./http";

interface Call {
  cmd: string;
  args: Record<string, unknown>;
}

/** Replaces the Tauri transport with a scripted one. Returns the recorded invoke calls. */
function installFakeTransport(events: HttpEvent[]): Call[] {
  const calls: Call[] = [];
  __transport.createChannel = () => ({ onmessage: () => {} });
  __transport.invoke = async (cmd, args) => {
    calls.push({ cmd, args });
    if (cmd === "stream_request") {
      const ch = args.onEvent as { onmessage: (e: HttpEvent) => void };
      for (const e of events) {
        await Promise.resolve();
        ch.onmessage(e);
      }
    }
    return undefined;
  };
  return calls;
}

test("resolves on status and streams chunks", async () => {
  installFakeTransport([
    { type: "status", code: 200, headers: { "content-type": "text/plain" } },
    { type: "chunk", data: [104, 105] },
    { type: "done" },
  ]);
  const res = await streamRequest({ url: "http://x" });
  expect(res.status).toBe(200);
  expect(res.headers["content-type"]).toBe("text/plain");
  expect(await readAllText(res.body)).toBe("hi");
});

test("error event rejects body iteration with AppError", async () => {
  installFakeTransport([{ type: "status", code: 200, headers: {} }, { type: "error", message: "boom" }]);
  const res = await streamRequest({ url: "http://x" });
  await expect(readAllText(res.body)).rejects.toMatchObject({ kind: "network", message: "boom" });
});

test("error before status rejects streamRequest itself", async () => {
  installFakeTransport([{ type: "error", message: "connection refused" }]);
  await expect(streamRequest({ url: "http://x" })).rejects.toMatchObject({
    kind: "network",
    message: "connection refused",
  });
});

test("cancelled error maps to kind cancelled", async () => {
  installFakeTransport([{ type: "status", code: 200, headers: {} }, { type: "error", message: "cancelled" }]);
  const res = await streamRequest({ url: "http://x" });
  await expect(readAllText(res.body)).rejects.toMatchObject({ kind: "cancelled" });
});

test("abort invokes cancel_request with the same id and passes method/headers/body", async () => {
  const calls = installFakeTransport([{ type: "status", code: 200, headers: {} }]);
  const ac = new AbortController();
  await streamRequest({
    url: "http://x",
    method: "POST",
    headers: { a: "b" },
    body: "{}",
    signal: ac.signal,
  });
  ac.abort();
  const req = calls[0].args.req as Record<string, unknown>;
  expect(req.method).toBe("POST");
  expect(req.headers).toEqual({ a: "b" });
  expect(req.body).toBe("{}");
  expect(calls.find((c) => c.cmd === "cancel_request")?.args.id).toBe(req.id);
});

describe("idle timeout", () => {
  afterEach(() => vi.useRealTimers());

  test("a server that goes silent mid-stream is cancelled and reported", async () => {
    vi.useFakeTimers();
    const calls = installFakeTransport([{ type: "status", code: 200, headers: {} }, { type: "chunk", data: [104, 105] }]);
    const res = await streamRequest({ url: "http://x", idleTimeoutMs: 1000 });
    const it = res.body[Symbol.asyncIterator]();
    expect((await it.next()).done).toBe(false);
    const assertion = expect(it.next()).rejects.toMatchObject({ kind: "network", idleMs: 1000 });
    await vi.advanceTimersByTimeAsync(1000);
    await assertion;
    expect(calls.some((c) => c.cmd === "cancel_request")).toBe(true);
  });

  test("a server that never sends a status is cancelled and reported", async () => {
    vi.useFakeTimers();
    const calls = installFakeTransport([]);
    const assertion = expect(streamRequest({ url: "http://x", idleTimeoutMs: 1000 })).rejects.toMatchObject({ kind: "network", idleMs: 1000 });
    await vi.advanceTimersByTimeAsync(1000);
    await assertion;
    expect(calls.some((c) => c.cmd === "cancel_request")).toBe(true);
  });

  test("steady chunks keep the stream alive past the idle limit", async () => {
    vi.useFakeTimers();
    let channel: { onmessage: (e: HttpEvent) => void } | undefined;
    __transport.createChannel = () => ({ onmessage: () => {} });
    __transport.invoke = async (cmd, args) => {
      if (cmd === "stream_request") {
        channel = args.onEvent as { onmessage: (e: HttpEvent) => void };
        channel.onmessage({ type: "status", code: 200, headers: {} });
      }
      return undefined;
    };
    const res = await streamRequest({ url: "http://x", idleTimeoutMs: 1000 });
    const text = readAllText(res.body);
    for (let i = 0; i < 5; i++) {
      await vi.advanceTimersByTimeAsync(900);
      channel!.onmessage({ type: "chunk", data: [97] });
    }
    channel!.onmessage({ type: "done" });
    await expect(text).resolves.toBe("aaaaa");
  });
});
