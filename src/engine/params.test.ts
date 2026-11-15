import {
  canThink,
  cleanParams,
  contextLimitFor,
  contextWindowFor,
  effectiveThink,
  mergeParams,
  normalizeThink,
  reasoningBudgetSupported,
  rejectedEffortLevels,
  requestParams,
  resolveParams,
  supportedParams,
  thinkLevelsFor,
} from "./params";
import { DEFAULT_SETTINGS, mergeSettings } from "./settingsDefaults";
import type { ModelInfo, ProviderConfig, Settings } from "./types";

const settings = (patch: Partial<Settings["generation"]> = {}): Settings => {
  const s = structuredClone(DEFAULT_SETTINGS);
  s.generation = { ...s.generation, ...patch };
  return s;
};

test("precedence: preset < global < per model < per chat", () => {
  const model: ModelInfo = { id: "llama3.1:8b", params: { topP: 0.5, seed: 7 } };
  const out = resolveParams({
    modelId: model.id,
    model,
    settings: settings({ temperature: 0.9, maxTokens: 100 }),
    chat: { seed: 42, stop: ["###"] },
  });
  // preset (Llama 3: t0.6 p0.9) is overridden by global temperature and model topP; chat wins on seed
  expect(out).toEqual({ temperature: 0.9, topP: 0.5, maxTokens: 100, seed: 42, stop: ["###"] });
});

test("app-only settings keys never leak into the params", () => {
  const out = resolveParams({ modelId: "unknown-model", settings: settings() });
  expect(out).toEqual({});
});

test("undefined in a later layer inherits; clearing a stored key falls back to the layer below", () => {
  expect(mergeParams({ temperature: 0.3 }, { temperature: undefined, topK: 5 })).toEqual({ temperature: 0.3, topK: 5 });
  // per-chat temperature set, then cleared with the usual "undefined clears" patch semantics
  let chat = mergeSettings({ temperature: 1.4 } as Record<string, unknown>, {});
  expect(resolveParams({ modelId: "gemma3:12b", settings: settings(), chat }).temperature).toBe(1.4);
  chat = mergeSettings(chat, { temperature: undefined });
  expect(resolveParams({ modelId: "gemma3:12b", settings: settings(), chat }).temperature).toBe(1.0); // preset again
});

test("presets apply by family and can be switched off", () => {
  expect(resolveParams({ modelId: "gemma3:27b", settings: settings() })).toEqual({ temperature: 1.0, topP: 0.95, topK: 64, minP: 0.01 });
  expect(resolveParams({ modelId: "gemma3:27b", settings: settings({ usePresets: false }) })).toEqual({});
});

test("hybrid thinking presets switch samplers when thinking is off", () => {
  const model: ModelInfo = { id: "qwen3:8b", reasoning: true };
  const on = resolveParams({ modelId: model.id, model, settings: settings() });
  expect(on).toMatchObject({ temperature: 0.6, topP: 0.95, think: true });
  const off = resolveParams({ modelId: model.id, model, settings: settings(), chat: { think: false } });
  expect(off).toMatchObject({ temperature: 0.7, topP: 0.8, think: false });
  // "Show reasoning" off is the default think for thinking models
  expect(resolveParams({ modelId: model.id, model, settings: settings({ streamReasoning: false }) })).toMatchObject({ temperature: 0.7, think: false });
});

test("effectiveThink: never for non-thinking models, explicit wins, default follows Show reasoning", () => {
  const s = settings();
  expect(effectiveThink("high", { id: "x", reasoning: false }, s)).toBeUndefined();
  expect(effectiveThink(undefined, { id: "x" }, s)).toBeUndefined();
  expect(effectiveThink("high", { id: "x" }, s)).toBe("high");
  expect(effectiveThink(undefined, { id: "x", reasoning: true }, s)).toBe(true);
});

