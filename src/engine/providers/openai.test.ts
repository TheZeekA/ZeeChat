import { __resetReasoningControl, buildOpenAIBody, detectFlavor, endReasoning, parseOpenAIStream, openaiAdapter, reasoningControlSupported, serverRoot, thinkLevelsFromTemplate } from "./openai";
import { __transport, type HttpEvent } from "../http";
import { CUT_OFF_MESSAGE } from "./common";
import type { ChatRequest, ProviderConfig } from "../types";
import { bodyOf, chunkedBody, collect, fakeHttp, fixture } from "../../test/helpers";

const cfg: ProviderConfig = {
  id: "p1",
  kind: "openai",
  name: "OpenAI",
  baseUrl: "https://api.openai.com/v1",
  hasApiKey: true,
  enabled: true,
  models: [],
  headers: { "X-Extra": "1" },
};

const mixedReq: ChatRequest = {
  model: "gpt-4o",
  stream: true,
  system: "be brief",
  tools: [{ name: "now", description: "time", parameters: { type: "object", properties: {} } }],
  messages: [
    {
      id: "u",
      conversationId: "c",
      role: "user",
      createdAt: 1,
      parts: [
        { type: "text", text: "what" },
        { type: "image", mime: "image/png", data: "AAA" },
      ],
    },
    {
      id: "a",
      conversationId: "c",
      role: "assistant",
      createdAt: 2,
      parts: [{ type: "tool_call", id: "t1", name: "now", args: {}, status: "done" }],
    },
    {
      id: "t",
      conversationId: "c",
      role: "tool",
      createdAt: 3,
      parts: [{ type: "tool_result", toolCallId: "t1", name: "now", content: "noon" }],
    },
  ],
};

test("builds body with system, image, tool call and tool result", () => {
  expect(buildOpenAIBody(mixedReq)).toEqual({
    model: "gpt-4o",
    stream: true,
    stream_options: { include_usage: true },
    tools: [
      {
        type: "function",
        function: { name: "now", description: "time", parameters: { type: "object", properties: {} } },
      },
    ],
    messages: [
      { role: "system", content: "be brief" },
      {
        role: "user",
        content: [
          { type: "text", text: "what" },
          { type: "image_url", image_url: { url: "data:image/png;base64,AAA" } },
        ],
      },
      {
        role: "assistant",
        content: null,
        tool_calls: [{ id: "t1", type: "function", function: { name: "now", arguments: "{}" } }],
      },
      { role: "tool", tool_call_id: "t1", content: "noon" },
    ],
  });
});

test("file parts are inlined as tagged text and plain text stays a string", () => {
  const req: ChatRequest = {
    model: "m",
    stream: true,
    temperature: 0.5,
    maxTokens: 100,
    messages: [
      {
        id: "u",
        conversationId: "c",
        role: "user",
        createdAt: 1,
        parts: [
          { type: "file", name: "a.py", mime: "text/x-py", text: "print(1)", size: 8 },
          { type: "text", text: "explain" },
        ],
      },
    ],
  };
  const body = buildOpenAIBody(req) as { messages: Array<{ content: unknown }>; temperature: number; max_tokens: number };
  expect(body.messages[0].content).toBe('<file name="a.py">\nprint(1)\n</file>\n\nexplain');
  expect(body.temperature).toBe(0.5);
  expect(body.max_tokens).toBe(100);
  expect("tools" in body).toBe(false);
});

test("assistant text plus reasoning sends only the text", () => {
  const req: ChatRequest = {
    model: "m",
    stream: true,
    messages: [
      { id: "u", conversationId: "c", role: "user", createdAt: 1, parts: [{ type: "text", text: "q" }] },
      {
        id: "a",
        conversationId: "c",
        role: "assistant",
        createdAt: 2,
        parts: [
          { type: "reasoning", text: "hmm" },
          { type: "text", text: "answer" },
        ],
      },
    ],
  };
  const body = buildOpenAIBody(req) as { messages: Array<Record<string, unknown>> };
  expect(body.messages[1]).toEqual({ role: "assistant", content: "answer" });
});

test("parses text stream with usage and done", async () => {
  const evs = await collect(parseOpenAIStream(bodyOf(fixture("openai-stream.txt"))));
  expect(evs).toEqual([
    { type: "text", delta: "Hel" },
    { type: "text", delta: "lo" },
    { type: "usage", tokensIn: 5, tokensOut: 2 },
    { type: "done", finishReason: "stop" },
  ]);
});

