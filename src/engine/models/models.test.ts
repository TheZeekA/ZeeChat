import { beforeEach, describe, expect, it } from "vitest";
import { fakeHttpRoutes, type RoutedRequest } from "../../test/routes";
import type { ProviderConfig } from "../types";
import { createManager, isManagedProvider } from "./index";
import { formatParams, quantFromName, routerStatus } from "./llamacpp";
import { __clearShowCache, foldPull, ollamaManager } from "./ollama";
import type { PullProgress } from "./types";

type Req = RoutedRequest;
const serve = fakeHttpRoutes;

const json = (v: unknown) => ({ body: JSON.stringify(v) });
const bodyOf = (r: Req) => JSON.parse(r.body ?? "{}");

const provider = (over: Partial<ProviderConfig>): ProviderConfig => ({
  id: "p",
  kind: "ollama",
  name: "Local",
  baseUrl: "http://localhost:11434",
  hasApiKey: false,
  enabled: true,
  models: [],
  ...over,
});

beforeEach(() => __clearShowCache());

describe("isManagedProvider", () => {
  it("covers Ollama, llama.cpp, llama-swap and LM Studio only", () => {
    expect(isManagedProvider({ kind: "ollama" })).toBe(true);
    expect(isManagedProvider({ kind: "openai", flavor: "llamacpp" })).toBe(true);
    expect(isManagedProvider({ kind: "openai", flavor: "lmstudio" })).toBe(true);
    expect(isManagedProvider({ kind: "openai", flavor: "generic" })).toBe(false);
    expect(isManagedProvider({ kind: "anthropic" })).toBe(false);
    expect(isManagedProvider({ kind: "ollama", baseUrl: "https://ollama.com" })).toBe(false);
  });
});

