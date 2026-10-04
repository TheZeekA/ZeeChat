import { DEFAULT_SETTINGS } from "./settingsDefaults";
import {
  buildLlamacppCompletionBody,
  buildOllamaGenerateBody,
  buildOpenAICompletionBody,
  completionBackend,
  completionRequest,
  DEFAULT_NOTEBOOK_MAX_TOKENS,
  notebookParams,
  parseLlamacppCompletionStream,
  parseOllamaGenerateStream,
  parseOpenAICompletionStream,
  streamCompletion,
} from "./notebook";
import type { ProviderConfig, Settings } from "./types";
import { bodyOf, chunkedBody, collect } from "../test/helpers";
import { fakeHttpRoutes } from "../test/routes";

const cfg = (over: Partial<ProviderConfig>): ProviderConfig => ({
  id: "p",
  kind: "openai",
  name: "Server",
  baseUrl: "http://localhost:8080/v1",
  hasApiKey: false,
  enabled: true,
  models: [],
  ...over,
});
const settings = (): Settings => ({ ...structuredClone(DEFAULT_SETTINGS), generation: { ...DEFAULT_SETTINGS.generation, usePresets: false } });

describe("completionBackend", () => {
  it("maps providers to their raw-completion API", () => {
    expect(completionBackend(cfg({ kind: "ollama" }))).toBe("ollama");
    expect(completionBackend(cfg({ flavor: "llamacpp" }))).toBe("llamacpp");
    expect(completionBackend(cfg({ flavor: "lmstudio" }))).toBe("openai");
    expect(completionBackend(cfg({}))).toBe("openai");
    expect(completionBackend(cfg({ kind: "anthropic" }))).toBeUndefined();
    expect(completionBackend(cfg({ kind: "gemini" }))).toBeUndefined();
  });
});

describe("notebookParams", () => {
  it("layers notebook params over the globals, drops think/format and defaults max tokens", () => {
    const s = settings();
    s.generation.temperature = 0.5;
    const p = notebookParams(cfg({ kind: "ollama" }), "llama3", s, { topK: 20, think: true, responseFormat: { type: "json" } });
    expect(p.temperature).toBe(0.5);
    expect(p.topK).toBe(20);
    expect(p.maxTokens).toBe(DEFAULT_NOTEBOOK_MAX_TOKENS);
    expect(p.numCtx).toBe(8192);
    expect(p).not.toHaveProperty("reasoning");
    expect(p).not.toHaveProperty("responseFormat");
    expect(notebookParams(cfg({}), "m", s, { maxTokens: 64 }).maxTokens).toBe(64);
  });
});

describe("request bodies", () => {
  const params = { temperature: 0.7, topP: 0.9, topK: 40, minP: 0.05, repeatPenalty: 1.1, seed: 3, stop: ["\n\n", "###", "a", "b", "c"], maxTokens: 100, numCtx: 4096, keepAlive: "10m", dryMultiplier: 0.8 };

  it("Ollama /api/generate is raw with options", () => {
    expect(buildOllamaGenerateBody("llama3", "Once", params)).toEqual({
      model: "llama3",
      prompt: "Once",
      raw: true,
      stream: true,
      keep_alive: "10m",
      options: { num_ctx: 4096, temperature: 0.7, top_p: 0.9, top_k: 40, min_p: 0.05, repeat_penalty: 1.1, seed: 3, stop: params.stop, num_predict: 100 },
    });
    expect(buildOllamaGenerateBody("m", "x", {})).toEqual({ model: "m", prompt: "x", raw: true, stream: true });
  });

  it("llama.cpp /completion uses native sampler names", () => {
    const b = buildLlamacppCompletionBody("Once", params);
    expect(b).toMatchObject({ prompt: "Once", stream: true, cache_prompt: true, n_predict: 100, top_k: 40, min_p: 0.05, repeat_penalty: 1.1, dry_multiplier: 0.8, seed: 3 });
    expect(b).not.toHaveProperty("model");
    expect(b).not.toHaveProperty("num_ctx");
  });

  it("OpenAI /completions sends standard fields only (stop capped at 4)", () => {
    const b = buildOpenAICompletionBody("gpt-3.5-turbo-instruct", "Once", params);
    expect(b).toEqual({ model: "gpt-3.5-turbo-instruct", prompt: "Once", stream: true, max_tokens: 100, temperature: 0.7, top_p: 0.9, seed: 3, stop: ["\n\n", "###", "a", "b"] });
    expect(buildOpenAICompletionBody("m", "x", params, "lmstudio")).toMatchObject({ top_k: 40, min_p: 0.05, repeat_penalty: 1.1 });
  });

  it("picks the URL per backend", () => {
    const req = { model: "m", prompt: "p", params: {} };
    expect(completionRequest(cfg({ kind: "ollama", baseUrl: "http://localhost:11434" }), req)?.url).toBe("http://localhost:11434/api/generate");
    expect(completionRequest(cfg({ flavor: "llamacpp" }), req)?.url).toBe("http://localhost:8080/completion");
    expect(completionRequest(cfg({}), req)?.url).toBe("http://localhost:8080/v1/completions");
    expect(completionRequest(cfg({ kind: "anthropic" }), req)).toBeUndefined();
  });
});