test("context window is pinned: explicit, else min(model max, default)", () => {
  const s = settings();
  expect(contextWindowFor({}, { id: "a", contextLength: 131072 }, s)).toBe(8192);
  expect(contextWindowFor({}, { id: "a", contextLength: 4096 }, s)).toBe(4096);
  expect(contextWindowFor({}, undefined, s)).toBe(8192);
  expect(contextWindowFor({ numCtx: 32768 }, { id: "a", contextLength: 4096 }, s)).toBe(32768);
  expect(contextWindowFor({}, { id: "a", contextLength: 131072 }, settings({ defaultNumCtx: 16384 }))).toBe(16384);
  // same inputs → same value on every request (Ollama reloads the model when num_ctx changes)
  const m = { id: "a", contextLength: 40960 };
  expect(new Set([1, 2, 3].map(() => contextWindowFor(resolveParams({ modelId: "a", model: m, settings: s }), m, s))).size).toBe(1);
});

test("cleanParams drops empty values and returns undefined when nothing is left", () => {
  expect(cleanParams({ temperature: undefined, stop: [], keepAlive: "" })).toBeUndefined();
  expect(cleanParams({ topK: 0, stop: ["x"], seed: Number.NaN })).toEqual({ topK: 0, stop: ["x"] });
});

test("supportedParams: hosted APIs only see standard fields", () => {
  const generic = supportedParams("openai", "generic");
  expect(generic.has("topP")).toBe(true);
  expect(generic.has("topK")).toBe(false);
  expect(generic.has("keepAlive")).toBe(false);
  expect(supportedParams("openai", "lmstudio").has("minP")).toBe(true);
  expect(supportedParams("openai", "lmstudio").has("dryMultiplier")).toBe(false);
  expect(supportedParams("openai", "llamacpp").has("dryMultiplier")).toBe(true);
  expect(supportedParams("ollama").has("keepAlive")).toBe(true);
  expect(supportedParams("anthropic").has("seed")).toBe(false);
});

test("think levels and normalisation", () => {
  expect(thinkLevelsFor("ollama", undefined, { id: "gpt-oss", thinkLevels: ["low", "high"] }, "gpt-oss")).toEqual(["low", "high"]);
  expect(thinkLevelsFor("ollama", undefined, { id: "qwen3", reasoning: true }, "qwen3")).toEqual([]);
  expect(thinkLevelsFor("openai", "generic", undefined, "o3-mini")).toEqual(["low", "medium", "high"]);
  expect(thinkLevelsFor("openai", "generic", undefined, "gpt-4o")).toEqual([]);
  expect(canThink("openai", "generic", { id: "gpt-4o" }, "gpt-4o")).toBe(false);
  expect(canThink("openai", "llamacpp", { id: "qwen3" }, "qwen3")).toBe(true);
  expect(canThink("ollama", undefined, { id: "llama3", reasoning: false }, "llama3")).toBe(false);
  expect(normalizeThink("high", "ollama", { id: "qwen3", reasoning: true })).toBe(true);
  expect(normalizeThink("high", "openai", { id: "qwen3.8", thinkLevels: ["low", "medium", "xhigh"] })).toBe(true);
  expect(rejectedEffortLevels("Jinja Exception: Unexpected reasoning effort high. Supported types are xhigh (default), medium, and low.")).toEqual(["low", "medium", "xhigh"]);
  expect(rejectedEffortLevels("Invalid reasoning effort 'max'. Supported values: 'low', 'high'")).toEqual(["low", "high"]);
  expect(rejectedEffortLevels("HTTP 500: out of memory")).toBeUndefined();
  expect(normalizeThink("xhigh", "openai", { id: "qwen3.8", thinkLevels: ["low", "medium", "xhigh"] })).toBe("xhigh");
  expect(normalizeThink("high", "ollama", { id: "gpt-oss", thinkLevels: ["low", "high"] })).toBe("high");
  expect(normalizeThink("high", "openai", undefined)).toBe("high");
});