test("parses fragmented tool calls even with tiny byte chunks", async () => {
  const evs = await collect(parseOpenAIStream(chunkedBody(fixture("openai-tools-stream.txt"), 7)));
  expect(evs.filter((e) => e.type === "tool_call")).toEqual([
    { type: "tool_call", index: 0, id: "call_1", name: "web_search", argsDelta: "" },
    { type: "tool_call", index: 0, argsDelta: '{"query":' },
    { type: "tool_call", index: 0, argsDelta: '"rust"}' },
  ]);
  expect(evs.at(-1)).toEqual({ type: "done", finishReason: "tool_calls" });
});

test("reasoning_content and <think> both map to reasoning", async () => {
  const s =
    'data: {"choices":[{"delta":{"reasoning_content":"hmm"}}]}\n\n' +
    'data: {"choices":[{"delta":{"content":"<think>x</think>y"}}]}\n\n' +
    "data: [DONE]\n\n";
  const evs = await collect(parseOpenAIStream(bodyOf(s)));
  expect(evs).toEqual([
    { type: "reasoning", delta: "hmm" },
    { type: "reasoning", delta: "x" },
    { type: "text", delta: "y" },
    { type: "done", finishReason: "stop" },
  ]);
});

test("stream that ends without [DONE] or a finish_reason keeps the text and reports the cut-off", async () => {
  const s = 'data: {"choices":[{"delta":{"content":"partial"}}]}\n\n';
  const evs = await collect(parseOpenAIStream(bodyOf(s)));
  expect(evs).toEqual([
    { type: "text", delta: "partial" },
    { type: "error", message: CUT_OFF_MESSAGE },
  ]);
});

test("stream with a finish_reason but no [DONE] still yields done", async () => {
  const s = 'data: {"choices":[{"delta":{"content":"whole"},"finish_reason":"stop"}]}\n\n';
  const evs = await collect(parseOpenAIStream(bodyOf(s)));
  expect(evs).toEqual([
    { type: "text", delta: "whole" },
    { type: "done", finishReason: "stop" },
  ]);
});

test("chat posts to /chat/completions with bearer auth and extra headers", async () => {
  const calls = fakeHttp(200, fixture("openai-stream.txt"));
  const evs = await collect(openaiAdapter.chat(cfg, "sk-test", mixedReq, new AbortController().signal));
  const req = calls[0].args.req as { url: string; method: string; headers: Record<string, string>; body: string };
  expect(req.url).toBe("https://api.openai.com/v1/chat/completions");
  expect(req.method).toBe("POST");
  expect(req.headers.Authorization).toBe("Bearer sk-test");
  expect(req.headers["X-Extra"]).toBe("1");
  expect(JSON.parse(req.body).model).toBe("gpt-4o");
  expect(evs[0]).toEqual({ type: "text", delta: "Hel" });
});

test("non-2xx maps to error event with provider message", async () => {
  fakeHttp(401, '{"error":{"message":"Incorrect API key"}}');
  const evs = await collect(openaiAdapter.chat(cfg, "k", mixedReq, new AbortController().signal));
  expect(evs).toEqual([{ type: "error", status: 401, message: "API key rejected by OpenAI: Incorrect API key" }]);
});

test("non-2xx with non-JSON body uses the raw text", async () => {
  fakeHttp(502, "Bad Gateway");
  const evs = await collect(openaiAdapter.chat(cfg, "k", mixedReq, new AbortController().signal));
  expect(evs[0]).toMatchObject({ type: "error", status: 502, message: expect.stringContaining("Bad Gateway") });
});

test("listModels maps ids and flags capabilities", async () => {
  fakeHttp(200, '{"data":[{"id":"gpt-4o"},{"id":"text-embedding-3-small"},{"id":"llama-3.1-8b"}]}');
  const models = await openaiAdapter.listModels(cfg, "k");
  expect(models).toEqual([
    { id: "gpt-4o", vision: true, tools: true },
    { id: "llama-3.1-8b", vision: false, tools: true },
  ]);
});

