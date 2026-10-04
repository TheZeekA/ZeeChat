import { buildOllamaBody, ollamaUsage, parseOllamaStream, ollamaAdapter } from "./ollama";
import type { ChatRequest, ProviderConfig } from "../types";
import { bodyOf, collect, fakeHttp, fixture } from "../../test/helpers";
import { __transport, type HttpEvent } from "../http";

const cfg: ProviderConfig = {
  id: "p1",
  kind: "ollama",
  name: "Ollama",
  baseUrl: "http://localhost:11434",
  hasApiKey: false,
  enabled: true,
  models: [],
};

const mixedReq: ChatRequest = {
  model: "llama3",
  stream: true,
  system: "be brief",
  temperature: 0.2,
  maxTokens: 50,
  reasoning: true,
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

test("builds native ollama body with images, tools, options and think", () => {
  expect(buildOllamaBody(mixedReq)).toEqual({
    model: "llama3",
    stream: true,
    messages: [
      { role: "system", content: "be brief" },
      { role: "user", content: "what", images: ["AAA"] },
      { role: "assistant", content: "", tool_calls: [{ function: { name: "now", arguments: {} } }] },
      { role: "tool", content: "noon", tool_name: "now" },
    ],
    tools: [
      {
        type: "function",
        function: { name: "now", description: "time", parameters: { type: "object", properties: {} } },
      },
    ],
    options: { temperature: 0.2, num_predict: 50 },
    think: true,
  });
});

test("omits think, tools and options when not requested", () => {
  const body = buildOllamaBody({
    model: "m",
    stream: true,
    messages: [{ id: "u", conversationId: "c", role: "user", createdAt: 1, parts: [{ type: "text", text: "hi" }] }],
  });
  expect(body).toEqual({ model: "m", stream: true, messages: [{ role: "user", content: "hi" }] });
});

test("reasoning: false sends think: false so thinking models skip thinking", () => {
  const body = buildOllamaBody({
    model: "qwen3",
    stream: true,
    reasoning: false,
    messages: [{ id: "u", conversationId: "c", role: "user", createdAt: 1, parts: [{ type: "text", text: "hi" }] }],
  });
  expect(body.think).toBe(false);
});

test("parses text stream with usage and done", async () => {
  const evs = await collect(parseOllamaStream(bodyOf(fixture("ollama-stream.txt"))));
  expect(evs).toEqual([
    { type: "text", delta: "Hel" },
    { type: "text", delta: "lo" },
    { type: "usage", tokensIn: 5, tokensOut: 2 },
    { type: "done", finishReason: "stop" },
  ]);
});

test("parses tool calls as complete argument objects", async () => {
  const evs = await collect(parseOllamaStream(bodyOf(fixture("ollama-tools-stream.txt"))));
  expect(evs).toEqual([
    { type: "tool_call", index: 0, id: "ollama_0", name: "web_search", argsDelta: '{"query":"rust"}' },
    { type: "done", finishReason: "tool_calls" },
  ]);
});

test("thinking field and <think> tags map to reasoning", async () => {
  const s =
    '{"message":{"role":"assistant","content":"","thinking":"hmm"},"done":false}\n' +
    '{"message":{"role":"assistant","content":"<think>x</think>y"},"done":false}\n' +
    '{"message":{"role":"assistant","content":""},"done":true,"done_reason":"stop"}\n';
  const evs = await collect(parseOllamaStream(bodyOf(s)));
  expect(evs).toEqual([
    { type: "reasoning", delta: "hmm" },
    { type: "reasoning", delta: "x" },
    { type: "text", delta: "y" },
    { type: "done", finishReason: "stop" },
  ]);
});

test("error line inside the stream becomes an error event", async () => {
  const evs = await collect(parseOllamaStream(bodyOf('{"error":"model requires more system memory"}\n')));
  expect(evs[0]).toEqual({ type: "error", message: "model requires more system memory" });
});

test("chat posts to /api/chat and 404 becomes a readable error", async () => {
  const calls = fakeHttp(404, '{"error":"model \'x\' not found, try pulling it first"}');
  const evs = await collect(ollamaAdapter.chat(cfg, undefined, mixedReq, new AbortController().signal));
  expect((calls[0].args.req as { url: string }).url).toBe("http://localhost:11434/api/chat");
  expect(evs).toEqual([{ type: "error", status: 404, message: "model 'x' not found, try pulling it first" }]);
});

test("listModels reads /api/tags and capabilities from /api/show", async () => {
  __transport.createChannel = () => ({ onmessage: () => {} });
  __transport.invoke = async (cmd, args) => {
    if (cmd !== "stream_request") return undefined;
    const req = args.req as { url: string; body?: string };
    const ch = args.onEvent as { onmessage: (e: HttpEvent) => void };
    let body = "";
    if (req.url.endsWith("/api/tags")) {
      body = '{"models":[{"name":"llava:latest"},{"name":"qwen3:8b"}]}';
    } else if (req.url.endsWith("/api/show")) {
      const model = JSON.parse(req.body ?? "{}").model as string;
      body =
        model === "llava:latest"
          ? '{"capabilities":["completion","vision"],"model_info":{"general.architecture":"llama","llama.context_length":4096}}'
          : '{"capabilities":["completion","tools","thinking"],"model_info":{"general.architecture":"qwen3","qwen3.context_length":40960}}';
    }
    await Promise.resolve();
    ch.onmessage({ type: "status", code: 200, headers: {} });
    ch.onmessage({ type: "chunk", data: [...new TextEncoder().encode(body)] });
    ch.onmessage({ type: "done" });
    return undefined;
  };
  const models = await ollamaAdapter.listModels(cfg);
  expect(models).toEqual([
    { id: "llava:latest", vision: true, tools: false, reasoning: false, contextLength: 4096 },
    { id: "qwen3:8b", vision: false, tools: true, reasoning: true, contextLength: 40960 },
  ]);
});

test("listModels records thinking capability as `reasoning`", async () => {
  __transport.createChannel = () => ({ onmessage: () => {} });
  __transport.invoke = async (cmd, args) => {
    if (cmd !== "stream_request") return undefined;
    const req = args.req as { url: string; body?: string };
    const ch = args.onEvent as { onmessage: (e: HttpEvent) => void };
    const body = req.url.endsWith("/api/tags")
      ? '{"models":[{"name":"qwen3:8b"},{"name":"llama3.2"}]}'
      : JSON.parse(req.body ?? "{}").model === "qwen3:8b"
        ? '{"capabilities":["completion","tools","thinking"],"model_info":{}}'
        : '{"capabilities":["completion","tools"],"model_info":{}}';
    await Promise.resolve();
    ch.onmessage({ type: "status", code: 200, headers: {} });
    ch.onmessage({ type: "chunk", data: [...new TextEncoder().encode(body)] });
    ch.onmessage({ type: "done" });
    return undefined;
  };
  const models = await ollamaAdapter.listModels(cfg);
  expect(models.find((m) => m.id === "qwen3:8b")?.reasoning).toBe(true);
  expect(models.find((m) => m.id === "llama3.2")?.reasoning).toBe(false);
});

test("a 400 'does not support thinking' is retried once without think", async () => {
  const { fakeHttpSequence } = await import("../../test/helpers");
  const calls = fakeHttpSequence([
    { status: 400, body: '{"error":"\\"llama3.2\\" does not support thinking"}' },
    { status: 200, body: fixture("ollama-stream.txt") },
  ]);
  const evs = await collect(ollamaAdapter.chat(cfg, undefined, { ...mixedReq, model: "llama3.2" }, new AbortController().signal));
  const bodies = calls.filter((c) => c.cmd === "stream_request").map((c) => JSON.parse((c.args.req as { body: string }).body));
  expect(bodies[0].think).toBe(true);
  expect(bodies[1].think).toBeUndefined();
  expect(evs.find((e) => e.type === "text")).toEqual({ type: "text", delta: "Hel" });
  expect(evs.find((e) => e.type === "error")).toBeUndefined();
});

test("connection refused becomes a friendly can't-reach message", async () => {
  const { fakeHttpFailure } = await import("../../test/helpers");
  fakeHttpFailure("error sending request for url (http://localhost:11434/api/chat): client error (Connect): tcp connect error: No connection could be made (os error 10061)");
  const evs = await collect(ollamaAdapter.chat(cfg, undefined, mixedReq, new AbortController().signal));
  expect(evs[0]).toMatchObject({ type: "error", message: expect.stringMatching(/^Can't reach Ollama at http:\/\/localhost:11434/) });
});

test("usage carries the model's own generation time from eval_duration", async () => {
  const s =
    '{"message":{"role":"assistant","content":"hi"},"done":false}\n' +
    '{"message":{"role":"assistant","content":""},"done":true,"done_reason":"stop","prompt_eval_count":7,"eval_count":30,"eval_duration":1500000000}\n';
  const evs = await collect(parseOllamaStream(bodyOf(s)));
  expect(evs).toContainEqual({ type: "usage", tokensIn: 7, tokensOut: 30, evalMs: 1500 });
});

const hi = [{ id: "u", conversationId: "c", role: "user" as const, createdAt: 1, parts: [{ type: "text" as const, text: "hi" }] }];

test("maps every sampler to options, keep_alive and format to the top level", () => {
  const body = buildOllamaBody({
    model: "qwen3",
    stream: true,
    messages: hi,
    numCtx: 8192,
    temperature: 0.6,
    topP: 0.95,
    topK: 20,
    minP: 0,
    repeatPenalty: 1.1,
    repeatLastN: 64,
    presencePenalty: 0.5,
    frequencyPenalty: 0.2,
    seed: 42,
    stop: ["</s>"],
    maxTokens: 512,
    keepAlive: "30m",
    reasoning: "high",
    responseFormat: { type: "json" },
    // llama.cpp-only knobs are not Ollama options
    dryMultiplier: 0.8,
    xtcProbability: 0.5,
  });
  expect(body.options).toEqual({
    num_ctx: 8192,
    temperature: 0.6,
    top_p: 0.95,
    top_k: 20,
    min_p: 0,
    repeat_penalty: 1.1,
    repeat_last_n: 64,
    presence_penalty: 0.5,
    frequency_penalty: 0.2,
    seed: 42,
    stop: ["</s>"],
    num_predict: 512,
  });
  expect(body.keep_alive).toBe("30m");
  expect(body.think).toBe("high");
  expect(body.format).toBe("json");
  expect(JSON.stringify(body)).not.toMatch(/dry|xtc/);
});

test("keep_alive numbers are sent as numbers (Ollama parses strings as durations) and a schema becomes format", () => {
  const schema = { type: "object", properties: { a: { type: "string" } } };
  const body = buildOllamaBody({ model: "m", stream: true, messages: hi, keepAlive: "-1", responseFormat: { type: "json_schema", schema } });
  expect(body.keep_alive).toBe(-1);
  expect(body.format).toEqual(schema);
  expect(buildOllamaBody({ model: "m", stream: true, messages: hi, keepAlive: "0" }).keep_alive).toBe(0);
});

test("listModels records think levels from /api/show and sizes from /api/tags", async () => {
  __transport.createChannel = () => ({ onmessage: () => {} });
  __transport.invoke = async (cmd, args) => {
    if (cmd !== "stream_request") return undefined;
    const req = args.req as { url: string; body?: string };
    const ch = args.onEvent as { onmessage: (e: HttpEvent) => void };
    const model = JSON.parse(req.body ?? "{}").model as string | undefined;
    const body = req.url.endsWith("/api/tags")
      ? '{"models":[{"name":"gpt-oss:20b","size":13780000000},{"name":"llama3.2"}]}'
      : model === "gpt-oss:20b"
        ? '{"capabilities":["completion","tools","thinking"],"model_info":{},"thinking":{"values":["low","medium","high"],"default":"medium"}}'
        : '{"capabilities":["completion"],"model_info":{},"thinking":{"values":[false]}}';
    await Promise.resolve();
    ch.onmessage({ type: "status", code: 200, headers: {} });
    ch.onmessage({ type: "chunk", data: [...new TextEncoder().encode(body)] });
    ch.onmessage({ type: "done" });
    return undefined;
  };
  const models = await ollamaAdapter.listModels(cfg);
  expect(models).toEqual([
    { id: "gpt-oss:20b", vision: false, tools: true, reasoning: true, thinkLevels: ["low", "medium", "high"], sizeBytes: 13780000000 },
    { id: "llama3.2", vision: false, tools: false, reasoning: false },
  ]);
});

test("final chunk timings: prompt time and speed, load time, total", async () => {
  const s =
    '{"message":{"role":"assistant","content":"hi"},"done":false}\n' +
    '{"message":{"role":"assistant","content":""},"done":true,"done_reason":"stop","prompt_eval_count":2000,"prompt_eval_duration":500000000,' +
    '"eval_count":30,"eval_duration":1500000000,"load_duration":4200000000,"total_duration":6300000000}\n';
  const usage = (await collect(parseOllamaStream(bodyOf(s)))).find((e) => e.type === "usage");
  expect(usage).toEqual({
    type: "usage",
    tokensIn: 2000,
    tokensOut: 30,
    evalMs: 1500,
    promptMs: 500,
    promptTokensPerSecond: 4000,
    loadMs: 4200,
    totalMs: 6300,
  });
});

test("cached prompt tokens are added to tokensIn (prompt_eval_count excludes them)", () => {
  expect(ollamaUsage({ done: true, prompt_eval_count: 50, prompt_eval_cached_count: 950, eval_count: 5 })).toMatchObject({
    tokensIn: 1000,
    cachedTokens: 950,
  });
  expect(ollamaUsage({ done: true, prompt_eval_count: 50, eval_count: 5 })).toEqual({ type: "usage", tokensIn: 50, tokensOut: 5 });
  expect(ollamaUsage({ done: true })).toBeUndefined();
});

test("an orphan </think> (template-opened reasoning) maps to retro_reasoning", async () => {
  const s =
    '{"message":{"role":"assistant","content":"step one "},"done":false}\n' +
    '{"message":{"role":"assistant","content":"two</think>Done"},"done":false}\n' +
    '{"message":{"role":"assistant","content":""},"done":true,"done_reason":"stop"}\n';
  const evs = await collect(parseOllamaStream(bodyOf(s)));
  expect(evs.slice(0, 4)).toEqual([
    { type: "text", delta: "step one " },
    { type: "retro_reasoning" },
    { type: "reasoning", delta: "two" },
    { type: "text", delta: "Done" },
  ]);
});

test("listModels leaves out embedding-only models (they can't chat)", async () => {
  __transport.createChannel = () => ({ onmessage: () => {} });
  __transport.invoke = async (cmd, args) => {
    if (cmd !== "stream_request") return undefined;
    const req = args.req as { url: string; body?: string };
    const ch = args.onEvent as { onmessage: (e: HttpEvent) => void };
    const body = req.url.endsWith("/api/tags")
      ? '{"models":[{"name":"nomic-embed-text:latest"},{"name":"qwen3:8b"}]}'
      : JSON.parse(req.body ?? "{}").model === "qwen3:8b"
        ? '{"capabilities":["completion","tools"],"model_info":{}}'
        : '{"capabilities":["embedding"],"model_info":{}}';
    await Promise.resolve();
    ch.onmessage({ type: "status", code: 200, headers: {} });
    ch.onmessage({ type: "chunk", data: [...new TextEncoder().encode(body)] });
    ch.onmessage({ type: "done" });
    return undefined;
  };
  const models = await ollamaAdapter.listModels(cfg);
  expect(models.map((m) => m.id)).toEqual(["qwen3:8b"]);
});
