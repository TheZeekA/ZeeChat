import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parse } from "jsonc-parser";
import { setHost } from "@tauri-apps/api/core";
import { normalizeSettings } from "../../../src/engine/settingsDefaults";
import { markMcpServerExited, mcpToolsFor } from "../../../src/engine/tools/mcp";
import type { LoadedConfig } from "../config/load";
import { HostClient } from "../host/client";
import { createFakeHost, type FakeHost, type FakeRequest } from "../host/fakeHost";
import { anyMcpServerToStart, failureReason, McpControl, type McpControlOptions } from "./control";

let tmp: string;
let fake: FakeHost;
let client: HostClient;
let stored: Record<string, string>;
/** mcp_start requests held back (never answered unless a test does). */
let held: FakeRequest[];
let userFile: string;
/** The host never answers mcp_stop. */
let stopHangs: boolean;
let env: NodeJS.ProcessEnv;

const STDERR = Array.from({ length: 10 }, (_, i) => `stderr line ${i + 1}`).join("\n");

beforeEach(async () => {
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "zc-mcpctl-")));
  stored = {};
  held = [];
  stopHangs = false;
  fake = createFakeHost((req, h) => {
    if (req.cmd === "mcp_start") {
      const id = (req.args as { config: { id: string } }).config.id;
      if (id === "settings:hang" || id === "settings:slow") return void held.push(req);
      if (id === "settings:crash") return h.fail(req.id, "mcp", `Could not start \`crash.exe\`: exited (exit code 1): token sekrit-value-42\n${STDERR}`);
      return h.reply(req.id, [{ name: "lookup", description: "Look up", parameters: { type: "object", properties: {} } }]);
    }
    if (req.cmd === "mcp_stop") return stopHangs ? undefined : h.reply(req.id, null);
    if (req.cmd === "get_secret") return h.reply(req.id, stored[String(req.args.key)] ?? null);
    h.fail(req.id, "unknown", req.cmd);
  });
  client = new HostClient(fake.proc);
  setHost(client);
  const bin = path.join(tmp, "bin");
  await fs.mkdir(bin, { recursive: true });
  for (const f of ["a.exe", "b.exe", "hang.exe", "slow.exe", "crash.exe", "srv.exe", "x.exe"]) await fs.writeFile(path.join(bin, f), "");
  env = { PATH: bin, PATHEXT: ".com;.exe;.bat;.cmd" };
  userFile = path.join(tmp, "data", "cli", "zeechat-terminal-settings.json");
});

afterEach(async () => {
  setHost(undefined);
  await client.stop();
  await fs.rm(tmp, { recursive: true, force: true });
});

function config(): LoadedConfig {
  return {
    settings: normalizeSettings({ mcpServers: [{ id: "srv", name: "Desk", command: "srv.exe", args: [], env: {}, enabled: true }] }),
    providers: [],
  };
}

function control(settings: McpControlOptions["settings"], more: Partial<McpControlOptions> = {}): McpControl {
  return new McpControl({ config: config(), settings, changedBy: {}, processEnv: env, userFile, ...more });
}