describe("Ollama manager", () => {
  const m = ollamaManager({ baseUrl: "http://localhost:11434" });

  it("lists /api/tags merged with /api/ps", async () => {
    serve((r) => {
      if (r.url.endsWith("/api/tags"))
        return json({
          models: [
            { name: "qwen3:8b", size: 5.2e9, details: { parameter_size: "8.2B", quantization_level: "Q4_K_M", family: "qwen3" } },
            { name: "llama3.1:8b", size: 4.9e9, details: { parameter_size: "8.0B", quantization_level: "Q4_K_M", family: "llama" } },
          ],
        });
      if (r.url.endsWith("/api/ps"))
        return json({ models: [{ name: "qwen3:8b", size: 6e9, size_vram: 2.7e9, context_length: 8192, expires_at: "2026-10-04T18:30:00Z" }] });
    });
    const list = await m.list();
    expect(list.map((x) => x.id)).toEqual(["llama3.1:8b", "qwen3:8b"]);
    expect(list[0]).toMatchObject({ status: "unloaded", sizeBytes: 4.9e9, parameterSize: "8.0B", quantization: "Q4_K_M", family: "llama" });
    expect(list[1]).toMatchObject({ status: "loaded", loaded: { sizeBytes: 6e9, vramBytes: 2.7e9, contextLength: 8192, expiresAt: "2026-10-04T18:30:00Z" } });
  });

  it("still lists when /api/ps fails", async () => {
    serve((r) => (r.url.endsWith("/api/tags") ? json({ models: [{ name: "a" }] }) : undefined));
    expect(await m.list()).toEqual([{ id: "a", status: "unloaded" }]);
  });

  it("loads with keep_alive and the chat's num_ctx, unloads with keep_alive 0", async () => {
    const reqs = serve(() => json({ done: true }));
    await m.load!("qwen3:8b", { keepAlive: "-1", contextLength: 16384 });
    await m.load!("qwen3:8b");
    await m.unload!({ id: "qwen3:8b" });
    expect(reqs.map((r) => r.url)).toEqual(Array(3).fill("http://localhost:11434/api/generate"));
    expect(bodyOf(reqs[0])).toEqual({ model: "qwen3:8b", keep_alive: -1, options: { num_ctx: 16384 } });
    expect(bodyOf(reqs[1])).toEqual({ model: "qwen3:8b", keep_alive: "5m" });
    expect(bodyOf(reqs[2])).toEqual({ model: "qwen3:8b", keep_alive: 0 });
  });

  it("deletes with DELETE + body and copies", async () => {
    const reqs = serve(() => ({ body: "" }));
    await m.remove!("old:latest");
    await m.copy!("qwen3:8b", "my-qwen");
    expect(reqs[0]).toMatchObject({ method: "DELETE", url: "http://localhost:11434/api/delete" });
    expect(bodyOf(reqs[0])).toEqual({ model: "old:latest" });
    expect(reqs[1].url).toBe("http://localhost:11434/api/copy");
    expect(bodyOf(reqs[1])).toEqual({ source: "qwen3:8b", destination: "my-qwen" });
  });

  it("surfaces server errors", async () => {
    serve(() => ({ status: 404, body: '{"error":"model \'x\' not found"}' }));
    await expect(m.remove!("x")).rejects.toThrow("model 'x' not found");
  });

  it("streams pull progress summed over layers", async () => {
    const lines = [
      { status: "pulling manifest" },
      { status: "pulling aaa", digest: "sha256:aaa", total: 1000, completed: 0 },
      { status: "pulling aaa", digest: "sha256:aaa", total: 1000, completed: 600 },
      { status: "pulling bbb", digest: "sha256:bbb", total: 200, completed: 200 },
      { status: "verifying sha256 digest" },
      { status: "success" },
    ].map((l) => JSON.stringify(l) + "\n");
    // Split a line across chunks to exercise the NDJSON buffer.
    const all = lines.join("");
    const reqs = serve(() => ({ chunks: [all.slice(0, 50), all.slice(50)] }));
    const seen: PullProgress[] = [];
    await m.pull!("qwen3:8b", (p) => seen.push(p));
    expect(bodyOf(reqs[0])).toEqual({ model: "qwen3:8b", stream: true });
    expect(seen[0]).toEqual({ status: "pulling manifest" });
    expect(seen[2]).toEqual({ status: "pulling aaa", total: 1000, completed: 600 });
    expect(seen[3]).toEqual({ status: "pulling bbb", total: 1200, completed: 800 });
    expect(seen.at(-1)?.status).toBe("success");
  });

  it("rejects a pull that reports an error or ends early", async () => {
    serve(() => ({ body: '{"status":"pulling manifest"}\n{"error":"pull model manifest: file does not exist"}\n' }));
    await expect(m.pull!("nope", () => {})).rejects.toThrow("file does not exist");
    serve(() => ({ body: '{"status":"pulling manifest"}\n' }));
    await expect(m.pull!("nope", () => {})).rejects.toThrow(/ended/);
  });

  it("foldPull keeps the last completed count when a line omits it", () => {
    const layers = new Map<string, { total: number; completed: number }>();
    foldPull(layers, { status: "x", digest: "d", total: 10, completed: 4 });
    expect(foldPull(layers, { status: "x", digest: "d", total: 10 })).toEqual({ status: "x", total: 10, completed: 4 });
  });

  it("caches /api/show per model", async () => {
    const reqs = serve(() => json({ template: "{{ .Prompt }}", parameters: "stop <eot>", model_info: { "general.architecture": "llama" }, capabilities: ["completion"] }));
    const a = await m.show!("llama3.1:8b");
    await m.show!("llama3.1:8b");
    expect(reqs).toHaveLength(1);
    expect(a).toEqual({ template: "{{ .Prompt }}", parameters: "stop <eot>", modelInfo: { "general.architecture": "llama" }, capabilities: ["completion"] });
  });
});

