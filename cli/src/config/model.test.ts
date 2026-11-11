import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { normalizeSettings } from "../../../src/engine/settingsDefaults";
import type { ProviderConfig } from "../../../src/engine/types";
import type { LoadedConfig } from "./load";
import { ANTHROPIC_AGENT_MAX_TOKENS, agentConvParams, pickModel, smallContextWarning } from "./model";
import { CliState } from "./state";

const prov = (id: string, name: string, models: string[], extra: Partial<ProviderConfig> = {}): ProviderConfig => ({
  id,
  kind: "openai",
  name,
  baseUrl: "https://x",
  hasApiKey: true,
  enabled: true,
  models: models.map((m) => ({ id: m })),
  ...extra,
});

function config(settings: Record<string, unknown> = {}): LoadedConfig {
  return {
    settings: normalizeSettings(settings),
    providers: [{ cfg: prov("p1", "First", ["m1", "m2"]) }, { cfg: prov("p2", "OpenRouter", ["openai/gpt-x", "m3"]) }],
  };
}

let tmp: string;
beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), "zc-model-"));
});
afterEach(async () => {
  await fs.rm(tmp, { recursive: true, force: true });
});

const emptyState = () => new CliState(tmp);

describe("pickModel", () => {
  it("--model by provider name (any case) or id wins", async () => {
    const state = emptyState();
    await state.setLastModel({ providerId: "p1", modelId: "m2" });
    expect(pickModel(config(), state, "openrouter/openai/gpt-x")).toEqual({ providerId: "p2", modelId: "openai/gpt-x" });
    expect(pickModel(config(), state, "p2/m3")).toEqual({ providerId: "p2", modelId: "m3" });
  });

  it("--model with an unknown name returns undefined", () => {
    expect(pickModel(config(), emptyState(), "Nope/m1")).toBeUndefined();
    expect(pickModel(config(), emptyState(), "First/unknown")).toBeUndefined();
    expect(pickModel(config(), emptyState(), "m1")).toBeUndefined();
  });

  it("then the last model used in the terminal, if still present", async () => {
    const state = emptyState();
    await state.setLastModel({ providerId: "p2", modelId: "m3" });
    expect(pickModel(config({ defaultProviderId: "p1", defaultModelId: "m2" }), state)).toEqual({ providerId: "p2", modelId: "m3" });
    await state.setLastModel({ providerId: "p2", modelId: "gone" });
    expect(pickModel(config({ defaultProviderId: "p1", defaultModelId: "m2" }), state)).toEqual({ providerId: "p1", modelId: "m2" });
  });

  it("then the desktop default, then the first enabled model", () => {
    expect(pickModel(config({ defaultProviderId: "p1", defaultModelId: "m2" }), emptyState())).toEqual({ providerId: "p1", modelId: "m2" });
    expect(pickModel(config({ defaultProviderId: "zz", defaultModelId: "m2" }), emptyState())).toEqual({ providerId: "p1", modelId: "m1" });
    expect(pickModel(config(), emptyState())).toEqual({ providerId: "p1", modelId: "m1" });
    expect(pickModel({ settings: normalizeSettings({}), providers: [] }, emptyState())).toBeUndefined();
  });

  it("settings model beats last-used", async () => {
    const state = emptyState();
    await state.setLastModel({ providerId: "p2", modelId: "m3" });
    const cfg = { ...config({ defaultProviderId: "p1", defaultModelId: "m2" }), settingsModel: { name: "first/m1", source: "G:/x.json" } };
    const notices: string[] = [];
    expect(pickModel(cfg, state, undefined, (n) => notices.push(n))).toEqual({ providerId: "p1", modelId: "m1" });
    expect(notices).toEqual([]);
    // --model still wins over it
    expect(pickModel(cfg, state, "p2/m3")).toEqual({ providerId: "p2", modelId: "m3" });
  });

  it("a settings provider is matched by its settings key as well as its display name", () => {
    const base = config();
    const cfg: LoadedConfig = {
      ...base,
      providers: [...base.providers, { cfg: prov("settings:lc", "My llama", ["local"]), origin: "settings" }],
      settingsModel: { name: "lc/local", source: "G:/x.json" },
    };
    expect(pickModel(cfg, emptyState())).toEqual({ providerId: "settings:lc", modelId: "local" });
    expect(pickModel({ ...cfg, settingsModel: { name: "my llama/local", source: "G:/x.json" } }, emptyState())).toEqual({ providerId: "settings:lc", modelId: "local" });
    expect(pickModel(cfg, emptyState(), "LC/local")).toEqual({ providerId: "settings:lc", modelId: "local" });
  });

  it("a settings model that isn't available falls through with one notice", async () => {
    const state = emptyState();
    await state.setLastModel({ providerId: "p2", modelId: "m3" });
    const cfg = { ...config(), settingsModel: { name: "Dropped/y", source: "G:/repo/zeechat-terminal-settings.json" } };
    const notices: string[] = [];
    expect(pickModel(cfg, state, undefined, (n) => notices.push(n))).toEqual({ providerId: "p2", modelId: "m3" });
    expect(notices).toEqual(['Model "Dropped/y" from G:/repo/zeechat-terminal-settings.json isn\'t available; using OpenRouter/m3.']);
  });

  it("the last model persists in state.json", async () => {
    const state = emptyState();
    await state.setLastModel({ providerId: "p2", modelId: "m3" });
    const again = new CliState(tmp);
    await again.load();
    expect(again.lastModel).toEqual({ providerId: "p2", modelId: "m3" });
    const raw = JSON.parse(await fs.readFile(path.join(tmp, "cli", "state.json"), "utf8"));
    expect(raw).toEqual({ lastModel: { providerId: "p2", modelId: "m3" } });
  });
});

