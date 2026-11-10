import { afterEach, describe, expect, it, vi } from "vitest";
import { Channel, invoke, setHost } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { streamRequest, readAllText } from "../../../src/engine/http";
import { HostClient } from "../host/client";
import { createFakeHost, type FakeHandler } from "../host/fakeHost";

let client: HostClient | undefined;

function start(handler?: FakeHandler) {
  const fake = createFakeHost(handler);
  client = new HostClient(fake.proc);
  setHost(client);
  return fake;
}

afterEach(async () => {
  await client?.stop();
  client = undefined;
});

describe("Tauri shim", () => {
  it("invoke forwards to the host and rejects with {kind, message}", async () => {
    start((req, h) => (req.cmd === "ok" ? h.reply(req.id, 42) : h.fail(req.id, "db", "locked")));
    await expect(invoke<number>("ok")).resolves.toBe(42);
    await expect(invoke("bad")).rejects.toEqual({ kind: "db", message: "locked" });
  });

  it("Channel in args is replaced and receives events in order", async () => {
    const fake = start((req, h) => {
      const ch = (req.args.onEvent as { __channel: number }).__channel;
      for (let n = 1; n <= 5; n++) h.channel(ch, { n });
      h.reply(req.id, null);
    });
    const seen: unknown[] = [];
    const channel = new Channel<{ n: number }>();
    channel.onmessage = (e) => seen.push(e);
    await invoke("stream_request", { req: { id: "r" }, onEvent: channel });
    expect(fake.requests[0].args).toEqual({ req: { id: "r" }, onEvent: { __channel: expect.any(Number) } });
    expect(seen).toEqual([1, 2, 3, 4, 5].map((n) => ({ n })));
  });

  it("listen receives app events and unlisten stops them", async () => {
    const fake = start((req, h) => h.reply(req.id, null));
    const got: unknown[] = [];
    const unlisten = await listen<{ id: string }>("mcp-exited", (e) => got.push(e.payload));
    fake.event("mcp-exited", { id: "a" });
    await vi.waitFor(() => expect(got).toEqual([{ id: "a" }]));
    unlisten();
    fake.event("mcp-exited", { id: "b" });
    await invoke("flush");
    expect(got).toEqual([{ id: "a" }]);
  });

  it("invoke without a host rejects with an io error", async () => {
    setHost(undefined);
    await expect(invoke("x")).rejects.toMatchObject({ kind: "io" });
  });

  it("engine streamRequest works through the shim", async () => {
    const enc = (s: string) => Array.from(new TextEncoder().encode(s));
    const fake = start((req, h) => {
      if (req.cmd !== "stream_request") return h.reply(req.id, null);
      const ch = (req.args.onEvent as { __channel: number }).__channel;
      h.channel(ch, { type: "status", code: 200, headers: { "content-type": "text/plain" } });
      h.channel(ch, { type: "chunk", data: enc("Hello, ") });
      h.channel(ch, { type: "chunk", data: enc("wörld") });
      h.channel(ch, { type: "done" });
      h.reply(req.id, null);
    });
    const res = await streamRequest({ url: "http://example.test/", method: "POST", body: "{}" });
    expect(res.status).toBe(200);
    expect(await readAllText(res.body)).toBe("Hello, wörld");
    expect(fake.requests[0].args.req).toMatchObject({ url: "http://example.test/", method: "POST", body: "{}" });
  });
});
