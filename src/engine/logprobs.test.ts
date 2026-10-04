import {
  __resetLogprobs,
  alignTokens,
  appendTokens,
  confidenceStats,
  createTokenDecoder,
  finalizeTokens,
  formatPercent,
  MAX_TOKENS_PER_MESSAGE,
  supportsLogprobs,
  tokensText,
} from "./logprobs";
import { buildOllamaBody, ollamaAdapter, parseOllamaStream } from "./providers/ollama";
import { buildOpenAIBody, openaiAdapter, parseOpenAIStream } from "./providers/openai";
import type { ChatRequest, Part, ProviderConfig, StreamEvent, TokenProb } from "./types";
import { bodyOf, collect, fakeHttpSequence } from "../test/helpers";

type TextPart = Extract<Part, { type: "text" }>;
const tok = (t: string, lp = -0.1, top?: TokenProb["top"]): TokenProb => (top ? { t, lp, top } : { t, lp });
const toks = (...ts: string[]) => ts.map((t) => tok(t));
const tokenEvents = (evs: StreamEvent[]) => evs.flatMap((e) => (e.type === "tokens" ? e.tokens : []));
const textOf = (evs: StreamEvent[]) => evs.map((e) => (e.type === "text" ? e.delta : "")).join("");

beforeEach(() => __resetLogprobs());

const req: ChatRequest = {
  model: "m",
  stream: true,
  logprobs: true,
  messages: [{ id: "u", conversationId: "c", role: "user", createdAt: 1, parts: [{ type: "text", text: "hi" }] }],
};

// ---- support and request bodies -------------------------------------------------

test("only Ollama and OpenAI-compatible providers offer logprobs", () => {
  expect(supportsLogprobs({ kind: "ollama" })).toBe(true);
  expect(supportsLogprobs({ kind: "openai" })).toBe(true);
  expect(supportsLogprobs({ kind: "anthropic" })).toBe(false);
  expect(supportsLogprobs({ kind: "gemini" })).toBe(false);
});

test("request bodies carry logprobs + top_logprobs only when asked", () => {
  expect(buildOllamaBody(req)).toMatchObject({ logprobs: true, top_logprobs: 5 });
  for (const flavor of ["llamacpp", "lmstudio", "generic"] as const) {
    expect(buildOpenAIBody(req, flavor)).toMatchObject({ logprobs: true, top_logprobs: 5 });
  }
  const { logprobs: _l, ...plain } = req;
  expect(buildOllamaBody(plain)).not.toHaveProperty("logprobs");
  expect(buildOpenAIBody(plain, "llamacpp")).not.toHaveProperty("top_logprobs");
});

// ---- decoding and alignment -------------------------------------------------------

test("decoder uses bytes so a character split across tokens lands on the token completing it", () => {
  const decode = createTokenDecoder();
  const [a, b] = [...new TextEncoder().encode("é")];
  const out = decode([
    { token: "�", logprob: -0.5, bytes: [a] },
    { token: "�", logprob: -0.01, bytes: [b], top_logprobs: [{ token: "x", logprob: -3 }] },
    { token: "!", logprob: Number.NEGATIVE_INFINITY },
  ]);
  expect(out.map((t) => t.t)).toEqual(["", "é", "!"]);
  expect(out[1].top).toEqual([{ t: "x", lp: -3 }]);
  expect(out[2].lp).toBe(-100); // -Infinity can't be stored as JSON
});

test("alignTokens keeps the suffix that spells the content", () => {
  const t = toks("think", "ing", "Hel", "lo");
  expect(alignTokens(t, "Hello")).toEqual(toks("Hel", "lo"));
  expect(alignTokens(toks("Hel", "lo"), "Hello")).toEqual(toks("Hel", "lo"));
  expect(alignTokens(toks("Hel", "p"), "Hello")).toBeUndefined();
  expect(alignTokens(toks("lo"), "Hello")).toBeUndefined();
  expect(alignTokens([], "x")).toBeUndefined();
});

// ---- Ollama -----------------------------------------------------------------------

const nd = (...objs: unknown[]) => objs.map((o) => JSON.stringify(o)).join("\n") + "\n";
const lp = (token: string, logprob = -0.2, top: Array<[string, number]> = []) => ({
  token,
  logprob,
  bytes: [...new TextEncoder().encode(token)],
  top_logprobs: top.map(([t, l]) => ({ token: t, logprob: l })),
});

test("Ollama: content tokens become tokens events after their text", async () => {
  const evs = await collect(
    parseOllamaStream(
      bodyOf(
        nd(
          { message: { content: "Hel" }, logprobs: [lp("Hel", -0.1, [["Hel", -0.1], ["Hi", -2.5]])] },
          { message: { content: "lo" }, logprobs: [lp("lo", -0.7)] },
          { done: true, done_reason: "stop" },
        ),
      ),
    ),
  );
  const types = evs.map((e) => e.type);
  expect(types.slice(0, 4)).toEqual(["text", "tokens", "text", "tokens"]);
  expect(tokenEvents(evs)).toEqual([
    { t: "Hel", lp: -0.1, top: [{ t: "Hel", lp: -0.1 }, { t: "Hi", lp: -2.5 }] },
    { t: "lo", lp: -0.7 },
  ]);
});