describe("agentConvParams", () => {
  const settings = normalizeSettings({});
  it("Ollama Cloud uses the model's maximum context", () => {
    const cloud = prov("c", "Cloud", [], { kind: "ollama", baseUrl: "https://ollama.com", models: [{ id: "gpt-oss:120b", contextLength: 131072 }] });
    expect(agentConvParams(cloud, "gpt-oss:120b", settings)).toEqual({ numCtx: 131072 });
    expect(agentConvParams({ ...cloud, models: [{ id: "gpt-oss:120b" }] }, "gpt-oss:120b", settings)).toBeUndefined();
  });

  it("Anthropic models get room for thinking unless max tokens is set in the desktop app", () => {
    const claude = prov("a", "Claude", [], { kind: "anthropic", baseUrl: "https://api.anthropic.com", models: [{ id: "claude-sonnet-5-5" }] });
    expect(agentConvParams(claude, "claude-sonnet-5-5", settings)).toEqual({ maxTokens: ANTHROPIC_AGENT_MAX_TOKENS });
    const set = { ...claude, models: [{ id: "claude-sonnet-5-5", params: { maxTokens: 4000 } }] };
    expect(agentConvParams(set, "claude-sonnet-5-5", settings)).toBeUndefined();
  });

  it("local Ollama keeps the desktop's window", () => {
    const local = prov("l", "Local", [], { kind: "ollama", baseUrl: "http://localhost:11434", models: [{ id: "qwen", contextLength: 131072 }] });
    expect(agentConvParams(local, "qwen", settings)).toBeUndefined();
  });
});

describe("smallContextWarning", () => {
  it("warns only for a small local window", () => {
    expect(smallContextWarning(8192, true)).toBe(
      "This model's context window is 8,192 tokens, which is small for agent work. Raise it in ZeeChat → Settings → General → Default context length.",
    );
    expect(smallContextWarning(8192, false)).toBeUndefined();
    expect(smallContextWarning(32768, true)).toBeUndefined();
    expect(smallContextWarning(undefined, true)).toBeUndefined();
  });
});
