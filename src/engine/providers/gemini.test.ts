import { buildGeminiBody, parseGeminiStream, geminiAdapter, JSON_TOOLS_NOTICE, SKIP_SIGNATURE } from "./gemini";
import type { ChatRequest, Message, Part, ProviderConfig } from "../types";
import { bodyOf, collect, fakeHttp, fixture } from "../../test/helpers";

const cfg: ProviderConfig = {
  id: "p1",
  kind: "gemini",
  name: "Gemini",
  baseUrl: "https://generativelanguage.googleapis.com",
  hasApiKey: true,
  enabled: true,
  models: [],
};

const mixedReq: ChatRequest = {
  model: "gemini-2.5-flash",
  stream: true,
  system: "be brief",
  temperature: 0.3,
  maxTokens: 200,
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

test("builds generateContent body with system instruction, inline image, function call/response", () => {
  expect(buildGeminiBody(mixedReq)).toEqual({
    systemInstruction: { parts: [{ text: "be brief" }] },
    contents: [
      { role: "user", parts: [{ text: "what" }, { inlineData: { mimeType: "image/png", data: "AAA" } }] },
      // stored without a signature (older chat): Google's documented placeholder
      { role: "model", parts: [{ functionCall: { name: "now", args: {} }, thoughtSignature: SKIP_SIGNATURE }] },
      { role: "user", parts: [{ functionResponse: { name: "now", response: { result: "noon" } } }] },
    ],
    tools: [{ functionDeclarations: [{ name: "now", description: "time", parameters: { type: "object", properties: {} } }] }],
    generationConfig: { temperature: 0.3, maxOutputTokens: 200 },
  });
});

test("thought signatures are sent back unchanged; only the first call of a step gets the placeholder", () => {
  const msg = (role: "user" | "assistant" | "tool", parts: Part[]): Message => ({ id: role + parts.length, conversationId: "c", role, parts, createdAt: 0 });
  const call = (id: string, signature?: string): Part => ({ type: "tool_call", id, name: "web_search", args: { q: id }, status: "done", ...(signature ? { signature } : {}) });
  const body = buildGeminiBody({
    model: "gemini-3-pro",
    stream: true,
    messages: [
      msg("user", [{ type: "text", text: "hi" }]),
      msg("assistant", [{ type: "text", text: "Let me look.", signature: "sigT" }, call("a", "sigA"), call("b")]),
      msg("tool", [{ type: "tool_result", toolCallId: "a", name: "web_search", content: "r" }]),
      msg("assistant", [call("c"), call("d")]),
    ],
  }) as { contents: Array<{ role: string; parts: Record<string, unknown>[] }> };
  expect(body.contents[1].parts).toEqual([
    { text: "Let me look.", thoughtSignature: "sigT" },
    { functionCall: { name: "web_search", args: { q: "a" } }, thoughtSignature: "sigA" },
    { functionCall: { name: "web_search", args: { q: "b" } } },
  ]);
  expect(body.contents[3].parts).toEqual([
    { functionCall: { name: "web_search", args: { q: "c" } }, thoughtSignature: SKIP_SIGNATURE },
    { functionCall: { name: "web_search", args: { q: "d" } } },
  ]);
});

test("parses thought signatures on function calls and on answer text", async () => {
  const s =
    'data: {"candidates":[{"content":{"parts":[{"functionCall":{"name":"web_search","args":{"query":"x"}},"thoughtSignature":"sigA"}]}}]}\n\n' +
    'data: {"candidates":[{"content":{"parts":[{"text":"Done.","thoughtSignature":"sigT"},{"text":"","thoughtSignature":"sigEnd"}]},"finishReason":"STOP"}]}\n\n';
  const evs = await collect(parseGeminiStream(bodyOf(s)));
  expect(evs).toEqual([
    { type: "tool_call", index: 0, id: "gemini_0", name: "web_search", argsDelta: '{"query":"x"}', signature: "sigA" },
    { type: "text", delta: "Done.", signature: "sigT" },
    { type: "text", delta: "", signature: "sigEnd" },
    { type: "done", finishReason: "tool_calls" },
  ]);
});

test("omits optional fields and strips unsupported JSON-schema keys from parameters", () => {
  const body = buildGeminiBody({
    model: "m",
    stream: true,
    tools: [
      {
        name: "calc",
        description: "d",
        parameters: { type: "object", additionalProperties: false, properties: { x: { type: "string", default: "1" } } },
      },
    ],
    messages: [{ id: "u", conversationId: "c", role: "user", createdAt: 1, parts: [{ type: "text", text: "hi" }] }],
  }) as Record<string, unknown>;
  expect(body).toEqual({
    contents: [{ role: "user", parts: [{ text: "hi" }] }],
    tools: [{ functionDeclarations: [{ name: "calc", description: "d", parameters: { type: "object", properties: { x: { type: "string" } } } }] }],
  });
});

test("parses text stream with usage and STOP → stop", async () => {
  const evs = await collect(parseGeminiStream(bodyOf(fixture("gemini-stream.txt"))));
  expect(evs).toEqual([
    { type: "text", delta: "Hel" },
    { type: "text", delta: "lo" },
    { type: "usage", tokensIn: 5, tokensOut: 2 },
    { type: "done", finishReason: "stop" },
  ]);
});

test("parses thought parts as reasoning and functionCall as a complete tool call", async () => {
  const evs = await collect(parseGeminiStream(bodyOf(fixture("gemini-tools-stream.txt"))));
  expect(evs).toEqual([
    { type: "reasoning", delta: "Plan first" },
    { type: "tool_call", index: 0, id: "gemini_0", name: "web_search", argsDelta: '{"query":"rust"}' },
    { type: "usage", tokensIn: 8, tokensOut: 4 },
    { type: "done", finishReason: "tool_calls" },
  ]);
});

test("blocked prompt yields an error event", async () => {
  const s = 'data: {"promptFeedback":{"blockReason":"SAFETY"},"candidates":[]}\n\n';
  const evs = await collect(parseGeminiStream(bodyOf(s)));
  expect(evs[0]).toEqual({ type: "error", message: "Request blocked by Gemini: SAFETY" });
});

test("chat posts to :streamGenerateContent with alt=sse and x-goog-api-key", async () => {
  const calls = fakeHttp(200, fixture("gemini-stream.txt"));
  await collect(geminiAdapter.chat(cfg, "AIza", mixedReq, new AbortController().signal));
  const req = calls[0].args.req as { url: string; headers: Record<string, string> };
  expect(req.url).toBe(
    "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse",
  );
  expect(req.headers["x-goog-api-key"]).toBe("AIza");
});

test("400 becomes an error event with Google's message", async () => {
  fakeHttp(400, '{"error":{"code":400,"message":"API key not valid. Please pass a valid API key.","status":"INVALID_ARGUMENT"}}');
  const evs = await collect(geminiAdapter.chat(cfg, "bad", mixedReq, new AbortController().signal));
  expect(evs).toEqual([{ type: "error", status: 400, message: "API key not valid. Please pass a valid API key." }]);
});

test("listModels keeps generateContent models and strips the models/ prefix", async () => {
  fakeHttp(
    200,
    JSON.stringify({
      models: [
        { name: "models/gemini-2.5-flash", displayName: "Gemini 2.5 Flash", supportedGenerationMethods: ["generateContent"], inputTokenLimit: 1048576 },
        { name: "models/embedding-001", displayName: "Embedding", supportedGenerationMethods: ["embedContent"] },
      ],
    }),
  );
  expect(await geminiAdapter.listModels(cfg, "k")).toEqual([
    { id: "gemini-2.5-flash", label: "Gemini 2.5 Flash", vision: true, tools: true, contextLength: 1048576 },
  ]);
});

test("a reasoning budget becomes thinkingConfig.thinkingBudget (0 turns thinking off)", () => {
  const req = (reasoningBudget?: number): ChatRequest => ({
    model: "gemini-2.5-flash",
    stream: true,
    messages: [{ id: "u", conversationId: "c", role: "user", createdAt: 1, parts: [{ type: "text", text: "hi" }] }],
    ...(reasoningBudget !== undefined ? { reasoningBudget } : {}),
  });
  expect(buildGeminiBody(req(1024)).generationConfig).toEqual({ thinkingConfig: { thinkingBudget: 1024 } });
  expect(buildGeminiBody(req(0)).generationConfig).toEqual({ thinkingConfig: { thinkingBudget: 0 } });
  expect(buildGeminiBody(req()).generationConfig).toBeUndefined();
});

test("maps samplers, stop, seed and JSON output into generationConfig", () => {
  const body = buildGeminiBody({
    model: "gemini-2.5-flash",
    stream: true,
    messages: [{ id: "u", conversationId: "c", role: "user", createdAt: 1, parts: [{ type: "text", text: "hi" }] }],
    topP: 0.9,
    topK: 32,
    presencePenalty: 0.1,
    frequencyPenalty: 0.2,
    seed: 5,
    stop: ["END"],
    minP: 0.05,
    responseFormat: { type: "json_schema", schema: { type: "object", additionalProperties: false, properties: {} } },
  });
  expect(body.generationConfig).toEqual({
    topP: 0.9,
    topK: 32,
    presencePenalty: 0.1,
    frequencyPenalty: 0.2,
    seed: 5,
    stopSequences: ["END"],
    responseMimeType: "application/json",
    responseSchema: { type: "object", properties: {} },
  });
});

test("JSON output mode wins over tools (Gemini rejects both): tools are dropped with a notice", async () => {
  const req: ChatRequest = { ...mixedReq, responseFormat: { type: "json" } };
  const body = buildGeminiBody(req);
  expect(body.tools).toBeUndefined();
  expect((body.generationConfig as Record<string, unknown>).responseMimeType).toBe("application/json");
  expect(buildGeminiBody(mixedReq).tools).toBeDefined();
  fakeHttp(200, fixture("gemini-stream.txt"));
  const evs = await collect(geminiAdapter.chat(cfg, "k", req, new AbortController().signal));
  expect(evs[0]).toEqual({ type: "notice", message: JSON_TOOLS_NOTICE });
});
