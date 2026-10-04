import { beforeEach, describe, expect, it } from "vitest";
import { fakeHttpRoutes, jsonBody, type RoutedRequest } from "../test/routes";
import { DEFAULT_SETTINGS } from "./settingsDefaults";
import {
  __resetLlamaSwap,
  isLlamaSwapListing,
  llamaServerBase,
  modelPath,
  parseLaunchCmd,
  runningModels,
  splitCommand,
} from "./llamaswap";
import { __resetReasoningControl, buildOpenAIBody, detectFlavor, endReasoning, openaiAdapter, reasoningControlSupported } from "./providers/openai";
import { __resetTokenizeCache, canTokenize, exactCounter, primeTokenCounts } from "./tokenize";
import { __resetSlots, prepareSlot, saveSlot, slotCacheEnabled } from "./slots";
import { completionBackend, completionRequest } from "./notebook";
import { canThink, contextLimitFor, supportedParams, thinkLevelsFor } from "./params";
import { shouldPreload, warmUp } from "./models/warmup";
import { thinksUnasked } from "./title";
import type { ChatRequest, Message, ProviderConfig } from "./types";

const ROOT = "http://127.0.0.1:9931";
const swap: ProviderConfig = {
  id: "swap",
  kind: "openai",
  name: "llama-swap",
  baseUrl: `${ROOT}/v1`,
  hasApiKey: false,
  enabled: true,
  models: [],
  flavor: "llamaswap",
};

const CMD = [
  "C:\\llama\\bin\\llama-server.exe",
  "--port 6103",
  "--model C:\\models\\Qwen3.8-GSQ-Q4_K_M.gguf",
  "--alias qwen38-gsq",
  "--ctx-size 65536",
  "--n-gpu-layers 999",
  "--flash-attn on",
  "--cache-type-k q8_0",
  "--cache-type-v q8_0",
  "--jinja",
  "--reasoning-budget 8192",
].join("\n");

const LISTING = {
  object: "list",
  data: [
    { id: "gemma4-26b-a4b", object: "model", owned_by: "llama-swap", name: "Gemma 4 26B", meta: { llamaswap: { type: "model" } }, status: { value: "unloaded" } },
    { id: "qwen38-gsq", object: "model", owned_by: "llama-swap", name: "Qwen 3.8 GSQ", meta: { llamaswap: { type: "model" }, n_ctx: 65536 }, status: { value: "loaded" } },
  ],
};

/** A llama-swap with `running` = model → state; upstream passthrough answers like llama-server. */
function serveSwap(opts: { running?: Record<string, string>; listing?: unknown } = {}) {
  const running = opts.running ?? { "qwen38-gsq": "ready" };
  return fakeHttpRoutes((r) => {
    const path = r.url.replace(ROOT, "");
    if (path === "/v1/models" || path === "/models") return jsonBody(opts.listing ?? LISTING);
    if (path === "/running") return jsonBody({ running: Object.entries(running).map(([model, state]) => ({ model, state, cmd: CMD, proxy: "http://127.0.0.1:6103", ttl: 0 })) });
    if (path === "/props") return { status: 404, body: '{"src":"llama-swap","error":{"message":"no model id could be identified"}}' };
    const up = /^\/upstream\/([^/]+)(\/.*)$/.exec(path);
    if (up) {
      const [, , rest] = up;
      if (rest === "/props") return jsonBody({ default_generation_settings: { n_ctx: 32768 }, total_slots: 2, modalities: { vision: true } });
      if (rest === "/tokenize") return jsonBody({ tokens: (JSON.parse(r.body ?? "{}").content as string).split(" ").map((_, i) => i) });
      if (rest === "/slots") return jsonBody([{ id: 0 }, { id: 1 }]);
      if (rest.startsWith("/slots/")) return jsonBody({ ok: true });
      if (rest === "/health") return jsonBody({ status: "ok" });
      if (rest === "/v1/chat/completions/control") return jsonBody({ success: true });
    }
    return undefined;
  });
}

const upstreamCalls = (reqs: RoutedRequest[]) => reqs.filter((r) => r.url.includes("/upstream/"));

