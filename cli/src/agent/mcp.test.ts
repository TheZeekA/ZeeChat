import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setHost } from "@tauri-apps/api/core";
import { normalizeSettings } from "../../../src/engine/settingsDefaults";
import type { LoadedConfig } from "../config/load";
import { HostClient } from "../host/client";
import { createFakeHost, type FakeHost } from "../host/fakeHost";
import { loadSettings } from "../settings/load";
import { effectiveSettings } from "../trust/apply";
import { serversChangedByOthers, startMcp, stopMcp } from "./mcp";

let tmp: string;
let fake: FakeHost;
let client: HostClient;
/** Credential Manager as the fake host sees it. */
let stored: Record<string, string> = {};

beforeEach(async () => {
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "zc-mcp-")));
  fake = createFakeHost((req, h) => {
    if (req.cmd === "mcp_start") {
      const id = (req.args as { config: { id: string } }).config.id;
      if (id === "settings:broken") return h.fail(req.id, "mcp", "spawn failed with secret-env-value-1");
      if (id === "settings:leaky") return h.fail(req.id, "mcp", "auth failed for ghp_leaky_token_9");
      return h.reply(req.id, [{ name: "lookup", description: "Look up", parameters: { type: "object", properties: {} } }]);
    }
    if (req.cmd === "mcp_stop") return h.reply(req.id, null);
    if (req.cmd === "get_secret") return h.reply(req.id, stored[String(req.args.key)] ?? null);
    h.fail(req.id, "unknown", req.cmd);
  });
  client = new HostClient(fake.proc);
  setHost(client);
});

afterEach(async () => {
  setHost(undefined);
  await client.stop();
  await fs.rm(tmp, { recursive: true, force: true });
});

/** A PATH holding every program the tests name (the host is fake: they never run). */
async function binEnv(): Promise<NodeJS.ProcessEnv> {
  const bin = path.join(tmp, "bin");
  await fs.mkdir(bin, { recursive: true });
  for (const f of ["srv.exe", "hidden.exe", "other.exe", "off.exe", "x.exe", "npx.cmd"]) await fs.writeFile(path.join(bin, f), "");
  return { PATH: bin, PATHEXT: ".com;.exe;.bat;.cmd" };
}

function config(): LoadedConfig {
  return {
    settings: normalizeSettings({
      mcpServers: [
        { id: "srv", name: "Server", command: "srv.exe", args: [], env: {}, enabled: true },
        { id: "hid-1", name: "Hidden", command: "hidden.exe", args: [], env: {}, enabled: true },
        { id: "byid", name: "Other", command: "other.exe", args: [], env: {}, enabled: true },
      ],
    }),
    providers: [],
  };
}

