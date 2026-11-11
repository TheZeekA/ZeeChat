import { describe, expect, it, vi } from "vitest";
import path from "node:path";
import { HostClient, hostExePath } from "./client";
import { createFakeHost } from "./fakeHost";

describe("HostClient", () => {
  it("invoke resolves ok", async () => {
    const fake = createFakeHost((req, h) => h.reply(req.id, { echo: req.args, cmd: req.cmd }));
    const client = new HostClient(fake.proc);
    await expect(client.invoke("get_settings", { a: 1 })).resolves.toEqual({ echo: { a: 1 }, cmd: "get_settings" });
    expect(fake.requests[0]).toMatchObject({ cmd: "get_settings", args: { a: 1 } });
    expect(typeof fake.requests[0].id).toBe("number");
  });

  it("sends empty args when none are given and matches replies by id", async () => {
    const fake = createFakeHost();
    const client = new HostClient(fake.proc);
    const a = client.invoke("list_providers");
    const b = client.invoke("app_data_dir");
    await vi.waitFor(() => expect(fake.requests).toHaveLength(2));
    expect(fake.requests[0].args).toEqual({});
    fake.reply(fake.requests[1].id, "B");
    fake.reply(fake.requests[0].id, "A");
    await expect(a).resolves.toBe("A");
    await expect(b).resolves.toBe("B");
  });

  it("invoke rejects with kind and message", async () => {
    const fake = createFakeHost((req, h) => h.fail(req.id, "auth", "no key"));
    const client = new HostClient(fake.proc);
    await expect(client.invoke("get_secret", { key: "x" })).rejects.toEqual({ kind: "auth", message: "no key" });
  });

  it("delivers channel events in order and ignores closed channels", async () => {
    const fake = createFakeHost();
    const client = new HostClient(fake.proc);
    const seen: unknown[] = [];
    const ch = client.openChannel((e) => seen.push(e));
    fake.channel(ch, { n: 1 });
    fake.channel(ch, { n: 2 });
    fake.channel(ch, { n: 3 });
    await vi.waitFor(() => expect(seen).toHaveLength(3));
    expect(seen).toEqual([{ n: 1 }, { n: 2 }, { n: 3 }]);
    client.closeChannel(ch);
    fake.channel(ch, { n: 4 });
    // flush with a round trip
    const p = client.invoke("x");
    await vi.waitFor(() => expect(fake.requests).toHaveLength(1));
    fake.reply(fake.requests[0].id, null);
    await p;
    expect(seen).toHaveLength(3);
  });

  it("a throwing channel or event callback does not escape, and later lines still arrive", async () => {
    const fake = createFakeHost();
    const client = new HostClient(fake.proc);
    const uncaught = vi.fn();
    process.on("uncaughtException", uncaught);
    try {
      const bad = client.openChannel(() => {
        throw new Error("boom");
      });
      const seen: unknown[] = [];
      const good = client.openChannel((e) => seen.push(e));
      const events: unknown[] = [];
      client.on("mcp-exited", () => {
        throw new Error("boom too");
      });
      client.on("mcp-exited", (p) => events.push(p));
      fake.channel(bad, { n: 1 });
      fake.channel(good, { n: 2 });
      fake.event("mcp-exited", { id: "a" });
      const p = client.invoke("x");
      await vi.waitFor(() => expect(fake.requests).toHaveLength(1));
      fake.reply(fake.requests[0].id, "ok");
      await expect(p).resolves.toBe("ok");
      expect(seen).toEqual([{ n: 2 }]);
      expect(events).toEqual([{ id: "a" }]);
      expect(uncaught).not.toHaveBeenCalled();
    } finally {
      process.off("uncaughtException", uncaught);
    }
  });

  it("on receives app events and the returned function unsubscribes", async () => {
    const fake = createFakeHost();
    const client = new HostClient(fake.proc);
    const got: unknown[] = [];
    const off = client.on("mcp-exited", (p) => got.push(p));
    fake.event("mcp-exited", { id: "a" });
    fake.event("other", { id: "z" });
    await vi.waitFor(() => expect(got).toEqual([{ id: "a" }]));
    off();
    fake.event("mcp-exited", { id: "b" });
    const p = client.invoke("x");
    await vi.waitFor(() => expect(fake.requests).toHaveLength(1));
    fake.reply(fake.requests[0].id, null);
    await p;
    expect(got).toEqual([{ id: "a" }]);
  });

  it("ignores lines that are not JSON", async () => {
    const fake = createFakeHost((req, h) => {
      h.send("garbage {");
      h.reply(req.id, 7);
    });
    const client = new HostClient(fake.proc);
    await expect(client.invoke("x")).resolves.toBe(7);
  });

  it("host exit rejects pending calls and fires fatal", async () => {
    const fake = createFakeHost();
    const client = new HostClient(fake.proc);
    const fatal = vi.fn();
    client.on("fatal", fatal);
    const pending = client.invoke("stream_request", {});
    await vi.waitFor(() => expect(fake.requests).toHaveLength(1));
    fake.stderr("starting\nthread 'main' panicked: boom\n");
    fake.exit(101);
    await expect(pending).rejects.toEqual({ kind: "io", message: "ZeeChat backend stopped: thread 'main' panicked: boom" });
    expect(fatal).toHaveBeenCalledTimes(1);
    expect(fatal.mock.calls[0][0]).toEqual({ message: "ZeeChat backend stopped: thread 'main' panicked: boom" });
    // later calls fail straight away
    await expect(client.invoke("x")).rejects.toMatchObject({ kind: "io", message: expect.stringContaining("ZeeChat backend stopped") });
  });

  it("uses the host's own fatal message as the reason and fires fatal once", async () => {
    const fake = createFakeHost();
    const client = new HostClient(fake.proc);
    const fatal = vi.fn();
    client.on("fatal", fatal);
    const pending = client.invoke("x");
    await vi.waitFor(() => expect(fake.requests).toHaveLength(1));
    fake.event("fatal", { message: "could not open the database" });
    fake.exit(1);
    await expect(pending).rejects.toEqual({ kind: "io", message: "ZeeChat backend stopped: could not open the database" });
    expect(fatal).toHaveBeenCalledTimes(1);
  });

  it("falls back to the exit code when stderr is empty", async () => {
    const fake = createFakeHost();
    const client = new HostClient(fake.proc);
    const pending = client.invoke("x");
    await vi.waitFor(() => expect(fake.requests).toHaveLength(1));
    fake.exit(3);
    await expect(pending).rejects.toEqual({ kind: "io", message: "ZeeChat backend stopped: exit code 3" });
  });

  it("stop closes stdin, waits for exit and does not fire fatal", async () => {
    const fake = createFakeHost();
    const client = new HostClient(fake.proc);
    const fatal = vi.fn();
    client.on("fatal", fatal);
    await client.stop();
    expect(fake.stdinEnded).toBe(true);
    expect(fatal).not.toHaveBeenCalled();
    await expect(client.invoke("x")).rejects.toMatchObject({ kind: "io" });
    await client.stop(); // idempotent
  });
});

describe("hostExePath", () => {
  it("prefers ZEECHAT_HOST, else the exe beside process.execPath", () => {
    const old = process.env.ZEECHAT_HOST;
    try {
      process.env.ZEECHAT_HOST = "C:\\x\\host.exe";
      expect(hostExePath()).toBe("C:\\x\\host.exe");
      // Always absolute (R19): a relative value is the user's own path from here, never a PATH search.
      process.env.ZEECHAT_HOST = "src-tauri\\target\\debug\\zeechat-host.exe";
      expect(hostExePath()).toBe(path.resolve("src-tauri\\target\\debug\\zeechat-host.exe"));
      delete process.env.ZEECHAT_HOST;
      expect(hostExePath()).toBe(path.join(path.dirname(process.execPath), "zeechat-host.exe"));
    } finally {
      if (old === undefined) delete process.env.ZEECHAT_HOST;
      else process.env.ZEECHAT_HOST = old;
    }
  });
});
