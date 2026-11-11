import { afterEach, describe, expect, it } from "vitest";
import { setHost } from "@tauri-apps/api/core";
import { HostClient } from "../host/client";
import { createFakeHost, type FakeHost, type FakeRequest } from "../host/fakeHost";
import { loadConfig } from "./load";
import type { SettingsOrigins } from "./settingsProviders";

let client: HostClient | undefined;

afterEach(async () => {
  setHost(undefined);
  await client?.stop();
  client = undefined;
});

const READ_COMMANDS = new Set(["list_providers", "get_settings", "get_secret", "app_data_dir"]);

const providers = [
  {
    id: "a",
    kind: "anthropic",
    name: "Anthropic",
    baseUrl: "https://api.anthropic.com",
    hasApiKey: true,
    enabled: true,
    models: [{ id: "claude-x", tools: true }],
    headers: { "x-extra": "" },
  },
  { id: "o", kind: "ollama", name: "Ollama", baseUrl: "http://localhost:11434", hasApiKey: false, enabled: true, models: [{ id: "qwen" }] },
  { id: "off", kind: "openai", name: "Off", baseUrl: "https://x", hasApiKey: true, enabled: false, models: [{ id: "m" }] },
];

const secrets: Record<string, string> = {
  "provider:a": "sk-key-a",
  "provider-headers:a": JSON.stringify({ "x-extra": "header-secret" }),
  "provider:off": "sk-off",
};

function start(): FakeHost {
  const fake = createFakeHost((req: FakeRequest, h) => {
    if (req.cmd === "list_providers") return h.reply(req.id, providers);
    if (req.cmd === "get_settings") return h.reply(req.id, { defaultProviderId: "a", defaultModelId: "claude-x" });
    if (req.cmd === "get_secret") return h.reply(req.id, secrets[String(req.args.key)] ?? null);
    h.fail(req.id, "unknown", `unexpected ${req.cmd}`);
  });
  client = new HostClient(fake.proc);
  setHost(client);
  return fake;
}

describe("loadConfig", () => {
  it("reads providers, keys and header values without writing", async () => {
    const fake = start();
    const cfg = await loadConfig();
    for (const r of fake.requests) expect(READ_COMMANDS.has(r.cmd), r.cmd).toBe(true);
    const a = cfg.providers.find((p) => p.cfg.id === "a")!;
    expect(a.apiKey).toBe("sk-key-a");
    expect(a.cfg.headers).toEqual({ "x-extra": "header-secret" });
    const o = cfg.providers.find((p) => p.cfg.id === "o")!;
    expect(o.apiKey).toBeUndefined();
    // normalised settings: defaults filled in
    expect(cfg.settings.defaultProviderId).toBe("a");
    expect(cfg.settings.tools.webSearch.enabled).toBe(true);
    expect(cfg.settings.generation.defaultNumCtx).toBe(8192);
  });

  it("unreadable or malformed secrets become warnings that never contain their content", async () => {
    const fake = createFakeHost((req, h) => {
      if (req.cmd === "list_providers") return h.reply(req.id, providers);
      if (req.cmd === "get_settings") return h.reply(req.id, {});
      if (req.cmd === "get_secret" && req.args.key === "provider-headers:a") return h.reply(req.id, "{not json sk-header-leak");
      if (req.cmd === "get_secret" && req.args.key === "provider:o") return h.fail(req.id, "io", "vault says sk-vault-leak");
      if (req.cmd === "get_secret") return h.reply(req.id, secrets[String(req.args.key)] ?? null);
      h.fail(req.id, "unknown", req.cmd);
    });
    client = new HostClient(fake.proc);
    setHost(client);
    const cfg = await loadConfig();
    expect(cfg.providers.map((p) => p.cfg.id)).toEqual(["a", "o"]);
    expect(cfg.providers[0].cfg.headers).toEqual({ "x-extra": "" });
    expect(cfg.warnings).toEqual([
      "The extra header values saved for Anthropic are unreadable; they are left out.",
      "Couldn't read the API key for Ollama from Credential Manager.",
    ]);
    expect(JSON.stringify(cfg)).not.toMatch(/leak/);
  });

  it("no warnings when everything reads", async () => {
    start();
    expect((await loadConfig()).warnings).toEqual([]);
  });

  it("skips disabled providers", async () => {
    const fake = start();
    const cfg = await loadConfig();
    expect(cfg.providers.map((p) => p.cfg.id)).toEqual(["a", "o"]);
    // never even reads the disabled provider's key
    expect(fake.requests.some((r) => r.cmd === "get_secret" && String(r.args.key).endsWith(":off"))).toBe(false);
  });

  const origins = (raw: Record<string, string> = {}): SettingsOrigins => ({
    sourceOf: () => "G:/proj/zeechat-terminal-settings.json",
    rawOf: (p) => (p[0] === "providers" && p[2] === "api_key" ? raw[p[1]] : undefined),
    secrets: new Set(Object.values(raw)),
  });

  it("desktop providers and all their models are kept when settings add providers", async () => {
    start();
    const before = await loadConfig();
    const cfg = await loadConfig(
      {
        model: "Extra/x1",
        providers: {
          Extra: { kind: "openai-compatible", base_url: "http://box/v1", api_key: "sk-extra", models: ["x1", { id: "x2", tools: false }] },
          // A settings provider with a desktop provider's name hides nothing.
          Anthropic: { kind: "anthropic", models: ["other"] },
        },
      },
      origins({ Extra: "{env:EXTRA_KEY}" }),
    );
    const desktop = cfg.providers.filter((p) => p.origin === "desktop");
    expect(desktop.map((p) => p.cfg)).toEqual(before.providers.map((p) => p.cfg));
    expect(desktop.map((p) => p.apiKey)).toEqual(before.providers.map((p) => p.apiKey));
    expect(cfg.providers.map((p) => [p.cfg.id, p.origin])).toEqual([
      ["a", "desktop"],
      ["o", "desktop"],
      ["settings:Extra", "settings"],
      ["settings:Anthropic", "settings"],
    ]);
    expect(cfg.providers[2].apiKey).toBe("sk-extra");
    expect(cfg.providers[2].cfg.models).toEqual([
      { id: "x1", tools: true },
      { id: "x2", tools: false },
    ]);
    expect(cfg.settingsModel).toEqual({ name: "Extra/x1", source: "G:/proj/zeechat-terminal-settings.json" });
    expect(cfg.warnings).toEqual([]);
  });

  it("disabled_providers hides only the named desktop provider", async () => {
    const fake = start();
    const cfg = await loadConfig({ disabled_providers: ["ANTHROPIC"], providers: { S: { kind: "ollama", models: ["s"] } } }, origins());
    expect(cfg.providers.map((p) => p.cfg.id)).toEqual(["o", "settings:S"]);
    expect(cfg.providers[0].cfg.models).toEqual([{ id: "qwen" }]);
    // the hidden provider's key is never read
    expect(fake.requests.some((r) => r.cmd === "get_secret" && String(r.args.key).endsWith(":a"))).toBe(false);
    // by id too
    expect((await loadConfig({ disabled_providers: ["o"] }, origins())).providers.map((p) => p.cfg.id)).toEqual(["a"]);
  });

  it("settings-provider warnings are masked", async () => {
    start();
    const cfg = await loadConfig({ providers: { "sk-leaky-name": { kind: "openai-compatible", models: ["m"] } } }, origins({ Other: "sk-leaky-name" }));
    expect(cfg.warnings).toHaveLength(1);
    expect(cfg.warnings[0]).not.toContain("sk-leaky-name");
    expect(cfg.warnings[0]).toContain("••••");
  });
});
