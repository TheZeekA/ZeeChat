import { buildOpenAIBody, parseOpenAIStream, openaiAdapter } from "./openai";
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

test("stream that ends without [DONE] still yields done", async () => {
  const s = 'data: {"choices":[{"delta":{"content":"partial"}}]}\n\n';
  const evs = await collect(parseOpenAIStream(bodyOf(s)));
  expect(evs).toEqual([
    { type: "text", delta: "partial" },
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
  expect(evs).toEqual([{ type: "error", status: 401, message: "Incorrect API key" }]);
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
