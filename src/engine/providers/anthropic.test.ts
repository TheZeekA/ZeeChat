import { buildAnthropicBody, parseAnthropicStream, anthropicAdapter } from "./anthropic";
import type { ChatRequest, ProviderConfig } from "../types";
import { bodyOf, chunkedBody, collect, fakeHttp, fixture } from "../../test/helpers";

const cfg: ProviderConfig = {
  id: "p1",
  kind: "anthropic",
  name: "Anthropic",
  baseUrl: "https://api.anthropic.com",
  hasApiKey: true,
  enabled: true,
  models: [],
};

const mixedReq: ChatRequest = {
  model: "claude-sonnet-5",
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

test("builds messages body with system, image, tool_use and tool_result", () => {
  expect(buildAnthropicBody(mixedReq)).toEqual({
    model: "claude-sonnet-5",
    max_tokens: 8192,
    stream: true,
    system: "be brief",
    tools: [{ name: "now", description: "time", input_schema: { type: "object", properties: {} } }],
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: "what" },
          { type: "image", source: { type: "base64", media_type: "image/png", data: "AAA" } },
        ],
      },
      { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "now", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "noon" }] },
    ],
  });
});

test("merges consecutive same-role messages and honours temperature/maxTokens", () => {
  const body = buildAnthropicBody({
    model: "m",
    stream: true,
    temperature: 0.1,
    maxTokens: 300,
    messages: [
      { id: "1", conversationId: "c", role: "user", createdAt: 1, parts: [{ type: "text", text: "a" }] },
      { id: "2", conversationId: "c", role: "user", createdAt: 2, parts: [{ type: "text", text: "b" }] },
      {
        id: "3",
        conversationId: "c",
        role: "assistant",
        createdAt: 3,
        parts: [
          { type: "reasoning", text: "thinking" },
          { type: "text", text: "c" },
        ],
      },
    ],
  }) as { messages: unknown[]; temperature: number; max_tokens: number };
  expect(body.messages).toEqual([
    {
      role: "user",
      content: [
        { type: "text", text: "a" },
        { type: "text", text: "b" },
      ],
    },
    { role: "assistant", content: [{ type: "text", text: "c" }] },
  ]);
  expect(body.temperature).toBe(0.1);
  expect(body.max_tokens).toBe(300);
});

test("parses a text stream with usage and end_turn", async () => {
  const evs = await collect(parseAnthropicStream(chunkedBody(fixture("anthropic-stream.txt"), 11)));
  expect(evs).toEqual([
    { type: "usage", tokensIn: 5 },
    { type: "text", delta: "Hello" },
    { type: "usage", tokensOut: 2 },
    { type: "done", finishReason: "end_turn" },
  ]);
});

test("parses thinking and fragmented tool_use input", async () => {
  const evs = await collect(parseAnthropicStream(bodyOf(fixture("anthropic-tools-stream.txt"))));
  expect(evs).toEqual([
    { type: "usage", tokensIn: 9 },
    { type: "reasoning", delta: "let me search" },
    { type: "tool_call", index: 1, id: "toolu_1", name: "web_search", argsDelta: "" },
    { type: "tool_call", index: 1, argsDelta: '{"query":' },
    { type: "tool_call", index: 1, argsDelta: '"rust"}' },
    { type: "usage", tokensOut: 20 },
    { type: "done", finishReason: "tool_use" },
  ]);
});

test("error event mid-stream becomes an error event", async () => {
  const s = 'event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}\n\n';
  const evs = await collect(parseAnthropicStream(bodyOf(s)));
  expect(evs[0]).toEqual({ type: "error", message: "Overloaded" });
});

test("chat posts to /v1/messages with x-api-key and version headers", async () => {
  const calls = fakeHttp(200, fixture("anthropic-stream.txt"));
  await collect(anthropicAdapter.chat(cfg, "sk-ant", mixedReq, new AbortController().signal));
  const req = calls[0].args.req as { url: string; headers: Record<string, string> };
  expect(req.url).toBe("https://api.anthropic.com/v1/messages");
  expect(req.headers["x-api-key"]).toBe("sk-ant");
  expect(req.headers["anthropic-version"]).toBe("2023-06-01");
});

test("401 becomes an error event with the API message", async () => {
  fakeHttp(401, '{"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}');
  const evs = await collect(anthropicAdapter.chat(cfg, "bad", mixedReq, new AbortController().signal));
  expect(evs).toEqual([{ type: "error", status: 401, message: "API key rejected by Anthropic: invalid x-api-key" }]);
});

test("listModels maps ids and display names with vision and tools", async () => {
  fakeHttp(200, '{"data":[{"id":"claude-sonnet-5","display_name":"Claude Sonnet 5"}]}');
  expect(await anthropicAdapter.listModels(cfg, "k")).toEqual([
    { id: "claude-sonnet-5", label: "Claude Sonnet 5", vision: true, tools: true },
  ]);
});

test("maps top_p, top_k and stop sequences; never seed or local-only params", () => {
  const body = buildAnthropicBody({
    model: "claude-sonnet-5",
    stream: true,
    messages: [{ id: "u", conversationId: "c", role: "user", createdAt: 1, parts: [{ type: "text", text: "hi" }] }],
    topP: 0.9,
    topK: 40,
    stop: ["END"],
    seed: 3,
    minP: 0.1,
    numCtx: 8192,
    keepAlive: "5m",
    reasoning: true,
  });
  expect(body).toMatchObject({ top_p: 0.9, top_k: 40, stop_sequences: ["END"] });
  for (const k of ["seed", "min_p", "num_ctx", "keep_alive", "think", "options"]) expect(body[k]).toBeUndefined();
});