describe("llama.cpp", () => {
  const cfg = provider({ kind: "openai", flavor: "llamacpp", baseUrl: "http://localhost:8080/v1" });

  it("detects router mode and loads/unloads", async () => {
    const reqs = serve((r) => {
      if (r.url === "http://localhost:8080/models")
        return json({
          data: [
            { id: "ggml-org/gemma-3-4b-it-GGUF:Q4_K_M", status: { value: "loaded" } },
            { id: "qwen3-8b", path: "C:/models/Qwen3-8B-Q8_0.gguf", status: { value: "unloaded", failed: true } },
            { id: "phi4", status: "loading" },
          ],
        });
      if (r.url.endsWith("/models/load") || r.url.endsWith("/models/unload")) return json({ success: true });
    });
    const m = (await createManager(cfg))!;
    expect(m.backend).toBe("llamacpp-router");
    const list = await m.list();
    expect(list.map((x) => [x.id, x.status, x.quantization])).toEqual([
      ["ggml-org/gemma-3-4b-it-GGUF:Q4_K_M", "loaded", "Q4_K_M"],
      ["qwen3-8b", "failed", "Q8_0"],
      ["phi4", "loading", undefined],
    ]);
    expect([...(await m.loaded()).keys()]).toEqual(["ggml-org/gemma-3-4b-it-GGUF:Q4_K_M"]);
    await m.load!("qwen3-8b");
    await m.unload!(list[0]);
    const posts = reqs.filter((r) => r.method === "POST");
    expect(posts.map((r) => [r.url, bodyOf(r)])).toEqual([
      ["http://localhost:8080/models/load", { model: "qwen3-8b" }],
      ["http://localhost:8080/models/unload", { model: "ggml-org/gemma-3-4b-it-GGUF:Q4_K_M" }],
    ]);
  });

  it("falls back to the single loaded model from /props with no actions", async () => {
    serve((r) => {
      if (r.url === "http://localhost:8080/models" || r.url === "http://localhost:8080/v1/models")
        return json({ data: [{ id: "model.gguf", meta: { size: 4.9e9, n_params: 8.03e9, n_ctx_train: 131072 } }] });
      if (r.url.endsWith("/props")) return json({ model_path: "C:/m/Llama-3.1-8B-Instruct-Q4_K_M.gguf", default_generation_settings: { n_ctx: 16384 } });
    });
    const m = (await createManager(cfg))!;
    expect(m.backend).toBe("llamacpp-single");
    expect(m.load).toBeUndefined();
    expect(await m.list()).toEqual([
      { id: "model.gguf", status: "loaded", sizeBytes: 4.9e9, parameterSize: "8.0B", maxContext: 131072, quantization: "Q4_K_M", loaded: { contextLength: 16384 } },
    ]);
  });

  it("helpers", () => {
    expect(routerStatus(undefined)).toBe("unloaded");
    expect(formatParams(494e6)).toBe("494M");
    expect(quantFromName("Qwen3-8B.gguf")).toBeUndefined();
    expect(quantFromName("x-IQ4_XS.gguf")).toBe("IQ4_XS");
    expect(quantFromName("x-f16.gguf")).toBe("F16");
  });
});