beforeEach(() => {
  __resetLlamaSwap();
  __resetTokenizeCache();
  __resetSlots();
  __resetReasoningControl();
});

describe("detection", () => {
  it("recognises a llama-swap listing by meta.llamaswap or owned_by", () => {
    expect(isLlamaSwapListing(LISTING)).toBe(true);
    expect(isLlamaSwapListing({ data: [{ id: "x", owned_by: "llama-swap" }] })).toBe(true);
    expect(isLlamaSwapListing({ data: [{ id: "x", owned_by: "llamacpp" }] })).toBe(false);
    expect(isLlamaSwapListing({ models: [] })).toBe(false);
    expect(isLlamaSwapListing(undefined)).toBe(false);
  });

  it("detectFlavor answers llamaswap from the listing alone (never probes /props, never loads a model)", async () => {
    const reqs = serveSwap();
    expect(await detectFlavor({ ...swap, flavor: "generic" })).toBe("llamaswap");
    expect(reqs.map((r) => `${r.method} ${r.url}`)).toEqual([`GET ${ROOT}/v1/models`]);
  });
});

describe("launch command", () => {
  it("parses llama-server flags from a newline-separated cmd", () => {
    const l = parseLaunchCmd(CMD);
    expect(l).toMatchObject({ port: 6103, modelFile: "Qwen3.8-GSQ-Q4_K_M.gguf", ctxSize: 65536, cacheTypeK: "q8_0", cacheTypeV: "q8_0", gpuLayers: "999" });
    expect(l.flags).toContainEqual(["--jinja", ""]);
    expect(l.flags).toContainEqual(["--reasoning-budget", "8192"]);
    expect(l.flags[0]).toEqual(["--port", "6103"]);
  });

  it("handles short flags, quotes, = values and negative numbers", () => {
    expect(splitCommand(`llama-server -m "C:\\My Models\\a.gguf" -c 8192`)).toEqual(["llama-server", "-m", "C:\\My Models\\a.gguf", "-c", "8192"]);
    const l = parseLaunchCmd(`llama-server -m '/m/x-Q8_0.gguf' -c 4096 -ngl -1 -ctk q4_0 --ctx-size=16384 -np 4 -fa`);
    expect(l).toMatchObject({ modelFile: "x-Q8_0.gguf", ctxSize: 16384, gpuLayers: "-1", cacheTypeK: "q4_0", parallel: 4 });
    expect(l.flags).toContainEqual(["-fa", ""]);
  });

  it("keeps / in model ids as path separators", () => {
    expect(modelPath("org/model q")).toBe("org/model%20q");
  });
});

describe("running models and upstream routing", () => {
  it("caches /running for a few seconds; fresh skips the cache", async () => {
    const reqs = serveSwap();
    expect((await runningModels(swap))?.get("qwen38-gsq")?.state).toBe("ready");
    await runningModels(swap);
    expect(reqs.filter((r) => r.url.endsWith("/running"))).toHaveLength(1);
    await runningModels(swap, undefined, { fresh: true });
    expect(reqs.filter((r) => r.url.endsWith("/running"))).toHaveLength(2);
  });

  it("routes to the upstream only for a ready model, never an unloaded or starting one", async () => {
    serveSwap({ running: { "qwen38-gsq": "ready", other: "starting" } });
    expect(await llamaServerBase(swap, undefined, "qwen38-gsq")).toBe(`${ROOT}/upstream/qwen38-gsq`);
    expect(await llamaServerBase(swap, undefined, "gemma4-26b-a4b")).toBeUndefined();
    expect(await llamaServerBase(swap, undefined, "other")).toBeUndefined();
    expect(await llamaServerBase({ ...swap, flavor: "llamacpp", baseUrl: "http://localhost:8080/v1" }, undefined, "x")).toBe("http://localhost:8080");
    expect(await llamaServerBase({ ...swap, flavor: "generic" }, undefined, "x")).toBeUndefined();
  });

  it("an unreachable /running means nothing is routed", async () => {
    fakeHttpRoutes(() => ({ status: 502, body: "bad gateway" }));
    expect(await llamaServerBase(swap, undefined, "qwen38-gsq")).toBeUndefined();
  });
});

