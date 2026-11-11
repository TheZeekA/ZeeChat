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
import { startMcp, stopMcp } from "./mcp";

let tmp: string;
let fake: FakeHost;
let client: HostClient;

beforeEach(async () => {
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "zc-mcp-")));
  fake = createFakeHost((req, h) => {
    if (req.cmd === "mcp_start") {
      const id = (req.args as { config: { id: string } }).config.id;
      if (id === "settings:broken") return h.fail(req.id, "mcp", "spawn failed with secret-env-value-1");
      return h.reply(req.id, [{ name: "lookup", description: "Look up", parameters: { type: "object", properties: {} } }]);
    }
    if (req.cmd === "mcp_stop") return h.reply(req.id, null);
    if (req.cmd === "get_secret") return h.reply(req.id, null);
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

    const started = await startMcp(config(), extra, await binEnv());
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
      const none = await startMcp(config(), { servers: { pw: { command: ["npx", "x"] }, rel: { command: [".\\srv.exe"] } } }, env);
      expect(none.errors.sort()).toEqual([
        'Hidden: "hidden.exe" was not found (a program name is looked up only in the PATH\'s absolute folders, never the project folder; use a full path otherwise)',
        'Other: "other.exe" was not found (a program name is looked up only in the PATH\'s absolute folders, never the project folder; use a full path otherwise)',
        'Server: "srv.exe" was not found (a program name is looked up only in the PATH\'s absolute folders, never the project folder; use a full path otherwise)',
        'pw: "npx" was not found (a program name is looked up only in the PATH\'s absolute folders, never the project folder; use a full path otherwise)',
        'rel: ".\\srv.exe" was not found (a program name is looked up only in the PATH\'s absolute folders, never the project folder; use a full path otherwise)',
      ]);
      expect(fake.requests.filter((r) => r.cmd === "mcp_start")).toEqual([]);
      // With a real PATH folder, that absolute path is what the host is told to start.
      const ok = await startMcp(config(), { servers: { pw: { command: ["npx", "x"] } } }, await binEnv());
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
