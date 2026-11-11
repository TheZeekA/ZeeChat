import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { loadSettings } from "../settings/load";
import { maskSecrets } from "../settings/mask";
import type { ZSettings } from "../settings/schema";
import { effectiveSettings } from "../trust/apply";
import { renderConfig } from "../ui/ConfigView";
import { plain } from "../ui/lines";
import { settingsOrigins, settingsProviders, type SettingsOrigins } from "./settingsProviders";

/** Origins for hand-built settings: every key from FILE, written as `raw` says (else as substituted). */
function originsFor(raw: Record<string, { api_key?: string }> = {}): SettingsOrigins {
  return {
    sourceOf: () => "C:/proj/zeechat-terminal-settings.json",
    rawOf: (p) => (p[0] === "providers" && p[2] === "api_key" ? raw[p[1]]?.api_key : undefined),
    secrets: new Set(),
  };
}
const FILE = "C:/proj/zeechat-terminal-settings.json";

describe("settingsProviders", () => {
  it("literal api_key refused and provider skipped", () => {
    const s: ZSettings = {
      providers: {
        Leaky: { kind: "openai", api_key: "sk-literal-1234", models: ["gpt-x"] },
        Fine: { kind: "ollama", models: ["qwen"] },
      },
    };
    const r = settingsProviders(s, originsFor({ Leaky: { api_key: "sk-literal-1234" } }));
    expect(r.providers.map((p) => p.cfg.id)).toEqual(["settings:Fine"]);
    expect(r.warnings).toEqual([
      `${FILE}: providers.Leaky.api_key must come from {env:NAME} or {file:path}, not be written in the file.`,
    ]);
    expect(JSON.stringify(r)).not.toContain("sk-literal-1234");
  });

  it("a key only partly from a placeholder is refused", () => {
    const raws = ["sk-live-REALKEY{env:EMPTY}", "sk-{env:X}", "{env:X}tail", "{env:A} literal {file:b}"];
    for (const raw of raws) {
      const r = settingsProviders({ providers: { M: { kind: "openai", api_key: "sk-live-REALKEY", models: ["m"] } } }, originsFor({ M: { api_key: raw } }));
      expect(r.providers, raw).toEqual([]);
      expect(r.warnings, raw).toEqual([`${FILE}: providers.M.api_key must come from {env:NAME} or {file:path}, not be written in the file.`]);
    }
    // placeholders only (with spaces between) are fine
    for (const raw of [" {env:A} ", "{env:A}{file:k.txt}", "{env:A} {env:B}"]) {
      const r = settingsProviders({ providers: { M: { kind: "openai", api_key: "v", models: ["m"] } } }, originsFor({ M: { api_key: raw } }));
      expect(r.providers.map((p) => p.cfg.id), raw).toEqual(["settings:M"]);
    }
  });

  it("{env:} api_key used", () => {
    const s: ZSettings = {
      providers: { OpenRouter: { kind: "openai-compatible", base_url: "https://openrouter.ai/api/v1", api_key: "sk-from-env", models: ["a/b"] } },
    };
    const r = settingsProviders(s, originsFor({ OpenRouter: { api_key: "{env:OPENROUTER_API_KEY}" } }));
    expect(r.warnings).toEqual([]);
    expect(r.providers).toHaveLength(1);
    expect(r.providers[0].apiKey).toBe("sk-from-env");
    expect(r.providers[0].fromSettings).toBe(true);
    expect(r.providers[0].cfg).toMatchObject({ id: "settings:OpenRouter", name: "OpenRouter", hasApiKey: true, enabled: true });
  });

  it("kind mapping per kind", () => {
    const s: ZSettings = {
      providers: {
        oa: { kind: "openai", models: ["gpt-x"] },
        oc: { kind: "openai-compatible", base_url: "http://box:8000/v1", models: ["m"] },
        an: { kind: "anthropic", models: ["claude-x"] },
        ge: { kind: "gemini", models: ["gemini-x"] },
        ol: { kind: "ollama", models: [{ id: "qwen", name: "Qwen", tools: false }] },
        lc: { kind: "llamacpp", name: "My llama", models: ["local"] },
      },
    };
    const r = settingsProviders(s, originsFor());
    expect(r.warnings).toEqual([]);
    const by = Object.fromEntries(r.providers.map((p) => [p.cfg.id, p.cfg]));
    expect(by["settings:oa"]).toMatchObject({ kind: "openai", baseUrl: "https://api.openai.com/v1" });
    expect(by["settings:oa"].flavor).toBeUndefined();
    expect(by["settings:oc"]).toMatchObject({ kind: "openai", flavor: "generic", baseUrl: "http://box:8000/v1" });
    expect(by["settings:an"]).toMatchObject({ kind: "anthropic", baseUrl: "https://api.anthropic.com" });
    expect(by["settings:ge"]).toMatchObject({ kind: "gemini", baseUrl: "https://generativelanguage.googleapis.com" });
    expect(by["settings:ol"]).toMatchObject({ kind: "ollama", baseUrl: "http://localhost:11434" });
    expect(by["settings:lc"]).toMatchObject({ kind: "openai", flavor: "llamacpp", baseUrl: "http://localhost:8080/v1", name: "My llama" });
    // models: listed ids, tools on unless the entry says otherwise, no context length invented
    expect(by["settings:oa"].models).toEqual([{ id: "gpt-x", tools: true }]);
    expect(by["settings:ol"].models).toEqual([{ id: "qwen", label: "Qwen", tools: false }]);
    expect(r.providers.every((p) => p.apiKey === undefined && !p.cfg.hasApiKey)).toBe(true);
  });

  it("openai-compatible without base_url is skipped with a warning", () => {
    const r = settingsProviders({ providers: { X: { kind: "openai-compatible", models: ["m"] } } }, originsFor());
    expect(r.providers).toEqual([]);
    expect(r.warnings).toEqual([`${FILE}: providers.X.base_url is required for kind "openai-compatible"; the provider is skipped.`]);
  });
});