describe("listModels", () => {
  it("uses name as label, n_ctx from the listing, --ctx-size of the running process as fallback, vision from the ready model's props", async () => {
    const listing = { data: [LISTING.data[0], { ...LISTING.data[1], meta: { llamaswap: { type: "model" } } }] };
    const reqs = serveSwap({ listing });
    const models = await openaiAdapter.listModels(swap);
    expect(models).toEqual([
      { id: "gemma4-26b-a4b", label: "Gemma 4 26B", vision: false, tools: true },
      { id: "qwen38-gsq", label: "Qwen 3.8 GSQ", vision: true, tools: true, contextLength: 65536 },
    ]);
    // only the running model's upstream was asked
    expect(upstreamCalls(reqs).map((r) => r.url)).toEqual([`${ROOT}/upstream/qwen38-gsq/props`]);
  });

  it("listing n_ctx wins; unloaded models get no upstream request at all", async () => {
    const reqs = serveSwap({ running: {} });
    const models = await openaiAdapter.listModels(swap);
    expect(models.find((m) => m.id === "qwen38-gsq")?.contextLength).toBe(65536);
    expect(models.find((m) => m.id === "gemma4-26b-a4b")?.contextLength).toBeUndefined();
    expect(upstreamCalls(reqs)).toEqual([]);
  });
});

describe("chat requests", () => {
  const req: ChatRequest = {
    model: "qwen38-gsq",
    stream: true,
    messages: [{ id: "u", conversationId: "c", role: "user", createdAt: 1, parts: [{ type: "text", text: "hi" }] }],
    topK: 20,
    minP: 0.05,
    repeatPenalty: 1.1,
    dryMultiplier: 0.8,
    xtcProbability: 0.5,
    topNSigma: 1,
    reasoning: "high",
    prefill: "Sure",
    logprobs: true,
  };

  it("gets the llama.cpp body extras (llama-swap forwards the body untouched)", () => {
    const body = buildOpenAIBody(req, "llamaswap");
    expect(body).toMatchObject({
      top_k: 20,
      min_p: 0.05,
      repeat_penalty: 1.1,
      dry_multiplier: 0.8,
      xtc_probability: 0.5,
      top_n_sigma: 1,
      cache_prompt: true,
      return_progress: true,
      reasoning_control: true,
      reasoning_effort: "high",
      chat_template_kwargs: { enable_thinking: true, reasoning_effort: "high" },
      logprobs: true,
    });
    expect((body.messages as Array<{ role: string; content: unknown }>).at(-1)).toEqual({ role: "assistant", content: "Sure" });
    expect(buildOpenAIBody(req, "generic").top_k).toBeUndefined();
  });

  it("shares llama.cpp's params, think levels, side-request thinking-off and context limit", () => {
    expect(supportedParams("openai", "llamaswap")).toEqual(supportedParams("openai", "llamacpp"));
    expect(thinkLevelsFor("openai", "llamaswap", undefined, "qwen")).toEqual(["low", "medium", "high"]);
    expect(canThink("openai", "llamaswap", undefined, "qwen")).toBe(true);
    expect(thinksUnasked(swap)).toBe(true);
    const cfg = { ...swap, models: [{ id: "qwen38-gsq", contextLength: 65536 }] };
    expect(contextLimitFor(cfg, "qwen38-gsq", DEFAULT_SETTINGS)).toBe(65536);
  });

  it("notebook raw completion goes to /completion with the model (llama-swap routes by it)", () => {
    expect(completionBackend(swap)).toBe("llamacpp");
    const r = completionRequest(swap, { model: "qwen38-gsq", prompt: "Once", params: { maxTokens: 10 } })!;
    expect(r.url).toBe(`${ROOT}/completion`);
    expect(r.body).toMatchObject({ model: "qwen38-gsq", prompt: "Once", n_predict: 10, cache_prompt: true });
  });
});