test("a 400 rejecting stream_options is retried without it", async () => {
  const { fakeHttpSequence } = await import("../../test/helpers");
  const calls = fakeHttpSequence([
    { status: 400, body: '{"error":{"message":"Unrecognized request argument supplied: stream_options"}}' },
    { status: 200, body: fixture("openai-stream.txt") },
  ]);
  const evs = await collect(openaiAdapter.chat(cfg, "k", mixedReq, new AbortController().signal));
  const bodies = calls.filter((c) => c.cmd === "stream_request").map((c) => JSON.parse((c.args.req as { body: string }).body));
  expect(bodies[0].stream_options).toBeDefined();
  expect(bodies[1].stream_options).toBeUndefined();
  expect(evs.find((e) => e.type === "error")).toBeUndefined();
  expect(evs.find((e) => e.type === "text")).toEqual({ type: "text", delta: "Hel" });
});

test("reasoning-series models get max_completion_tokens and no temperature", () => {
  const body = buildOpenAIBody({ ...mixedReq, model: "o3-mini", temperature: 0.2, maxTokens: 100 }) as Record<string, unknown>;
  expect(body.max_completion_tokens).toBe(100);
  expect(body.max_tokens).toBeUndefined();
  expect(body.temperature).toBeUndefined();
  const gpt5 = buildOpenAIBody({ ...mixedReq, model: "gpt-5", maxTokens: 50 }) as Record<string, unknown>;
  expect(gpt5.max_completion_tokens).toBe(50);
});