describe("LM Studio", () => {
  const cfg = provider({ kind: "openai", flavor: "lmstudio", baseUrl: "http://localhost:1234/v1" });

  it("lists v1 models with loaded instances and loads/unloads", async () => {
    const reqs = serve((r) => {
      if (r.url.endsWith("/api/v1/models"))
        return json({
          models: [
            {
              key: "qwen/qwen3-8b",
              type: "llm",
              architecture: "qwen3",
              quantization: { name: "Q4_K_M", bits_per_weight: 4.8 },
              size_bytes: 5e9,
              params_string: "8B",
              max_context_length: 32768,
              loaded_instances: [{ id: "qwen/qwen3-8b", config: { context_length: 4096 } }],
            },
            { key: "google/gemma-3-4b", type: "vlm", size_bytes: 3e9, loaded_instances: [] },
          ],
        });
      if (r.url.endsWith("/load")) return json({ instance_id: "google/gemma-3-4b", status: "loaded" });
      if (r.url.endsWith("/unload")) return json({ instance_id: "qwen/qwen3-8b" });
    });
    const m = (await createManager(cfg))!;
    expect(m.backend).toBe("lmstudio");
    const list = await m.list();
    expect(list[1]).toEqual({
      id: "qwen/qwen3-8b",
      status: "loaded",
      type: "llm",
      family: "qwen3",
      quantization: "Q4_K_M",
      sizeBytes: 5e9,
      parameterSize: "8B",
      maxContext: 32768,
      loaded: { instanceIds: ["qwen/qwen3-8b"], contextLength: 4096 },
    });
    expect(list[0].status).toBe("unloaded");
    await m.load!("google/gemma-3-4b", { contextLength: 8192, flashAttention: true });
    await m.unload!(list[1]);
    const posts = reqs.filter((r) => r.method === "POST");
    expect(posts.map((r) => [r.url, bodyOf(r)])).toEqual([
      ["http://localhost:1234/api/v1/models/load", { model: "google/gemma-3-4b", context_length: 8192, flash_attention: true }],
      ["http://localhost:1234/api/v1/models/unload", { instance_id: "qwen/qwen3-8b" }],
    ]);
  });

  it("falls back to the read-only v0 listing", async () => {
    serve((r) =>
      r.url.endsWith("/api/v0/models")
        ? json({ data: [{ id: "llama-3.2-3b", type: "llm", arch: "llama", quantization: "Q8_0", state: "loaded", max_context_length: 131072, loaded_context_length: 4096 }] })
        : undefined,
    );
    const m = (await createManager(cfg))!;
    expect(m.backend).toBe("lmstudio-v0");
    expect(m.unload).toBeUndefined();
    expect(await m.list()).toEqual([
      { id: "llama-3.2-3b", status: "loaded", type: "llm", family: "llama", quantization: "Q8_0", maxContext: 131072, loaded: { contextLength: 4096 } },
    ]);
  });

  it("is undefined for hosted providers", async () => {
    expect(await createManager(provider({ kind: "openai", flavor: "generic", baseUrl: "https://api.openai.com/v1" }))).toBeUndefined();
  });
});