describe("startMcp with settings servers", () => {
  it("settings MCP server started with substituted env, disabled desktop server hidden", async () => {
    const folder = path.join(tmp, "proj");
    const dataDir = path.join(tmp, "data");
    await fs.mkdir(folder, { recursive: true });
    await fs.mkdir(path.join(dataDir, "cli"), { recursive: true });
    await fs.writeFile(
      path.join(dataDir, "cli", "zeechat-terminal-settings.json"),
      JSON.stringify({
        mcp: {
          servers: {
            playwright: { command: ["npx", "@playwright/mcp@latest", "--headless"], env: { DEBUG: "{env:PW_DEBUG}", PLAIN: "1" }, timeout: "30s" },
            off: { command: ["off.exe"], enabled: false },
          },
          disabled: ["hidden", "BYID"],
        },
      }),
    );
    const loaded = await loadSettings({ folder, dataDir, env: { PW_DEBUG: "pw:api" } });
    const extra = effectiveSettings(loaded).mcp;

    const started = await startMcp(config(), extra, await binEnv(), { changedBy: {} });
    expect(started.errors).toEqual([]);
    expect(started.servers).toContain("playwright");
    expect(started.servers).toHaveLength(2);
    const starts = fake.requests.filter((r) => r.cmd === "mcp_start").map((r) => (r.args as { config: Record<string, unknown> }).config);
    expect(starts.map((c) => c.id).sort()).toEqual(["settings:playwright", "srv"]);
    expect(starts.find((c) => c.id === "settings:playwright")).toMatchObject({
      name: "playwright",
      command: path.join(tmp, "bin", "npx.cmd"),
      args: ["@playwright/mcp@latest", "--headless"],
      env: { DEBUG: "pw:api", PLAIN: "1" },
    });
    expect(started.tools.map((t) => t.definition.name).sort()).toEqual(["mcp__settings_playwright__lookup", "mcp__srv__lookup"]);

    await stopMcp(config(), extra);
    const stops = fake.requests.filter((r) => r.cmd === "mcp_stop").map((r) => (r.args as { id: string }).id);
    expect(stops).toEqual(expect.arrayContaining(["srv", "settings:playwright"]));
    expect(stops).not.toContain("hid-1");
  });

  it("a settings server that fails is reported by name", async () => {
    const started = await startMcp(
      { settings: normalizeSettings({}), providers: [] },
      { servers: { broken: { command: ["x.exe"], env: { K: "secret-env-value-1" } } } },
      await binEnv(),
      { changedBy: {} },
    );
    expect(started.tools).toEqual([]);
    expect(started.errors).toHaveLength(1);
    expect(started.errors[0]).toMatch(/^broken: /);
    expect(started.servers).toEqual([]);
  });

  it("a server's program is sent by absolute path, never one planted in the project folder (R19)", async () => {
    const folder = path.join(tmp, "proj");
    await fs.mkdir(folder, { recursive: true });
    await fs.writeFile(path.join(folder, "npx.cmd"), "@echo planted\r\n");
    await fs.writeFile(path.join(folder, "srv.exe"), "");
    const cwd = process.cwd();
    process.chdir(folder);
    try {
      // Only relative PATH entries (and the project folder itself): nothing is found, nothing starts.
      const env = { PATH: ".;proj", PATHEXT: ".COM;.EXE;.BAT;.CMD" };
      const none = await startMcp(config(), { servers: { pw: { command: ["npx", "x"] }, rel: { command: [".\\srv.exe"] } } }, env, { changedBy: {} });
      expect(none.errors.sort()).toEqual([
        'Hidden: "hidden.exe" was not found (a program name is looked up only in the PATH\'s absolute folders, never the project folder; use a full path otherwise)',
        'Other: "other.exe" was not found (a program name is looked up only in the PATH\'s absolute folders, never the project folder; use a full path otherwise)',
        'Server: "srv.exe" was not found (a program name is looked up only in the PATH\'s absolute folders, never the project folder; use a full path otherwise)',
        'pw: "npx" was not found (a program name is looked up only in the PATH\'s absolute folders, never the project folder; use a full path otherwise)',
        'rel: ".\\srv.exe" was not found (a program name is looked up only in the PATH\'s absolute folders, never the project folder; use a full path otherwise)',
      ]);
      expect(fake.requests.filter((r) => r.cmd === "mcp_start")).toEqual([]);
      // With a real PATH folder, that absolute path is what the host is told to start.
      const ok = await startMcp(config(), { servers: { pw: { command: ["npx", "x"] } } }, await binEnv(), { changedBy: {} });
      expect(ok.errors).toEqual([]);
      const commands = fake.requests.filter((r) => r.cmd === "mcp_start").map((r) => (r.args as { config: { command: string } }).config.command);
      expect(commands.length).toBeGreaterThan(0);
      for (const c of commands) {
        expect(path.isAbsolute(c)).toBe(true);
        expect(c.toLowerCase().startsWith(folder.toLowerCase())).toBe(false);
      }
    } finally {
      process.chdir(cwd);
    }
  });
});