test("401 and connection errors are prefixed with the provider name", async () => {
  fakeHttp(401, '{"error":{"message":"Incorrect API key"}}');
  let evs = await collect(openaiAdapter.chat(cfg, "k", mixedReq, new AbortController().signal));
  expect(evs[0]).toEqual({ type: "error", status: 401, message: "API key rejected by OpenAI: Incorrect API key" });
  const { fakeHttpFailure } = await import("../../test/helpers");
  fakeHttpFailure("error sending request: tcp connect error: connection refused (os error 10061)");
  evs = await collect(openaiAdapter.chat(cfg, "k", mixedReq, new AbortController().signal));
  expect(evs[0]).toMatchObject({ type: "error", message: expect.stringMatching(/^Can't reach OpenAI at https:\/\/api\.openai\.com\/v1/) });
});

const plain: ChatRequest = {
  model: "qwen3-8b",
  stream: true,
  messages: [{ id: "u", conversationId: "c", role: "user", createdAt: 1, parts: [{ type: "text", text: "hi" }] }],
};
const everything: ChatRequest = {
  ...plain,
  temperature: 0.6,
  topP: 0.95,
  topK: 20,
  minP: 0.05,
  repeatPenalty: 1.1,
  repeatLastN: 64,
  presencePenalty: 0.4,
  frequencyPenalty: 0.3,
  seed: 7,
  stop: ["<|end|>"],
  maxTokens: 256,
  numCtx: 32768,
  keepAlive: "5m",
  reasoning: false,
  dryMultiplier: 0.8,
  dryBase: 1.75,
  dryAllowedLength: 2,
  xtcProbability: 0.5,
  xtcThreshold: 0.1,
  topNSigma: 1,
};
const STANDARD_KEYS = ["model", "stream", "stream_options", "messages", "temperature", "top_p", "presence_penalty", "frequency_penalty", "seed", "stop", "max_tokens"];

test("generic (hosted) servers get standard fields only", () => {
  const body = buildOpenAIBody(everything, "generic");
  expect(Object.keys(body).sort()).toEqual([...STANDARD_KEYS].sort());
  expect(body).toMatchObject({ temperature: 0.6, top_p: 0.95, presence_penalty: 0.4, frequency_penalty: 0.3, seed: 7, stop: ["<|end|>"], max_tokens: 256 });
  // undefined flavor (not detected yet) is treated as generic
  expect(buildOpenAIBody(everything)).toEqual(body);
});

test("LM Studio gets the samplers it accepts, nothing llama.cpp-only", () => {
  const body = buildOpenAIBody(everything, "lmstudio");
  expect(Object.keys(body).sort()).toEqual([...STANDARD_KEYS, "top_k", "min_p", "repeat_penalty"].sort());
  expect(body).toMatchObject({ top_k: 20, min_p: 0.05, repeat_penalty: 1.1 });
});

test("llama.cpp gets the full sampler set, cache_prompt and thinking kwargs", () => {
  const body = buildOpenAIBody(everything, "llamacpp");
  expect(body).toMatchObject({
    top_k: 20,
    min_p: 0.05,
    repeat_penalty: 1.1,
    repeat_last_n: 64,
    dry_multiplier: 0.8,
    dry_base: 1.75,
    dry_allowed_length: 2,
    xtc_probability: 0.5,
    xtc_threshold: 0.1,
    top_n_sigma: 1,
    cache_prompt: true,
    chat_template_kwargs: { enable_thinking: false },
  });
  expect(body.reasoning_effort).toBeUndefined();
  expect(body.num_ctx).toBeUndefined();
  expect(body.keep_alive).toBeUndefined();
  const effort = buildOpenAIBody({ ...plain, reasoning: "high" }, "llamacpp");
  expect(effort.reasoning_effort).toBe("high");
  expect(effort.chat_template_kwargs).toEqual({ enable_thinking: true, reasoning_effort: "high" });
  expect(buildOpenAIBody(plain, "llamacpp").chat_template_kwargs).toBeUndefined();
});

test("thinking is only mentioned to hosted APIs as reasoning_effort for reasoning-series models", () => {
  expect(buildOpenAIBody({ ...plain, reasoning: true }, "generic").chat_template_kwargs).toBeUndefined();
  expect(buildOpenAIBody({ ...plain, model: "gpt-4o", reasoning: "high" }, "generic").reasoning_effort).toBeUndefined();
  const o3 = buildOpenAIBody({ ...plain, model: "o3-mini", reasoning: "low", topP: 0.9 }, "generic");
  expect(o3.reasoning_effort).toBe("low");
  expect(o3.top_p).toBeUndefined();
});

test("response_format: json object and json schema", () => {
  expect(buildOpenAIBody({ ...plain, responseFormat: { type: "json" } }).response_format).toEqual({ type: "json_object" });
  const schema = { type: "object", properties: { n: { type: "number" } } };
  expect(buildOpenAIBody({ ...plain, responseFormat: { type: "json_schema", schema } }, "llamacpp").response_format).toEqual({
    type: "json_schema",
    json_schema: { name: "response", schema },
  });
  // LM Studio rejects json_object: an any-object schema instead.
  expect(buildOpenAIBody({ ...plain, responseFormat: { type: "json" } }, "lmstudio").response_format).toEqual({
    type: "json_schema",
    json_schema: { name: "response", schema: { type: "object" } },
  });
});

test("stop: hosted APIs get at most 4 sequences, local servers all of them", () => {
  const stop = ["a", "b", "c", "d", "e"];
  expect(buildOpenAIBody({ ...plain, stop }, "generic").stop).toEqual(["a", "b", "c", "d"]);
  expect(buildOpenAIBody({ ...plain, stop }, "llamacpp").stop).toEqual(stop);
});

test("llama.cpp: reasoning false sends enable_thinking false (prefill with thinking templates)", () => {
  const body = buildOpenAIBody({ ...plain, reasoning: false, prefill: "Sure" }, "llamacpp");
  expect(body.chat_template_kwargs).toEqual({ enable_thinking: false });
  expect(body.reasoning_control).toBeUndefined();
});

function routeHttp(routes: Record<string, { status: number; body: string }>) {
  const urls: string[] = [];
  __transport.createChannel = () => ({ onmessage: () => {} });
  __transport.invoke = async (cmd, args) => {
    if (cmd !== "stream_request") return undefined;
    const url = (args.req as { url: string }).url;
    urls.push(url);
    const r = routes[url] ?? { status: 404, body: "Not Found" };
    const ch = args.onEvent as { onmessage: (e: HttpEvent) => void };
    await Promise.resolve();
    ch.onmessage({ type: "status", code: r.status, headers: {} });
    ch.onmessage({ type: "chunk", data: [...new TextEncoder().encode(r.body)] });
    ch.onmessage({ type: "done" });
    return undefined;
  };
  return urls;
}

const local = (baseUrl: string, flavor?: ProviderConfig["flavor"]): ProviderConfig => ({ ...cfg, baseUrl, hasApiKey: false, headers: undefined, flavor });

test("serverRoot strips a trailing /v1", () => {
  expect(serverRoot("http://localhost:8080/v1")).toBe("http://localhost:8080");
  expect(serverRoot("http://localhost:8080/v1/")).toBe("http://localhost:8080");
  expect(serverRoot("http://host/api")).toBe("http://host/api");
});

test("detects llama.cpp from /props", async () => {
  const urls = routeHttp({ "http://localhost:8080/props": { status: 200, body: '{"default_generation_settings":{"n_ctx":16384},"modalities":{"vision":true}}' } });
  expect(await detectFlavor(local("http://localhost:8080/v1"))).toBe("llamacpp");
  // the listing is checked for llama-swap first (read-only), then /props
  expect(urls).toEqual(["http://localhost:8080/v1/models", "http://localhost:8080/props"]);
});

test("detects LM Studio from its native model listing (v1, then v0)", async () => {
  routeHttp({
    "http://localhost:1234/api/v1/models": { status: 200, body: '{"models":[{"key":"qwen3-8b","type":"llm","max_context_length":32768}]}' },
  });
  expect(await detectFlavor(local("http://localhost:1234/v1"))).toBe("lmstudio");
  routeHttp({
    "http://localhost:1234/api/v0/models": { status: 200, body: '{"data":[{"id":"qwen3-8b","type":"llm","max_context_length":32768,"state":"loaded"}]}' },
  });
  expect(await detectFlavor(local("http://localhost:1234/v1"))).toBe("lmstudio");
});

test("anything else (404s, unrelated JSON, transport errors) is generic", async () => {
  routeHttp({ "http://localhost:8000/api/v0/models": { status: 200, body: '{"data":[{"id":"x"}]}' } });
  expect(await detectFlavor(local("http://localhost:8000/v1"))).toBe("generic");
  const { fakeHttpFailure } = await import("../../test/helpers");
  fakeHttpFailure("tcp connect error (os error 10061)");
  expect(await detectFlavor(local("http://localhost:8000/v1"))).toBe("generic");
});

test("llama.cpp listModels takes context length and vision from /props", async () => {
  routeHttp({
    "http://localhost:8080/v1/models": { status: 200, body: '{"data":[{"id":"gemma-3-12b-it"}]}' },
    "http://localhost:8080/props": { status: 200, body: '{"n_ctx":8192,"modalities":{"vision":true}}' },
  });
  expect(await openaiAdapter.listModels(local("http://localhost:8080/v1", "llamacpp"))).toEqual([
    { id: "gemma-3-12b-it", vision: true, tools: true, contextLength: 8192 },
  ]);
});

const QWEN_TEMPLATE =
  "{%- if reasoning_effort not in ('xhigh', 'medium', 'low') %}{{- raise_exception('Unexpected reasoning effort ' ~ reasoning_effort ~ '. Supported types are xhigh (default), medium, and low.') }}{%- endif %}";

test("think levels come from the chat template's own reasoning_effort guard, low to high", () => {
  expect(thinkLevelsFromTemplate(QWEN_TEMPLATE)).toEqual(["low", "medium", "xhigh"]);
  expect(thinkLevelsFromTemplate('{% if reasoning_effort in ["high", "low"] %}')).toEqual(["low", "high"]);
  expect(thinkLevelsFromTemplate("{{ messages }}")).toEqual([]);
  expect(thinkLevelsFromTemplate(undefined)).toEqual([]);
});

test("llama.cpp listModels reads think levels from the /props chat template", async () => {
  routeHttp({
    "http://localhost:8080/v1/models": { status: 200, body: '{"data":[{"id":"qwen3.8"}]}' },
    "http://localhost:8080/props": { status: 200, body: JSON.stringify({ n_ctx: 8192, chat_template: QWEN_TEMPLATE }) },
  });
  const [m] = await openaiAdapter.listModels(local("http://localhost:8080/v1", "llamacpp"));
  expect(m.thinkLevels).toEqual(["low", "medium", "xhigh"]);
});

test("llama.cpp listModels survives a missing /props", async () => {
  routeHttp({ "http://localhost:8080/v1/models": { status: 200, body: '{"data":[{"id":"some-model"}]}' } });
  expect(await openaiAdapter.listModels(local("http://localhost:8080/v1", "llamacpp"))).toEqual([{ id: "some-model", vision: false, tools: true }]);
});

test("LM Studio listModels adds context length, vision, size and hides embedding models", async () => {
  routeHttp({
    "http://localhost:1234/v1/models": { status: 200, body: '{"data":[{"id":"qwen2.5-vl-7b"},{"id":"nomic-text-v1.5"},{"id":"qwen3-8b"}]}' },
    "http://localhost:1234/api/v1/models": {
      status: 200,
      body:
        '{"models":[{"key":"qwen2.5-vl-7b","type":"llm","max_context_length":128000,"capabilities":{"vision":true},"size_bytes":5000},' +
        '{"key":"nomic-text-v1.5","type":"embedding","max_context_length":2048},{"key":"qwen3-8b","type":"llm","max_context_length":32768,"capabilities":{"vision":false}}]}',
    },
  });
  expect(await openaiAdapter.listModels(local("http://localhost:1234/v1", "lmstudio"))).toEqual([
    { id: "qwen2.5-vl-7b", vision: true, tools: true, contextLength: 128000, sizeBytes: 5000 },
    { id: "qwen3-8b", vision: false, tools: true, contextLength: 32768 },
  ]);
});

test("chat sends flavor-gated params to the configured server", async () => {
  const calls = fakeHttp(200, fixture("openai-stream.txt"));
  await collect(openaiAdapter.chat(local("http://localhost:8080/v1", "llamacpp"), undefined, { ...plain, topK: 40 }, new AbortController().signal));
  const body = JSON.parse((calls.find((c) => c.cmd === "stream_request")!.args.req as { body: string }).body);
  expect(body.top_k).toBe(40);
  expect(body.cache_prompt).toBe(true);
});

// ---- Phase 3: progress, timings, reasoning control -------------------------------------

const sse = (...objs: unknown[]) => objs.map((o) => `data: ${typeof o === "string" ? o : JSON.stringify(o)}\n\n`).join("");

test("llama.cpp gets return_progress and reasoning_control; hosted and LM Studio never do", () => {
  const llama = buildOpenAIBody(plain, "llamacpp");
  expect(llama.return_progress).toBe(true);
  expect(llama.reasoning_control).toBe(true);
  expect(buildOpenAIBody({ ...plain, reasoning: false }, "llamacpp").reasoning_control).toBeUndefined();
  for (const flavor of ["generic", "lmstudio", undefined] as const) {
    const body = buildOpenAIBody({ ...plain, reasoning: true }, flavor);
    for (const k of ["return_progress", "reasoning_control", "cache_prompt", "chat_template_kwargs", "timings_per_token"]) expect(body[k]).toBeUndefined();
  }
});

test("llama.cpp prompt_progress chunks become progress events; timings fill the usage event", async () => {
  const body = sse(
    { id: "chatcmpl-1", choices: [], prompt_progress: { total: 12000, cache: 2000, processed: 3200, time_ms: 900 } },
    { id: "chatcmpl-1", choices: [], prompt_progress: { total: 12000, cache: 2000, processed: 12000, time_ms: 2900 } },
    { id: "chatcmpl-1", choices: [{ delta: { content: "Hi" } }] },
    {
      id: "chatcmpl-1",
      choices: [{ delta: {}, finish_reason: "stop" }],
      usage: { prompt_tokens: 12000, completion_tokens: 40 },
      timings: { cache_n: 2000, prompt_n: 10000, prompt_ms: 2900, prompt_per_second: 3448.3, predicted_n: 40, predicted_ms: 800, predicted_per_second: 50 },
    },
    "[DONE]",
  );
  const evs = await collect(parseOpenAIStream(bodyOf(body), { completionId: true }));
  expect(evs).toEqual([
    { type: "response_id", id: "chatcmpl-1" },
    { type: "progress", processed: 3200, total: 12000, cached: 2000 },
    { type: "progress", processed: 12000, total: 12000, cached: 2000 },
    { type: "text", delta: "Hi" },
    {
      type: "usage",
      tokensIn: 12000,
      tokensOut: 40,
      cachedTokens: 2000,
      promptMs: 2900,
      promptTokensPerSecond: 3448.3,
      evalMs: 800,
      tokensPerSecond: 50,
    },
    { type: "done", finishReason: "stop" },
  ]);
});

test("timings without usage still give the full prompt size", async () => {
  const body = sse({ choices: [{ delta: { content: "x" }, finish_reason: "stop" }], timings: { cache_n: 5, prompt_n: 10, predicted_n: 3 } }, "[DONE]");
  const usage = (await collect(parseOpenAIStream(bodyOf(body)))).find((e) => e.type === "usage");
  expect(usage).toMatchObject({ tokensIn: 15, tokensOut: 3, cachedTokens: 5 });
});

test("hosted streams: no completion id event; OpenAI cached_tokens is read", async () => {
  const body = sse(
    { id: "chatcmpl-x", choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] },
    { id: "chatcmpl-x", choices: [], usage: { prompt_tokens: 100, completion_tokens: 2, prompt_tokens_details: { cached_tokens: 64 } } },
    "[DONE]",
  );
  const evs = await collect(parseOpenAIStream(bodyOf(body)));
  expect(evs.some((e) => e.type === "response_id")).toBe(false);
  expect(evs.find((e) => e.type === "usage")).toEqual({ type: "usage", tokensIn: 100, tokensOut: 2, cachedTokens: 64 });
});

test("an orphan </think> in content turns the earlier text into reasoning", async () => {
  const body = sse({ choices: [{ delta: { content: "hmm, " } }] }, { choices: [{ delta: { content: "ok</think>Answer" }, finish_reason: "stop" }] }, "[DONE]");
  const evs = await collect(parseOpenAIStream(bodyOf(body)));
  expect(evs.slice(0, 4)).toEqual([
    { type: "text", delta: "hmm, " },
    { type: "retro_reasoning" },
    { type: "reasoning", delta: "ok" },
    { type: "text", delta: "Answer" },
  ]);
});

test("chat reports the completion id only for llama.cpp", async () => {
  const body = sse({ id: "c-9", choices: [{ delta: { content: "a" }, finish_reason: "stop" }] }, "[DONE]");
  fakeHttp(200, body);
  const llama = await collect(openaiAdapter.chat(local("http://localhost:8080/v1", "llamacpp"), undefined, plain, new AbortController().signal));
  expect(llama[0]).toEqual({ type: "response_id", id: "c-9" });
  fakeHttp(200, body);
  const hosted = await collect(openaiAdapter.chat(cfg, "k", plain, new AbortController().signal));
  expect(hosted.some((e) => e.type === "response_id")).toBe(false);
});

describe("endReasoning (Answer now)", () => {
  beforeEach(() => __resetReasoningControl());
  const llama = { ...local("http://localhost:8080/v1", "llamacpp"), id: "llama" };

  test("POSTs the control action to the server root", async () => {
    const calls = fakeHttp(200, "{}");
    expect(await endReasoning(llama, undefined, "chatcmpl-1", "qwen3")).toBe("ok");
    const req = calls.find((c) => c.cmd === "stream_request")!.args.req as { url: string; method: string; body: string };
    expect(req.url).toBe("http://localhost:8080/v1/chat/completions/control");
    expect(req.method).toBe("POST");
    expect(JSON.parse(req.body)).toEqual({ id: "chatcmpl-1", action: "reasoning_end", model: "qwen3" });
    expect(reasoningControlSupported(llama)).toBe(true);
  });

  test("404 marks the server unsupported for the session", async () => {
    fakeHttp(404, "Not Found");
    expect(await endReasoning(llama, undefined, "c", "m")).toBe("unsupported");
    expect(reasoningControlSupported(llama)).toBe(false);
    const calls = fakeHttp(200, "{}");
    expect(await endReasoning(llama, undefined, "c", "m")).toBe("unsupported");
    expect(calls).toHaveLength(0);
  });

  test("other failures can be retried; non-llama.cpp providers never call it", async () => {
    fakeHttp(500, "boom");
    expect(await endReasoning(llama, undefined, "c", "m")).toBe("failed");
    expect(reasoningControlSupported(llama)).toBe(true);
    const calls = fakeHttp(200, "{}");
    expect(await endReasoning(cfg, "k", "c", "m")).toBe("unsupported");
    expect(await endReasoning(local("http://localhost:1234/v1", "lmstudio"), undefined, "c", "m")).toBe("unsupported");
    expect(calls).toHaveLength(0);
  });
});

test("id_slot is sent to llama.cpp only", () => {
  expect(buildOpenAIBody({ ...plain, idSlot: 3 }, "llamacpp").id_slot).toBe(3);
  expect(buildOpenAIBody(plain, "llamacpp").id_slot).toBeUndefined();
  for (const flavor of ["generic", "lmstudio"] as const) expect(buildOpenAIBody({ ...plain, idSlot: 3 }, flavor).id_slot).toBeUndefined();
});