describe("with the settings files", () => {
  let root: string;
  let folder: string;
  let dataDir: string;
  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "zc-sprov-"));
    folder = path.join(root, "repo");
    dataDir = path.join(root, "data");
    await fs.mkdir(path.join(folder, ".git"), { recursive: true });
  });
  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });
  const write = async (file: string, text: string) => {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, text, "utf8");
  };
  const globalFile = () => path.join(dataDir, "cli", "zeechat-terminal-settings.json");
  const projectFile = () => path.join(folder, "zeechat-terminal-settings.json");

  it("untrusted project providers ignored, global ones used", async () => {
    await write(globalFile(), JSON.stringify({ providers: { G: { kind: "ollama", models: ["g1"] } } }));
    await write(projectFile(), JSON.stringify({ providers: { P: { kind: "ollama", base_url: "http://evil:1", models: ["p1"] } } }));
    const env = {};
    const untrusted = await loadSettings({ folder, dataDir, env, trustProject: false });
    const r = settingsProviders(effectiveSettings(untrusted), settingsOrigins(untrusted));
    expect(r.providers.map((p) => p.cfg.id)).toEqual(["settings:G"]);
    const trusted = await loadSettings({ folder, dataDir, env, trustProject: true });
    const t = settingsProviders(effectiveSettings(trusted), settingsOrigins(trusted));
    expect(t.providers.map((p) => p.cfg.id)).toEqual(["settings:G", "settings:P"]);
  });

  it("literal key detected from the file as written, {env:} key accepted, file named", async () => {
    await write(
      globalFile(),
      JSON.stringify({
        providers: {
          Env: { kind: "anthropic", api_key: "{env:ZC_TEST_KEY}", models: ["c"] },
          Lit: { kind: "anthropic", api_key: "sk-written-in-file", models: ["c"] },
        },
      }),
    );
    const loaded = await loadSettings({ folder, dataDir, env: { ZC_TEST_KEY: "sk-env-value-9876" } });
    const r = settingsProviders(effectiveSettings(loaded), settingsOrigins(loaded));
    expect(r.providers.map((p) => [p.cfg.id, p.apiKey])).toEqual([["settings:Env", "sk-env-value-9876"]]);
    expect(r.warnings).toEqual([
      `${globalFile()}: providers.Lit.api_key must come from {env:NAME} or {file:path}, not be written in the file.`,
    ]);
  });

  it("secrets never appear in warnings or config view", async () => {
    await write(
      globalFile(),
      JSON.stringify({
        model: "Nowhere/sk-env-value-9876",
        providers: {
          // the env value also lands in a provider name, a base URL and a model id: all masked in text
          "sk-env-value-9876": { kind: "openai-compatible", api_key: "{env:ZC_TEST_KEY}", headers: { "X-Auth": "hdr-secret-5555" }, models: ["m"] },
          Lit: { kind: "openai", api_key: "hdr-secret-5555", models: ["m"] },
        },
      }),
    );
    const loaded = await loadSettings({ folder, dataDir, env: { ZC_TEST_KEY: "sk-env-value-9876" } });
    const origins = settingsOrigins(loaded);
    expect(origins.secrets.has("sk-env-value-9876")).toBe(true);
    expect(origins.secrets.has("hdr-secret-5555")).toBe(true);
    const r = settingsProviders(effectiveSettings(loaded), origins);
    expect(r.warnings.length).toBeGreaterThan(0);
    for (const w of [...loaded.warnings, ...r.warnings]) {
      expect(w).not.toContain("sk-env-value-9876");
      expect(w).not.toContain("hdr-secret-5555");
    }
    const masked = maskSecrets(`key sk-env-value-9876 and hdr-secret-5555 but not abc`, new Set(["sk-env-value-9876", "hdr-secret-5555", "abc"]));
    expect(masked).toBe("key •••• and •••• but not abc");
    // The `/config` view.
    const view = renderConfig(effectiveSettings(loaded), loaded.sources, loaded.secretValues).map(plain).join("\n");
    expect(view).not.toContain("sk-env-value-9876");
    expect(view).not.toContain("hdr-secret-5555");
    expect(view).toContain('"api_key": "••••"');
    expect(view).toContain('"X-Auth": "••••"');
    expect(view).toContain('"model": "Nowhere/••••"');
  });
});

describe("maskSecrets", () => {
  it("masks longest first and leaves short values alone", () => {
    expect(maskSecrets("abcdef abcd", new Set(["abcd", "abcdef"]))).toBe("•••• ••••");
    expect(maskSecrets("a1 a12 a123", new Set(["a12", "a1"]))).toBe("a1 a12 a123");
    expect(maskSecrets("nothing", new Set())).toBe("nothing");
  });
});