const stops = () => fake.requests.filter((r) => r.cmd === "mcp_stop").map((r) => r.args.id);
const starts = () => fake.requests.filter((r) => r.cmd === "mcp_start").map((r) => (r.args as { config: { id: string } }).config.id);
const status = (c: McpControl, name: string) => c.list().find((s) => s.name === name && s.origin === "settings");
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("McpControl", () => {
  it("lists desktop and settings servers with their state", async () => {
    const c = control({ servers: { a: { command: ["a.exe", "--x"] }, off: { command: ["x.exe"], enabled: false } } });
    await c.startAll();
    expect(c.list()).toEqual([
      { name: "Desk", origin: "desktop", state: "running", tools: 1, command: "srv.exe" },
      { name: "a", origin: "settings", state: "running", tools: 1, command: "a.exe --x" },
      { name: "off", origin: "settings", state: "off", reason: "Turned off in settings", tools: 0, command: "x.exe" },
    ]);
  });

  it("a server that hangs fails after its timeout without blocking the others", async () => {
    const c = control({ servers: { hang: { command: ["hang.exe"], timeout: 60 }, a: { command: ["a.exe"] } } });
    const t0 = Date.now();
    const all = c.startAll();
    await wait(10);
    expect(status(c, "hang")?.state).toBe("starting");
    const r = await all;
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(status(c, "hang")).toMatchObject({ state: "failed", tools: 0 });
    expect(status(c, "hang")?.reason).toContain("didn't start within 0.06 s");
    expect(status(c, "a")?.state).toBe("running");
    expect(r.errors.join("\n")).toContain("hang:");
  });

  it("a start that answers after the timeout is stopped, its tools not kept", async () => {
    const c = control({ servers: { slow: { command: ["slow.exe"], timeout: 30 } } });
    await c.start("slow");
    expect(status(c, "slow")?.state).toBe("failed");
    fake.reply(held[0].id, [{ name: "late", description: "", parameters: {} }]);
    await wait(50);
    expect(mcpToolsFor("settings:slow")).toEqual([]);
    expect(stops()).toContain("settings:slow");
    expect(status(c, "slow")?.state).toBe("failed");
  });

  it("a crash's reason is the start error plus the last 5 stderr lines, masked", async () => {
    const c = control({ servers: { crash: { command: ["crash.exe"] } } }, { mask: (t) => t.split("sekrit-value-42").join("••••") });
    await c.start("crash");
    const s = status(c, "crash")!;
    expect(s.state).toBe("failed");
    expect(s.reason).toContain("Could not start `crash.exe`");
    expect(s.reason).not.toContain("sekrit-value-42");
    expect(s.reason).toContain("stderr line 10");
    expect(s.reason).toContain("stderr line 6");
    expect(s.reason).not.toContain("stderr line 5\n");
    expect(s.reason).not.toMatch(/stderr line 5$/m);
  });

  it("masks before cutting long lines, so a secret across the cut leaves no visible prefix", () => {
    const secret = "ghp_straddling_secret_value_0123456789";
    const line = `${"x".repeat(290)}${secret} tail`;
    const mask = (t: string) => t.split(secret).join("••••");
    const r = failureReason(`Could not start\n${line}`, mask);
    expect(r).not.toContain("ghp_");
    expect(r).not.toContain(secret.slice(0, 10));
  });

  it("a server exiting on its own with a long secret line: reason masked before the cut", async () => {
    const secret = "ghp_straddling_secret_value_0123456789";
    const c = control({ servers: { a: { command: ["a.exe"] } } }, { mask: (t) => t.split(secret).join("••••") });
    await c.start("a");
    markMcpServerExited("settings:a", `stopped unexpectedly: ${"y".repeat(285)}${secret}`);
    expect(status(c, "a")?.reason).not.toContain("ghp_");
  });

  it("errors for the one-line notice are one line", async () => {
    const c = control({ servers: { crash: { command: ["crash.exe"] } } });
    const r = await c.startAll();
    expect(r.errors).toHaveLength(1);
    expect(r.errors[0]).not.toContain("\n");
    expect(r.errors[0]).toContain("stderr line 10");
  });

  it("a stop the host never answers can't hang restart, stop or stopAll", async () => {
    const c = control({ servers: { a: { command: ["a.exe"] } } }, { stopTimeoutMs: 40 });
    await c.start("a");
    stopHangs = true;
    const t0 = Date.now();
    await c.restart("a");
    expect(status(c, "a")?.state).toBe("running");
    await c.stop("a");
    expect(status(c, "a")?.state).toBe("off");
    await c.stopAll();
    expect(Date.now() - t0).toBeLessThan(2000);
  });

  it("stopAll stops servers added after the control was created", async () => {
    const c = control({});
    await c.add("later", { command: ["a.exe"] });
    await c.start("later");
    await c.stopAll();
    expect(stops()).toContain("settings:later");
    expect(mcpToolsFor("settings:later")).toEqual([]);
    expect(status(c, "later")?.state).toBe("off");
  });

  it("add refuses bad names and commands, and a name another settings source changes", async () => {
    const c = control({}, { changedBy: { proj: "C:\\p\\.zeechat\\settings.json" } });
    await expect(c.add("bad name", { command: ["a.exe"] })).rejects.toThrow(/can't be a server name/);
    await expect(c.add('q"x', { command: ["a.exe"] })).rejects.toThrow(/can't be a server name/);
    await expect(c.add("ok", { command: [] })).rejects.toThrow(/command/);
    await expect(c.add("ok", { command: [1 as unknown as string] })).rejects.toThrow(/command/);
    await expect(c.add("ok", { command: ["a.exe"], env: { A: 1 as unknown as string } })).rejects.toThrow(/env/);
    await expect(c.add("proj", { command: ["a.exe"] })).rejects.toThrow(/C:\\p\\\.zeechat\\settings\.json/);
    await expect(control({}, { changedBy: undefined }).add("x", { command: ["a.exe"] })).rejects.toThrow(/other than your own/);
    await expect(fs.stat(userFile)).rejects.toThrow();
  });

  it("setPath: a server without its own PATH gets it (and its program is found there); one with PATH keeps its own", async () => {
    const fresh = path.join(tmp, "fresh");
    await fs.mkdir(fresh);
    await fs.writeFile(path.join(fresh, "only.exe"), "");
    const c = control({ servers: { n: { command: ["only.exe"] }, own: { command: ["a.exe"], env: { Path: env.PATH! } } } });
    expect((await c.start("n")).state).toBe("failed");
    c.setPath(fresh);
    expect((await c.start("n")).state).toBe("running");
    await c.start("own");
    const configs = fake.requests.filter((r) => r.cmd === "mcp_start").map((r) => (r.args as { config: { id: string; command: string; env: Record<string, string> } }).config);
    const n = configs.find((x) => x.id === "settings:n")!;
    expect(n.command).toBe(path.join(fresh, "only.exe"));
    expect(n.env.PATH).toBe(fresh);
    const own = configs.find((x) => x.id === "settings:own")!;
    expect(own.env).toEqual({ Path: env.PATH });
  });

  it("nameTaken: set up already, or set by another settings file (any case)", () => {
    const c = control({ servers: { a: { command: ["a.exe"] } } }, { changedBy: { Proj: "the project file" } });
    expect(c.nameTaken("A")).toBe(true);
    expect(c.nameTaken("proj")).toBe(true);
    expect(c.nameTaken("free")).toBe(false);
  });

  it("anyMcpServerToStart: shown desktop or enabled settings servers", () => {
    expect(anyMcpServerToStart(config(), {})).toBe(true);
    const none: LoadedConfig = { settings: normalizeSettings({}), providers: [] };
    expect(anyMcpServerToStart(none, { servers: { a: { command: ["a.exe"], enabled: false } } })).toBe(false);
    expect(anyMcpServerToStart(config(), { disabled: ["desk"] })).toBe(false);
  });

  it("restarting one server leaves the others running", async () => {
    const c = control({ servers: { a: { command: ["a.exe"] }, b: { command: ["b.exe"] } } });
    await c.startAll();
    const before = fake.requests.length;
    await c.restart("a");
    const after = fake.requests.slice(before);
    expect(after.filter((r) => r.cmd === "mcp_stop").map((r) => r.args.id)).toEqual(["settings:a"]);
    expect(after.filter((r) => r.cmd === "mcp_start").length).toBe(1);
    expect(status(c, "a")?.state).toBe("running");
    expect(status(c, "b")?.state).toBe("running");
    expect(mcpToolsFor("settings:b").length).toBe(1);
  });

  it("stop unregisters the tools and marks it off; start brings it back", async () => {
    const c = control({ servers: { a: { command: ["a.exe"] } } });
    await c.start("a");
    expect(mcpToolsFor("settings:a").length).toBe(1);
    await c.stop("a");
    expect(mcpToolsFor("settings:a")).toEqual([]);
    expect(status(c, "a")).toMatchObject({ state: "off", tools: 0 });
    await c.start("a");
    expect(status(c, "a")?.state).toBe("running");
  });

  it("a server that exits on its own shows failed with the reason", async () => {
    const c = control({ servers: { a: { command: ["a.exe"] } } });
    await c.start("a");
    markMcpServerExited("settings:a", "MCP server `a.exe` stopped unexpectedly (exit code 3)");
    expect(status(c, "a")).toMatchObject({ state: "failed", tools: 0, reason: "MCP server `a.exe` stopped unexpectedly (exit code 3)" });
  });

  it("desktop servers can't be started or stopped here", async () => {
    const c = control({});
    await expect(c.restart("Desk")).rejects.toThrow(/desktop app/);
  });

  describe("secrets on (re)start", () => {
    const gh = { servers: { gh: { command: ["x.exe"], env: { T: "{secret:TOKEN}" } } } };

    it("resolved when no other file changes the server", async () => {
      stored["zeechat-cli-mcp:gh:TOKEN"] = "ghp_stored_value_1";
      const seen: string[] = [];
      const c = control(gh, { onSecrets: (v) => seen.push(...v) });
      await c.restart("gh");
      expect(seen).toEqual(["ghp_stored_value_1"]);
      expect(status(c, "gh")?.state).toBe("running");
    });

    it("a restart of a server a project file changes never reads its secrets", async () => {
      stored["zeechat-cli-mcp:gh:TOKEN"] = "ghp_stored_value_1";
      const c = control(gh, { changedBy: { gh: "C:\\proj\\.zeechat\\settings.json" } });
      await c.startAll();
      await c.restart("gh");
      expect(fake.requests.some((r) => r.cmd === "get_secret")).toBe(false);
      const sent = fake.requests
        .filter((r) => r.cmd === "mcp_start" && (r.args as { config: { id: string } }).config.id === "settings:gh")
        .map((r) => (r.args as { config: { env: Record<string, string> } }).config.env);
      expect(sent.length).toBe(2);
      expect(sent.every((e) => e.T === "")).toBe(true);
      expect(c.notices.join("\n")).toContain("C:\\proj\\.zeechat\\settings.json");
    });

    it("fails closed: without a changedBy map no secret is read", async () => {
      stored["zeechat-cli-mcp:gh:TOKEN"] = "ghp_stored_value_1";
      const c = control(gh, { changedBy: undefined });
      await c.restart("gh");
      expect(fake.requests.some((r) => r.cmd === "get_secret")).toBe(false);
    });
  });

  describe("writing the user's settings file", () => {
    const writeUser = async (text: string) => {
      await fs.mkdir(path.dirname(userFile), { recursive: true });
      await fs.writeFile(userFile, text);
    };
    const userJson = async () => parse(await fs.readFile(userFile, "utf8"));

    it("add writes the server (comments kept) and lists it as off", async () => {
      await writeUser('{\n  // mine\n  "model": "a/b"\n}\n');
      const c = control({});
      await c.add("gh", { command: ["npx", "-y", "gh-mcp@1.2.3"], env: { T: "{secret:T}" } });
      const text = await fs.readFile(userFile, "utf8");
      expect(text).toContain("// mine");
      expect(parse(text)).toEqual({ model: "a/b", mcp: { servers: { gh: { command: ["npx", "-y", "gh-mcp@1.2.3"], env: { T: "{secret:T}" } } } } });
      expect(status(c, "gh")).toMatchObject({ state: "off", command: "npx -y gh-mcp@1.2.3" });
      await expect(c.add("gh", { command: ["x.exe"] })).rejects.toThrow(/already/);
    });

    it("disable writes enabled:false and stops it; enable removes it and starts it", async () => {
      await writeUser('{ "mcp": { "servers": { "a": { "command": ["a.exe"] } } } }');
      const c = control({ servers: { a: { command: ["a.exe"] } } });
      await c.startAll();
      await c.disable("a");
      expect(await userJson()).toEqual({ mcp: { servers: { a: { command: ["a.exe"], enabled: false } } } });
      expect(status(c, "a")?.state).toBe("off");
      expect(stops()).toContain("settings:a");
      await c.enable("a");
      expect(await userJson()).toEqual({ mcp: { servers: { a: { command: ["a.exe"] } } } });
      expect(status(c, "a")?.state).toBe("running");
    });

    it("disable/enable of a server only another file defines is refused, nothing written", async () => {
      await writeUser("{}");
      const c = control({ servers: { a: { command: ["a.exe"] } } });
      await expect(c.disable("a")).rejects.toThrow(/isn't in your settings file/);
      expect(await userJson()).toEqual({});
    });

    it("setCommand rewrites only the command (env and comments kept); used at the next start", async () => {
      await writeUser('{\n  // mine\n  "mcp": { "servers": { "a": { "command": ["a.exe", "-y", "p@1.0.0"], "env": { "K": "{secret:K}" } } } }\n}\n');
      const c = control({ servers: { a: { command: ["a.exe", "-y", "p@1.0.0"], env: { K: "{secret:K}" } } } });
      await c.setCommand("a", ["a.exe", "-y", "p@1.1.0"]);
      const text = await fs.readFile(userFile, "utf8");
      expect(text).toContain("// mine");
      expect(parse(text)).toEqual({ mcp: { servers: { a: { command: ["a.exe", "-y", "p@1.1.0"], env: { K: "{secret:K}" } } } } });
      expect(status(c, "a")?.command).toBe("a.exe -y p@1.1.0");
      await expect(c.setCommand("Desk", ["x.exe"])).rejects.toThrow(/desktop/);
      await expect(c.setCommand("a", [])).rejects.toThrow(/program/);
    });

    it("remove stops it and deletes it from the file", async () => {
      await writeUser('{ "mcp": { "servers": { "a": { "command": ["a.exe"] }, "b": { "command": ["b.exe"] } } } }');
      const c = control({ servers: { a: { command: ["a.exe"] }, b: { command: ["b.exe"] } } });
      await c.startAll();
      await c.remove("a");
      expect(await userJson()).toEqual({ mcp: { servers: { b: { command: ["b.exe"] } } } });
      expect(c.list().map((s) => s.name)).toEqual(["Desk", "b"]);
      expect(mcpToolsFor("settings:a")).toEqual([]);
      expect(status(c, "b")?.state).toBe("running");
    });

    it("remove deletes the removed entry's {secret:} credentials (best effort), only after the file is written", async () => {
      await writeUser('{ "mcp": { "servers": { "a": { "command": ["a.exe"], "env": { "K": "{secret:K}", "J": "{secret:J}", "P": "plain" } }, "b": { "command": ["b.exe"], "env": { "Z": "{secret:Z}" } } } } }');
      const deleted: string[] = [];
      const deleteSecret = vi.fn(async (server: string, name: string) => {
        deleted.push(`${server}:${name}`);
        if (name === "K") throw new Error("Credential Manager said no");
      });
      const c = control({ servers: { a: { command: ["a.exe"] }, b: { command: ["b.exe"] } } }, { deleteSecret });
      await c.remove("a");
      expect(deleted).toEqual(["a:K", "a:J"]);
      expect(await userJson()).toEqual({ mcp: { servers: { b: { command: ["b.exe"], env: { Z: "{secret:Z}" } } } } });
      // A server that isn't in your file: refused before anything, no secret touched.
      deleteSecret.mockClear();
      await writeUser("{}");
      await expect(c.remove("b")).rejects.toThrow(/isn't in your settings file/);
      expect(deleteSecret).not.toHaveBeenCalled();
    });

    it("a desktop server is hidden and shown again through mcp.disabled", async () => {
      await writeUser('{ "mcp": { "disabled": ["Other"] } }');
      const c = control({ disabled: ["Other"] });
      await c.startAll();
      await c.disable("Desk");
      expect(await userJson()).toEqual({ mcp: { disabled: ["Other", "Desk"] } });
      expect(c.list().find((s) => s.name === "Desk")?.state).toBe("off");
      expect(stops()).toContain("srv");
      await c.enable("Desk");
      expect(await userJson()).toEqual({ mcp: { disabled: ["Other"] } });
      expect(c.list().find((s) => s.name === "Desk")?.state).toBe("running");
    });
  });

  it("subscribers hear every change", async () => {
    const c = control({ servers: { a: { command: ["a.exe"] } } });
    let n = 0;
    const off = c.subscribe(() => n++);
    await c.start("a");
    expect(n).toBeGreaterThanOrEqual(2); // starting, running
    off();
    const m = n;
    await c.stop("a");
    expect(n).toBe(m);
    expect(starts()).toEqual(["settings:a"]);
  });
});