test("Ollama with thinking: thinking-only chunks give no tokens; mixed chunks keep the content tokens", async () => {
  const evs = await collect(
    parseOllamaStream(
      bodyOf(
        nd(
          { message: { thinking: "hmm" }, logprobs: [lp("hmm")] },
          { message: { thinking: " ok", content: "Yes" }, logprobs: [lp(" ok"), lp("Yes")] },
          { message: { content: "!" }, logprobs: [lp("?")] }, // misaligned → dropped
          { done: true },
        ),
      ),
    ),
  );
  expect(tokenEvents(evs).map((t) => t.t)).toEqual(["Yes"]);
});

test("Ollama: content that is <think> reasoning gives no tokens", async () => {
  const evs = await collect(
    parseOllamaStream(bodyOf(nd({ message: { content: "<think>x</think>" }, logprobs: [lp("<think>"), lp("x"), lp("</think>")] }, { done: true }))),
  );
  expect(tokenEvents(evs)).toEqual([]);
});

test("Ollama: a 400 about logprobs is retried without them, with a notice; later requests skip them", async () => {
  const calls = fakeHttpSequence([
    { status: 400, body: '{"error":"invalid option: logprobs"}' },
    { status: 200, body: nd({ message: { content: "ok" } }, { done: true }) },
  ]);
  const cfg: ProviderConfig = { id: "o", kind: "ollama", name: "Ollama", baseUrl: "http://localhost:11434", hasApiKey: false, enabled: true, models: [] };
  const evs = await collect(ollamaAdapter.chat(cfg, undefined, req, new AbortController().signal));
  const bodies = calls.filter((c) => c.cmd === "stream_request").map((c) => JSON.parse((c.args.req as { body: string }).body));
  expect(bodies[0].logprobs).toBe(true);
  expect(bodies[1].logprobs).toBeUndefined();
  expect(bodies[1].top_logprobs).toBeUndefined();
  expect(evs.find((e) => e.type === "notice")).toBeDefined();
  expect(textOf(evs)).toBe("ok");

  const again = fakeHttpSequence([{ status: 200, body: nd({ message: { content: "ok" } }, { done: true }) }]);
  const evs2 = await collect(ollamaAdapter.chat(cfg, undefined, req, new AbortController().signal));
  expect(JSON.parse((again[0].args.req as { body: string }).body).logprobs).toBeUndefined();
  expect(evs2.find((e) => e.type === "notice")).toBeDefined();
});

// ---- OpenAI-compatible -----------------------------------------------------------------

const sse = (...objs: unknown[]) => objs.map((o) => `data: ${typeof o === "string" ? o : JSON.stringify(o)}\n\n`).join("");
const chunk = (content: string | undefined, logprobs?: unknown[], reasoning?: string) => ({
  choices: [{ delta: { ...(content !== undefined ? { content } : {}), ...(reasoning ? { reasoning_content: reasoning } : {}) }, logprobs: logprobs ? { content: logprobs } : null }],
});

test("OpenAI: choices[0].logprobs.content becomes tokens events", async () => {
  const evs = await collect(
    parseOpenAIStream(
      bodyOf(
        sse(
          chunk("The", [{ token: "The", logprob: -0.05, top_logprobs: [{ token: "The", logprob: -0.05 }, { token: "A", logprob: -3.1 }] }]),
          chunk(" cat", [{ token: " cat", logprob: -1.2, bytes: [32, 99, 97, 116], top_logprobs: [] }]),
          { choices: [{ delta: {}, finish_reason: "stop" }] },
          "[DONE]",
        ),
      ),
    ),
  );
  expect(textOf(evs)).toBe("The cat");
  expect(tokenEvents(evs)).toEqual([
    { t: "The", lp: -0.05, top: [{ t: "The", lp: -0.05 }, { t: "A", lp: -3.1 }] },
    { t: " cat", lp: -1.2 },
  ]);
});

test("OpenAI: reasoning_content chunks don't contribute tokens", async () => {
  const evs = await collect(
    parseOpenAIStream(bodyOf(sse(chunk(undefined, [{ token: "plan", logprob: -0.1 }], "plan"), chunk("Hi", [{ token: "Hi", logprob: -0.3 }]), "[DONE]"))),
  );
  expect(tokenEvents(evs).map((t) => t.t)).toEqual(["Hi"]);
});