describe("llama-swap manager", () => {
  const ROOT = "http://127.0.0.1:9931";
  const cfg = provider({ id: "swap", kind: "openai", flavor: "llamaswap", baseUrl: `${ROOT}/v1` });
  const CMD = "C:\\llama\\llama-server.exe\n--port 6103\n--model C:\\m\\Qwen3-8B-Q4_K_M.gguf\n--ctx-size 65536\n--n-gpu-layers 999\n--cache-type-k q8_0\n--cache-type-v q8_0\n--jinja";

  /** llama-swap with mutable running state; upstream /health starts a model (ready on the 2nd /running poll). */
  function swapServer(initial: Record<string, string>) {
    const running: Record<string, string> = { ...initial };
    const reqs = serve((r: Req) => {
      const path = r.url.replace(ROOT, "");
      if (path === "/v1/models")
        return json({
          data: ["gemma", "qwen"].map((id) => ({
            id,
            name: id === "qwen" ? "Qwen 3 8B" : undefined,
            owned_by: "llama-swap",
            meta: { llamaswap: { type: "model" }, ...(running[id] === "ready" ? { n_ctx: 65536 } : {}) },
            status: { value: running[id] ? "loaded" : "unloaded" },
          })),
        });
      if (path === "/running") {
        const out = Object.entries(running).map(([model, state]) => ({ model, state, cmd: CMD }));
        for (const [k, v] of Object.entries(running)) if (v === "starting") running[k] = "ready";
        return json({ running: out });
      }
      const up = /^\/upstream\/([^/]+)\/health$/.exec(path);
      if (up && r.method === "GET") {
        running[up[1]] = "starting";
        return json({ status: "ok" });
      }
      const un = /^\/api\/models\/unload(?:\/(.+))?$/.exec(path);
      if (un && r.method === "POST") {
        if (un[1]) delete running[un[1]];
        else for (const k of Object.keys(running)) delete running[k];
        return { body: "OK" };
      }
      return undefined;
    });
    return { reqs, running };
  }

  beforeEach(async () => (await import("../llamaswap")).__resetLlamaSwap());

  it("is managed and picked for llamaswap providers", async () => {
    expect(isManagedProvider({ kind: "openai", flavor: "llamaswap" })).toBe(true);
    swapServer({});
    expect((await createManager(cfg))?.backend).toBe("llamaswap");
  });

  it("lists every model with status, display name and the running process's parsed launch flags", async () => {
    swapServer({ qwen: "ready" });
    const models = await (await createManager(cfg))!.list();
    const qwen = models.find((m) => m.id === "qwen")!;
    expect(qwen).toMatchObject({ status: "loaded", name: "Qwen 3 8B", quantization: "Q4_K_M", loaded: { contextLength: 65536 } });
    expect(qwen.launch).toMatchObject({ port: 6103, ctxSize: 65536, cacheTypeK: "q8_0", cacheTypeV: "q8_0", gpuLayers: "999", modelFile: "Qwen3-8B-Q4_K_M.gguf" });
    expect(qwen.launch!.cmd).toBe(CMD);
    expect(models.find((m) => m.id === "gemma")).toEqual({ id: "gemma", status: "unloaded" });
  });

  it("maps starting / stopping to loading / unloading", async () => {
    swapServer({ qwen: "stopping", gemma: "starting" });
    const { parseSwapModels, swapStatus } = await import("./llamaswap");
    expect(swapStatus({ model: "a", state: "starting" }, undefined)).toBe("loading");
    expect(swapStatus({ model: "a", state: "stopping" }, undefined)).toBe("unloading");
    expect(swapStatus(undefined, "loaded")).toBe("loaded");
    expect(swapStatus(undefined, undefined)).toBe("unloaded");
    const models = parseSwapModels({ data: [{ id: "a" }] }, new Map([["a", { model: "a", state: "starting" }]]));
    expect(models[0]).toMatchObject({ status: "loading", serverState: "starting" });
  });

  it("load starts the model through its upstream health endpoint and waits until it is ready", async () => {
    const { reqs, running } = swapServer({});
    const { llamaSwapManager } = await import("./llamaswap");
    const mgr = llamaSwapManager(cfg, undefined, { root: ROOT, headers: {} }, { pollMs: 1 });
    await mgr.load!("gemma");
    expect(running.gemma).toBe("ready");
    expect(reqs.map((r) => `${r.method} ${r.url}`)).toContain(`GET ${ROOT}/upstream/gemma/health`);
  });

  it("load gives up when the model never becomes ready", async () => {
    serve((r: Req) => (r.url.endsWith("/health") ? json({}) : r.url.endsWith("/running") ? json({ running: [] }) : undefined));
    const { llamaSwapManager } = await import("./llamaswap");
    const mgr = llamaSwapManager(cfg, undefined, { root: ROOT, headers: {} }, { pollMs: 1, loadTimeoutMs: 5 });
    await expect(mgr.load!("gemma")).rejects.toThrow(/did not become ready/);
  });

  it("unloads one model or all of them", async () => {
    const { reqs, running } = swapServer({ qwen: "ready", gemma: "ready" });
    const mgr = (await createManager(cfg))!;
    await mgr.unload!({ id: "qwen" });
    expect(running).toEqual({ gemma: "ready" });
    await mgr.unloadAll!();
    expect(running).toEqual({});
    expect(reqs.filter((r) => r.method === "POST").map((r) => r.url)).toEqual([`${ROOT}/api/models/unload/qwen`, `${ROOT}/api/models/unload`]);
  });
});
