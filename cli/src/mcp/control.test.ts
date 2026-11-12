import { afterEach, beforeEach, describe, expect, it } from "vitest";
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
import { McpControl, type McpControlOptions } from "./control";

let tmp: string;
let fake: FakeHost;
let client: HostClient;
let stored: Record<string, string>;
/** mcp_start requests held back (never answered unless a test does). */
let held: FakeRequest[];
let userFile: string;
let env: NodeJS.ProcessEnv;

const STDERR = Array.from({ length: 10 }, (_, i) => `stderr line ${i + 1}`).join("\n");

beforeEach(async () => {
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "zc-mcpctl-")));
  stored = {};
  held = [];
  fake = createFakeHost((req, h) => {
    if (req.cmd === "mcp_start") {
      const id = (req.args as { config: { id: string } }).config.id;
      if (id === "settings:hang" || id === "settings:slow") return void held.push(req);
      if (id === "settings:crash") return h.fail(req.id, "mcp", `Could not start \`crash.exe\`: exited (exit code 1): token sekrit-value-42\n${STDERR}`);
      return h.reply(req.id, [{ name: "lookup", description: "Look up", parameters: { type: "object", properties: {} } }]);
    }
    if (req.cmd === "mcp_stop") return h.reply(req.id, null);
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