test("OpenAI: a 400 mentioning logprobs is retried without them", async () => {
  const calls = fakeHttpSequence([
    { status: 400, body: '{"error":{"message":"logprobs is not supported with this model"}}' },
    { status: 200, body: sse(chunk("ok"), "[DONE]") },
  ]);
  const cfg: ProviderConfig = { id: "g", kind: "openai", name: "OpenAI", baseUrl: "https://api.openai.com/v1", hasApiKey: true, enabled: true, models: [], flavor: "generic" };
  const evs = await collect(openaiAdapter.chat(cfg, "k", req, new AbortController().signal));
  const bodies = calls.filter((c) => c.cmd === "stream_request").map((c) => JSON.parse((c.args.req as { body: string }).body));
  expect(bodies).toHaveLength(2);
  expect(bodies[1].logprobs).toBeUndefined();
  expect(evs.filter((e) => e.type === "notice")).toHaveLength(1);
  expect(evs.find((e) => e.type === "error")).toBeUndefined();
});

test("OpenAI: other 400s are not retried", async () => {
  const calls = fakeHttpSequence([{ status: 400, body: '{"error":{"message":"bad temperature"}}' }]);
  const cfg: ProviderConfig = { id: "g2", kind: "openai", name: "X", baseUrl: "http://x/v1", hasApiKey: false, enabled: true, models: [] };
  const evs = await collect(openaiAdapter.chat(cfg, undefined, req, new AbortController().signal));
  expect(calls.filter((c) => c.cmd === "stream_request")).toHaveLength(1);
  expect(evs[0]).toMatchObject({ type: "error", status: 400 });
});

// ---- accumulation -------------------------------------------------------------------

test("appendTokens anchors the first batch at the end of the text (after a prefill)", () => {
  const part: TextPart = { type: "text", text: "Sure, Hello" };
  expect(appendTokens(part, toks("Hel", "lo"), 0)).toBe(2);
  expect(part.tokensStart).toBe(6);
  part.text += " you";
  appendTokens(part, toks(" you"), 2);
  finalizeTokens(part);
  expect(tokensText(part.tokens!)).toBe("Hello you");
  expect(part.tokensTruncated).toBeUndefined();
});

test("appendTokens drops leading tokens that never reached the text (a </think> tag)", () => {
  const part: TextPart = { type: "text", text: "Hi" };
  appendTokens(part, toks("</think>", "Hi"), 0);
  expect(part.tokens!.map((t) => t.t)).toEqual(["Hi"]);
  expect(part.tokensStart).toBeUndefined();
});

test("appendTokens tolerates text the think splitter is still holding back", () => {
  // "a <" streamed; the splitter emitted "a " and holds "<" until it knows it isn't a tag.
  const part: TextPart = { type: "text", text: "a " };
  appendTokens(part, toks("a", " <"), 0);
  part.text += "<b";
  appendTokens(part, toks("b"), 2);
  finalizeTokens(part);
  expect(part.tokens!.map((t) => t.t)).toEqual(["a", " <", "b"]);
  expect(part.tokensTruncated).toBeUndefined();
});

test("a batch that can't be anchored is dropped until one can", () => {
  const part: TextPart = { type: "text", text: "Hello" };
  expect(appendTokens(part, toks("zzz"), 0)).toBe(0);
  expect(part.tokens).toBeUndefined();
});

test("finalizeTokens keeps the matching run and marks the rest truncated", () => {
  const part: TextPart = { type: "text", text: "one two three", tokens: toks("one", " two", " FOUR", " three") };
  finalizeTokens(part);
  expect(part.tokens!.map((t) => t.t)).toEqual(["one", " two"]);
  expect(part.tokensTruncated).toBe(true);
  const none: TextPart = { type: "text", text: "abc", tokens: toks("x"), tokensStart: 0 };
  finalizeTokens(none);
  expect(none).toEqual({ type: "text", text: "abc" });
});

test("the cap stops collection and marks the part truncated", () => {
  const part: TextPart = { type: "text", text: "ab" };
  expect(appendTokens(part, toks("a", "b"), MAX_TOKENS_PER_MESSAGE - 1)).toBe(1);
  expect(part.tokensTruncated).toBe(true);
  expect(appendTokens(part, toks("c"), MAX_TOKENS_PER_MESSAGE)).toBe(0);
  const other: TextPart = { type: "text", text: "x" };
  expect(appendTokens(other, toks("x"), MAX_TOKENS_PER_MESSAGE)).toBe(0);
  expect(other.tokens).toBeUndefined();
});

// ---- stats ---------------------------------------------------------------------------

test("confidence stats and percentages", () => {
  const s = confidenceStats([tok("a", Math.log(0.9)), tok("b", Math.log(0.3)), tok("c", Math.log(0.6))]);
  expect(s.count).toBe(3);
  expect(s.average).toBeCloseTo(0.6);
  expect(s.minimum).toBeCloseTo(0.3);
  expect(s.low).toBe(1);
  expect(formatPercent(0.873)).toBe("87%");
  expect(formatPercent(0.001)).toBe("<1%");
  expect(formatPercent(0.997)).toBe("99%");
  expect(formatPercent(1)).toBe("100%");
});