describe("helper endpoints through the upstream passthrough", () => {
  const msgs: Message[] = [{ id: "m1", conversationId: "c", role: "user", createdAt: 1, parts: [{ type: "text", text: "one two three" }] }];

  it("tokenize: exact counts while the model runs", async () => {
    const reqs = serveSwap();
    expect(canTokenize(swap, "qwen38-gsq")).toBe(true);
    expect(await primeTokenCounts(swap, undefined, "qwen38-gsq", msgs)).toBe(true);
    expect(upstreamCalls(reqs).map((r) => `${r.method} ${r.url}`)).toEqual([`POST ${ROOT}/upstream/qwen38-gsq/tokenize`]);
    expect(exactCounter(swap, "qwen38-gsq")(msgs[0])).toBeGreaterThan(3);
  });

  it("tokenize: an unloaded model is never asked (estimates instead)", async () => {
    const reqs = serveSwap();
    expect(await primeTokenCounts(swap, undefined, "gemma4-26b-a4b", msgs)).toBe(false);
    expect(upstreamCalls(reqs)).toEqual([]);
    expect(reqs.some((r) => r.url.endsWith("/tokenize"))).toBe(false);
  });

  it("slots: per-model slot through the upstream while running; none (and no request) while unloaded", async () => {
    expect(slotCacheEnabled(swap, { llamacppSlotCache: true })).toBe(true);
    let reqs = serveSwap();
    const slot = await prepareSlot(swap, undefined, "conv-1", "qwen38-gsq");
    expect(slot === 0 || slot === 1).toBe(true);
    expect(upstreamCalls(reqs).map((r) => r.url)).toContain(`${ROOT}/upstream/qwen38-gsq/slots`);
    expect(upstreamCalls(reqs).every((r) => r.url.startsWith(`${ROOT}/upstream/qwen38-gsq/`))).toBe(true);

    reqs = serveSwap();
    expect(await prepareSlot(swap, undefined, "conv-1", "gemma4-26b-a4b")).toBeUndefined();
    await saveSlot(swap, undefined, "conv-1", "gemma4-26b-a4b");
    expect(upstreamCalls(reqs)).toEqual([]);
  });

  it("slots: saving after the model was swapped out sends nothing", async () => {
    serveSwap();
    await prepareSlot(swap, undefined, "conv-1", "qwen38-gsq");
    __resetLlamaSwap();
    const reqs = serveSwap({ running: { "gemma4-26b-a4b": "ready" } });
    await saveSlot(swap, undefined, "conv-1", "qwen38-gsq");
    expect(upstreamCalls(reqs)).toEqual([]);
  });

  it("Answer now: the control endpoint through the upstream of a running model", async () => {
    let reqs = serveSwap();
    expect(reasoningControlSupported(swap, "qwen38-gsq")).toBe(true);
    expect(await endReasoning(swap, undefined, "chatcmpl-1", "qwen38-gsq")).toBe("ok");
    expect(upstreamCalls(reqs).map((r) => `${r.method} ${r.url}`)).toEqual([`POST ${ROOT}/upstream/qwen38-gsq/v1/chat/completions/control`]);
    reqs = serveSwap({ running: {} });
    expect(await endReasoning(swap, undefined, "chatcmpl-2", "qwen38-gsq")).toBe("unsupported");
    expect(upstreamCalls(reqs)).toEqual([]);
  });
});

describe("warm-up on select", () => {
  it("starts a llama-swap model through its upstream health endpoint", async () => {
    expect(shouldPreload(swap, {})).toBe(true);
    expect(shouldPreload(swap, { preloadOnSelect: false })).toBe(false);
    expect(shouldPreload({ ...swap, flavor: "llamacpp" }, {})).toBe(false);
    const reqs = serveSwap({ running: {} });
    expect(await warmUp(swap, "gemma4-26b-a4b", DEFAULT_SETTINGS)).toBe(true);
    expect(upstreamCalls(reqs).map((r) => `${r.method} ${r.url}`)).toEqual([`GET ${ROOT}/upstream/gemma4-26b-a4b/health`]);
  });

  it("does nothing for a model that is already running, or when switched off", async () => {
    const reqs = serveSwap();
    expect(await warmUp(swap, "qwen38-gsq", DEFAULT_SETTINGS)).toBe(true);
    expect(await warmUp(swap, "gemma4-26b-a4b", { ...DEFAULT_SETTINGS, preloadOnSelect: false })).toBe(false);
    expect(upstreamCalls(reqs)).toEqual([]);
  });
});