test("reasoning budget: Gemini natively, local servers that can end or continue a thinking model", () => {
  expect(reasoningBudgetSupported("gemini", undefined, { id: "gemini-2.5-flash" }, "gemini-2.5-flash")).toBe(true);
  expect(reasoningBudgetSupported("openai", "llamaswap", { id: "qwen3" }, "qwen3")).toBe(true);
  expect(reasoningBudgetSupported("openai", "lmstudio", { id: "qwen3", reasoning: true }, "qwen3")).toBe(true);
  expect(reasoningBudgetSupported("ollama", undefined, { id: "qwen3", reasoning: true }, "qwen3")).toBe(true);
  // a model that can't think, a hosted OpenAI-compatible API (can't be ended or continued), Anthropic (thinking not wired up)
  expect(reasoningBudgetSupported("ollama", undefined, { id: "llama3", reasoning: false }, "llama3")).toBe(false);
  expect(reasoningBudgetSupported("openai", "generic", undefined, "o3-mini")).toBe(false);
  expect(reasoningBudgetSupported("anthropic", undefined, { id: "claude" }, "claude")).toBe(false);
});

test("a per-model reasoning budget reaches the request", () => {
  const p: ProviderConfig = { id: "p", kind: "openai", flavor: "llamaswap", name: "S", baseUrl: "http://x/v1", hasApiKey: false, enabled: true, models: [{ id: "q", params: { reasoningBudget: 2000 } }] };
  expect(requestParams(p, "q", settings()).reasoningBudget).toBe(2000);
});

test("requestParams carries resolved params, pinned numCtx and reasoning", () => {
  const cfg: ProviderConfig = {
    id: "p",
    kind: "ollama",
    name: "Ollama",
    baseUrl: "http://localhost:11434",
    hasApiKey: false,
    enabled: true,
    models: [{ id: "qwen3:8b", reasoning: true, contextLength: 40960, params: { keepAlive: "30m" } }],
  };
  expect(requestParams(cfg, "qwen3:8b", settings(), { params: { think: "high" } })).toEqual({
    temperature: 0.6,
    topP: 0.95,
    topK: 20,
    minP: 0,
    keepAlive: "30m",
    numCtx: 8192,
    reasoning: true, // qwen3 on Ollama has no named levels
  });
});

test("contextLimitFor: explicit numCtx, requested window for Ollama/LM Studio, server n_ctx for llama.cpp, reported limit for hosted", () => {
  const s = DEFAULT_SETTINGS;
  const big: ModelInfo = { id: "m", contextLength: 131072 };
  const prov = (kind: ProviderConfig["kind"], flavor?: ProviderConfig["flavor"], models: ModelInfo[] = [big]) => ({ kind, flavor, models });
  expect(contextLimitFor(prov("ollama"), "m", s)).toBe(8192);
  expect(contextLimitFor(prov("ollama"), "m", s, { params: { numCtx: 32768 } })).toBe(32768);
  expect(contextLimitFor(prov("openai", "lmstudio"), "m", s)).toBe(8192);
  expect(contextLimitFor(prov("openai", "llamacpp", [{ id: "m", contextLength: 16384 }]), "m", s)).toBe(16384);
  expect(contextLimitFor(prov("openai", "llamacpp", []), "m", s)).toBe(8192);
  expect(contextLimitFor(prov("openai", "generic"), "m", s)).toBe(131072);
  expect(contextLimitFor(prov("anthropic", undefined, [{ id: "m" }]), "m", s)).toBeUndefined();
  expect(contextLimitFor(prov("openai", undefined, []), "m", s)).toBeUndefined();
});

test("Ollama Cloud is hosted: the model's reported window, not the local default, and no num_ctx sent", () => {
  const s = DEFAULT_SETTINGS;
  const cloud = { kind: "ollama" as const, baseUrl: "https://ollama.com", models: [{ id: "glm", contextLength: 1048576 }] };
  expect(contextLimitFor(cloud, "glm", s)).toBe(1048576);
  expect(contextLimitFor({ ...cloud, models: [{ id: "glm" }] }, "glm", s)).toBeUndefined();
  expect(contextLimitFor(cloud, "glm", s, { params: { numCtx: 32768 } })).toBe(32768);
  // A local Ollama keeps the requested window.
  expect(contextLimitFor({ ...cloud, baseUrl: "http://localhost:11434" }, "glm", s)).toBe(8192);

  const cfg: ProviderConfig = { id: "c", name: "Ollama Cloud", hasApiKey: true, enabled: true, ...cloud };
  expect(requestParams(cfg, "glm", s).numCtx).toBeUndefined();
  expect(requestParams(cfg, "glm", s, { params: { numCtx: 32768 } }).numCtx).toBe(32768);
});