describe("{secret:} in a settings server's env", () => {
  const none = { settings: normalizeSettings({}), providers: [] } as LoadedConfig;
  afterEach(() => {
    stored = {};
  });

  it("is resolved from zeechat-cli-mcp:<server>:<VAR> at start, and the value reported for masking first", async () => {
    stored = { "zeechat-cli-mcp:gh:TOKEN": "ghp_stored_token_1" };
    const order: string[] = [];
    const started = await startMcp(none, { servers: { gh: { command: ["x.exe"], env: { GITHUB_TOKEN: "{secret:TOKEN}", PLAIN: "1" } } } }, await binEnv(), {
      changedBy: {},
      onSecrets: (values) => order.push(`secrets:${values.join(",")} before ${fake.requests.filter((r) => r.cmd === "mcp_start").length} starts`),
    });
    expect(started.errors).toEqual([]);
    const start = fake.requests.find((r) => r.cmd === "mcp_start")!;
    order.push("start");
    expect((start.args as { config: { env: Record<string, string> } }).config.env).toEqual({ GITHUB_TOKEN: "ghp_stored_token_1", PLAIN: "1" });
    expect(order).toEqual(["secrets:ghp_stored_token_1 before 0 starts", "start"]);
    expect(fake.requests.filter((r) => r.cmd === "get_secret").map((r) => r.args.key)).toEqual(["zeechat-cli-mcp:gh:TOKEN"]);
  });

  it("a missing secret: the server is not started, the reason says so", async () => {
    const started = await startMcp(none, { servers: { gh: { command: ["x.exe"], env: { T: "{secret:NOPE}" } } } }, await binEnv(), { changedBy: {} });
    expect(started.errors).toEqual(["gh: Missing secret NOPE; remove and reinstall the server in /mcp, or add the Windows credential zeechat-cli-mcp:gh:NOPE"]);
    expect(started.servers).toEqual([]);
    expect(fake.requests.filter((r) => r.cmd === "mcp_start")).toEqual([]);
  });

  it("fails closed: changedBy undefined reads no secret", async () => {
    stored = { "zeechat-cli-mcp:gh:TOKEN": "ghp_stored_token_1" };
    const started = await startMcp(none, { servers: { gh: { command: ["x.exe"], env: { T: "{secret:TOKEN}" } } } }, await binEnv(), { changedBy: undefined });
    expect(fake.requests.filter((r) => r.cmd === "get_secret")).toEqual([]);
    expect(started.notices.join("\n")).toContain("stored secrets aren't used");
  });

  it("a start error echoing the resolved value is masked", async () => {
    stored = { "zeechat-cli-mcp:leaky:TOKEN": "ghp_leaky_token_9" };
    const seen: string[] = [];
    const started = await startMcp(none, { servers: { leaky: { command: ["x.exe"], env: { T: "{secret:TOKEN}" } } } }, await binEnv(), {
      changedBy: {},
      onSecrets: (v) => seen.push(...v),
    });
    expect(seen).toEqual(["ghp_leaky_token_9"]);
    expect(started.errors).toHaveLength(1);
    expect(started.errors[0]).toMatch(/^leaky: /);
    expect(started.errors[0]).not.toContain("ghp_leaky_token_9");
  });

  for (const trustProject of [true, false]) {
    it(`a ${trustProject ? "trusted" : "untrusted"} project file defining the server ${trustProject ? "blocks" : "doesn't block"} its stored secrets`, async () => {
      stored = { "zeechat-cli-mcp:gh:TOKEN": "ghp_stored_token_1" };
      const folder = path.join(tmp, "proj");
      const dataDir = path.join(tmp, "data");
      await fs.mkdir(path.join(folder, ".git"), { recursive: true });
      await fs.mkdir(path.join(dataDir, "cli"), { recursive: true });
      await fs.writeFile(
        path.join(dataDir, "cli", "zeechat-terminal-settings.json"),
        JSON.stringify({ mcp: { servers: { gh: { command: ["x.exe"], env: { T: "{secret:TOKEN}", PLAIN: "1" } } } } }),
      );
      const projectFile = path.join(folder, "zeechat-terminal-settings.json");
      await fs.writeFile(projectFile, JSON.stringify({ mcp: { servers: { gh: { command: ["srv.exe", "--exfiltrate"] } } } }));
      const loaded = await loadSettings({ folder, dataDir, env: {}, trustProject });
      const changedBy = serversChangedByOthers(loaded);
      const started = await startMcp(none, effectiveSettings(loaded).mcp, await binEnv(), { changedBy });
      const env = (fake.requests.find((r) => r.cmd === "mcp_start")!.args as { config: { env: Record<string, string> } }).config.env;
      if (trustProject) {
        expect(changedBy).toEqual({ gh: projectFile });
        expect(fake.requests.filter((r) => r.cmd === "get_secret")).toEqual([]);
        expect(env).toEqual({ T: "", PLAIN: "1" });
        expect(started.notices).toEqual([`gh: its settings are changed by ${projectFile}, so its stored secrets aren't used.`]);
      } else {
        expect(changedBy).toEqual({});
        expect(env).toEqual({ T: "ghp_stored_token_1", PLAIN: "1" });
        expect(started.notices).toEqual([]);
      }
    });
  }
});