describe("stream parsers", () => {
  it("Ollama NDJSON: response deltas, usage, done reason", async () => {
    const s =
      '{"response":"Hello","done":false}\n{"response":" world","done":false}\n' +
      '{"response":"","done":true,"done_reason":"length","prompt_eval_count":5,"eval_count":2,"eval_duration":1000000000}\n';
    const events = await collect(parseOllamaGenerateStream(chunkedBody(s, 7)));
    expect(events.filter((e) => e.type === "text").map((e) => (e as { delta: string }).delta).join("")).toBe("Hello world");
    expect(events).toContainEqual(expect.objectContaining({ type: "usage", tokensIn: 5, tokensOut: 2, evalMs: 1000 }));
    expect(events[events.length - 1]).toEqual({ type: "done", finishReason: "length" });
  });

  it("Ollama error line ends the stream", async () => {
    const events = await collect(parseOllamaGenerateStream(bodyOf('{"error":"model not found"}\n')));
    expect(events).toEqual([{ type: "error", message: "model not found" }]);
  });

  it("llama.cpp SSE: content until stop, with timings", async () => {
    const s =
      'data: {"content":"Hel","stop":false}\n\n' +
      'data: {"content":"lo","stop":false}\n\n' +
      'data: {"content":"","stop":true,"stop_type":"limit","timings":{"prompt_n":3,"cache_n":10,"prompt_ms":12.5,"predicted_n":2,"predicted_ms":40,"predicted_per_second":50}}\n\n';
    const events = await collect(parseLlamacppCompletionStream(chunkedBody(s, 5)));
    expect(events.filter((e) => e.type === "text").map((e) => (e as { delta: string }).delta).join("")).toBe("Hello");
    expect(events).toContainEqual({ type: "usage", tokensIn: 13, tokensOut: 2, cachedTokens: 10, evalMs: 40, tokensPerSecond: 50, promptMs: 13 });
    expect(events[events.length - 1]).toEqual({ type: "done", finishReason: "length" });
  });

  it("llama.cpp error payload", async () => {
    const events = await collect(parseLlamacppCompletionStream(bodyOf('data: {"error":{"code":500,"message":"context full"}}\n\n')));
    expect(events).toEqual([{ type: "error", message: "context full" }]);
  });

  it("OpenAI /completions SSE: choices[0].text, usage, [DONE]", async () => {
    const s =
      'data: {"choices":[{"text":"Once","finish_reason":null}]}\n\n' +
      'data: {"choices":[{"text":" upon","finish_reason":"stop"}]}\n\n' +
      'data: {"choices":[],"usage":{"prompt_tokens":4,"completion_tokens":2}}\n\n' +
      "data: [DONE]\n\n";
    const events = await collect(parseOpenAICompletionStream(bodyOf(s)));
    expect(events).toEqual([
      { type: "text", delta: "Once" },
      { type: "text", delta: " upon" },
      { type: "usage", tokensIn: 4, tokensOut: 2 },
      { type: "done", finishReason: "stop" },
    ]);
  });
});

describe("streamCompletion", () => {
  it("posts to the backend's endpoint and streams text", async () => {
    const reqs = fakeHttpRoutes((r) => (r.url.endsWith("/completion") ? { chunks: ['data: {"content":"ok","stop":true}\n\n'] } : undefined));
    const events = await collect(
      streamCompletion(cfg({ flavor: "llamacpp" }), "k", { model: "m", prompt: "Hi", params: { maxTokens: 5 } }, new AbortController().signal),
    );
    expect(events).toEqual([{ type: "text", delta: "ok" }, { type: "done", finishReason: "stop" }]);
    expect(reqs[0].method).toBe("POST");
    expect(JSON.parse(reqs[0].body!)).toMatchObject({ prompt: "Hi", n_predict: 5 });
    expect((reqs[0] as unknown as { headers: Record<string, string> }).headers.Authorization).toBe("Bearer k");
  });

  it("explains a missing /completions endpoint", async () => {
    fakeHttpRoutes(() => undefined);
    const events = await collect(streamCompletion(cfg({}), undefined, { model: "m", prompt: "Hi", params: {} }, new AbortController().signal));
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: "error", status: 404 });
    expect((events[0] as { message: string }).message).toMatch(/no \/completions endpoint/);
  });

  it("refuses providers without raw completion", async () => {
    const events = await collect(streamCompletion(cfg({ kind: "gemini", name: "Gemini" }), undefined, { model: "m", prompt: "Hi", params: {} }, new AbortController().signal));
    expect(events).toEqual([{ type: "error", message: "Gemini doesn't offer raw text completion." }]);
  });
});
