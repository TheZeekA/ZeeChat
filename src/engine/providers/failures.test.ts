// Failure modes consumers hit in the wild: bad keys, no credits, rate limits, outages, dropped
// connections, truncated or malformed streams, user aborts and oversized input. Every adapter must
// turn these into a plain-English error event (or a clean stop), never a crash or raw markup.

import { __transport, type HttpEvent } from "../http";
import { __resetReasoningControl, openaiAdapter } from "./openai";
import { anthropicAdapter } from "./anthropic";
import { geminiAdapter } from "./gemini";
import { ollamaAdapter } from "./ollama";
import type { ChatRequest, Message, ProviderAdapter, ProviderConfig, StreamEvent } from "../types";
import { collect, fakeHttp, fakeHttpFailure, type RecordedCall } from "../../test/helpers";
import { CUT_OFF_MESSAGE, EMPTY_REPLY_MESSAGE, errorMessageFrom } from "./common";

test("an invalid HTML entity in a provider error page is not a crash", () => {
  const body = "<html><title>&#99999999; Bad gateway</title></html>";
  expect(() => errorMessageFrom(500, body)).not.toThrow();
  expect(errorMessageFrom(500, body)).toContain("Bad gateway");
});

interface Case {
  label: string;
  adapter: ProviderAdapter;
  cfg: ProviderConfig;
  /** A normal two-token reply in this provider's wire format, split into chunks. */
  okChunks: string[];
  /** The same reply without the provider's end-of-stream marker. */
  truncatedChunks: string[];
  /** Error body in this provider's real format. */
  errorBody: (message: string, type?: string) => string;
}

const base = (kind: ProviderConfig["kind"], name: string, baseUrl: string): ProviderConfig => ({
  id: `p-${kind}`,
  kind,
  name,
  baseUrl,
  hasApiKey: true,
  enabled: true,
  models: [],
});

const sse = (o: unknown) => `data: ${JSON.stringify(o)}\n\n`;

const CASES: Case[] = [
  {
    label: "openai",
    adapter: openaiAdapter,
    cfg: base("openai", "OpenAI", "https://api.openai.com/v1"),
    okChunks: [
      sse({ choices: [{ delta: { content: "Hel" } }] }),
      sse({ choices: [{ delta: { content: "lo" }, finish_reason: "stop" }] }),
      "data: [DONE]\n\n",
    ],
    truncatedChunks: [sse({ choices: [{ delta: { content: "Hel" } }] }), sse({ choices: [{ delta: { content: "lo" } }] })],
    errorBody: (message, type = "invalid_request_error") => JSON.stringify({ error: { message, type, param: null, code: null } }),
  },
  {
    label: "anthropic",
    adapter: anthropicAdapter,
    cfg: base("anthropic", "Anthropic", "https://api.anthropic.com"),
    okChunks: [
      `event: message_start\n${sse({ type: "message_start", message: { usage: { input_tokens: 3 } } })}`,
      `event: content_block_start\n${sse({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}`,
      `event: content_block_delta\n${sse({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hel" } })}`,
      `event: content_block_delta\n${sse({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "lo" } })}`,
      `event: message_delta\n${sse({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } })}`,
      `event: message_stop\n${sse({ type: "message_stop" })}`,
    ],
    truncatedChunks: [
      `event: message_start\n${sse({ type: "message_start", message: { usage: { input_tokens: 3 } } })}`,
      `event: content_block_start\n${sse({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}`,
      `event: content_block_delta\n${sse({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hel" } })}`,
      `event: content_block_delta\n${sse({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "lo" } })}`,
    ],
    errorBody: (message, type = "invalid_request_error") => JSON.stringify({ type: "error", error: { type, message } }),
  },
  {
    label: "gemini",
    adapter: geminiAdapter,
    cfg: base("gemini", "Gemini", "https://generativelanguage.googleapis.com"),
    okChunks: [
      sse({ candidates: [{ content: { parts: [{ text: "Hel" }] } }] }),
      sse({ candidates: [{ content: { parts: [{ text: "lo" }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 2 } }),
    ],
    truncatedChunks: [sse({ candidates: [{ content: { parts: [{ text: "Hel" }] } }] }), sse({ candidates: [{ content: { parts: [{ text: "lo" }] } }] })],
    errorBody: (message, type = "INVALID_ARGUMENT") => JSON.stringify({ error: { code: 400, message, status: type } }),
  },
  {
    label: "ollama",
    adapter: ollamaAdapter,
    cfg: { ...base("ollama", "Ollama", "http://127.0.0.1:11434"), hasApiKey: false },
    okChunks: [
      `${JSON.stringify({ message: { role: "assistant", content: "Hel" }, done: false })}\n`,
      `${JSON.stringify({ message: { role: "assistant", content: "lo" }, done: false })}\n`,
      `${JSON.stringify({ message: { role: "assistant", content: "" }, done: true, done_reason: "stop", prompt_eval_count: 3, eval_count: 2 })}\n`,
    ],
    truncatedChunks: [
      `${JSON.stringify({ message: { role: "assistant", content: "Hel" }, done: false })}\n`,
      `${JSON.stringify({ message: { role: "assistant", content: "lo" }, done: false })}\n`,
    ],
    errorBody: (message) => JSON.stringify({ error: message }),
  },
];

const msg = (role: Message["role"], parts: Message["parts"], id: string = role): Message => ({ id, conversationId: "c", role, createdAt: 1, parts });

const req = (messages: Message[] = [msg("user", [{ type: "text", text: "hi" }])]): ChatRequest => ({
  model: "test-model",
  stream: true,
  messages,
});

/** Scripts arbitrary transport events; `stall` keeps the stream open until cancel_request arrives. */
function scriptHttp(events: HttpEvent[], opts: { stall?: boolean } = {}): RecordedCall[] {
  const calls: RecordedCall[] = [];
  let channel: { onmessage: (e: HttpEvent) => void } | undefined;
  __transport.createChannel = () => ({ onmessage: () => {} });
  __transport.invoke = async (cmd, args) => {
    calls.push({ cmd, args });
    if (cmd === "stream_request") {
      channel = args.onEvent as { onmessage: (e: HttpEvent) => void };
      for (const e of events) {
        await Promise.resolve();
        channel.onmessage(e);
      }
    } else if (cmd === "cancel_request" && opts.stall) {
      channel?.onmessage({ type: "error", message: "cancelled" });
    }
    return undefined;
  };
  return calls;
}

const enc = (s: string) => [...new TextEncoder().encode(s)];
const chunkEvents = (chunks: string[]): HttpEvent[] => chunks.map((c) => ({ type: "chunk", data: enc(c) }));
const textOf = (events: StreamEvent[]) =>
  events
    .filter((e): e is Extract<StreamEvent, { type: "text" }> => e.type === "text")
    .map((e) => e.delta)
    .join("");
const errorsOf = (events: StreamEvent[]) => events.filter((e): e is Extract<StreamEvent, { type: "error" }> => e.type === "error");

/** A message a consumer can read: non-empty, no markup, no serialised objects, not absurdly long. */
function expectReadable(message: string) {
  expect(message.trim()).not.toBe("");
  expect(message).not.toMatch(/\[object Object\]|undefined|<\/?[a-z][^>]*>/i);
  expect(message.length).toBeLessThan(500);
}

async function runChat(c: Case, r: ChatRequest = req(), signal?: AbortSignal): Promise<StreamEvent[]> {
  return collect(c.adapter.chat(c.cfg, "sk-test", r, signal ?? new AbortController().signal));
}

beforeEach(() => __resetReasoningControl());

describe.each(CASES)("$label adapter", (c) => {
  describe("HTTP error statuses", () => {
    const statuses: Array<{ status: number; message: string; type?: string; expect: RegExp; headers?: Record<string, string> }> = [
      { status: 401, message: "Invalid API key provided", type: "authentication_error", expect: /API key rejected by .*Invalid API key/ },
      { status: 402, message: "You exceeded your current quota, please check your plan and billing details.", type: "insufficient_quota", expect: /quota|billing/ },
      { status: 403, message: "Permission denied for this model", type: "permission_error", expect: /API key rejected by .*Permission denied/ },
      { status: 404, message: "The model `test-model` does not exist", type: "not_found_error", expect: /test-model/ },
      { status: 429, message: "Rate limit reached. Please try again in 20s.", type: "rate_limit_error", expect: /Rate limit/ },
      { status: 429, message: "Rate limit reached.", type: "rate_limit_error", expect: /Rate limit/, headers: { "retry-after": "20" } },
      { status: 500, message: "The server had an error while processing your request.", type: "api_error", expect: /server had an error/ },
      { status: 503, message: "Model is loading, please retry", type: "overloaded_error", expect: /loading/ },
    ];
    test.each(statuses)("$status ($message) becomes a readable error with its status", async (s) => {
      const calls = fakeHttp(s.status, c.errorBody(s.message, s.type), s.headers);
      const events = await runChat(c);
      const errs = errorsOf(events);
      expect(errs).toHaveLength(1);
      expect(errs[0].status).toBe(s.status);
      expect(errs[0].message).toMatch(s.expect);
      expectReadable(errs[0].message);
      // nothing else is shown as if it were a reply
      expect(textOf(events)).toBe("");
      // no retry storm on an error the user has to act on
      expect(calls.filter((x) => x.cmd === "stream_request").length).toBe(1);
    });

    test("plain-text error body keeps its status in the message", async () => {
      fakeHttp(500, "Internal Server Error");
      const [err] = errorsOf(await runChat(c));
      expect(err.message).toBe("HTTP 500: Internal Server Error");
    });

    test("empty error body still says what happened", async () => {
      fakeHttp(503, "");
      const [err] = errorsOf(await runChat(c));
      expect(err.message).toBe("HTTP 503");
    });

    // An HTML error page is reduced to its title (or heading), never the CSS/JS it carries.
    test("Cloudflare 502 HTML page shows no CSS/JS from the page", async () => {
      fakeHttp(502, CLOUDFLARE_502, { "content-type": "text/html" });
      const [err] = errorsOf(await runChat(c));
      expect(err.message).toBe("HTTP 502: Bad gateway");
    });

    test("an HTML page without a title shows its text, minus styles and scripts, with entities decoded", async () => {
      fakeHttp(503, "<html><head><style>p{color:red}</style></head><body><script>var x=1;</script><p>Service&nbsp;down &amp; out</p></body></html>");
      const [err] = errorsOf(await runChat(c));
      expect(err.message).toBe("HTTP 503: Service down & out");
    });

    test("Cloudflare 502 HTML page shows the status and no raw tags", async () => {
      fakeHttp(502, CLOUDFLARE_502, { "content-type": "text/html" });
      const [err] = errorsOf(await runChat(c));
      expect(err.message).toMatch(/^HTTP 502/);
      expect(err.message).not.toMatch(/<\/?[a-z]/i);
      expect(err.message.length).toBeLessThanOrEqual(310);
    });
  });

  describe("transport failures", () => {
    test("connection refused names the provider and its address", async () => {
      fakeHttpFailure(
        `error sending request for url (${c.cfg.baseUrl}/x): client error (Connect): tcp connect error: No connection could be made because the target machine actively refused it. (os error 10061)`,
      );
      const [err] = errorsOf(await runChat(c));
      expect(err.message).toMatch(new RegExp(`^Can't reach ${c.cfg.name} at ${c.cfg.baseUrl.replace(/[.]/g, "\\.")}`));
      expect(err.message).toMatch(/is the server running\?/);
      expect(err.message).not.toMatch(/error sending request|os error|tcp connect/);
    });

    test("DNS failure names the provider", async () => {
      fakeHttpFailure(`error sending request for url (${c.cfg.baseUrl}/x): client error (Connect): dns error: No such host is known. (os error 11001)`);
      const [err] = errorsOf(await runChat(c));
      expect(err.message).toMatch(new RegExp(`^Can't reach ${c.cfg.name}`));
      expect(err.message).toMatch(/couldn't be found; check the URL/);
      expect(err.message).not.toMatch(/os error|dns error/);
    });

    test("mid-stream drop keeps the text so far, then surfaces an error", async () => {
      scriptHttp([
        { type: "status", code: 200, headers: {} },
        ...chunkEvents(c.okChunks.slice(0, c.label === "anthropic" ? 3 : 1)),
        { type: "error", message: "error decoding response body: connection reset" },
      ]);
      const events: StreamEvent[] = [];
      let thrown: unknown;
      try {
        for await (const e of c.adapter.chat(c.cfg, "k", req(), new AbortController().signal)) events.push(e);
      } catch (e) {
        thrown = e;
      }
      expect(textOf(events)).toBe("Hel");
      // The adapter throws the transport error; the runner turns it into the reply's error (runner.failures.test.ts).
      const errMessage = errorsOf(events)[0]?.message ?? (thrown as Error | undefined)?.message;
      expect(errMessage).toBe(`Connection to ${c.cfg.name} lost mid-reply (connection reset)`);
      expect(events.some((e) => e.type === "done")).toBe(false);
    });

    // A connection closed before the provider's end marker ([DONE] / message_stop / finishReason /
    // done:true) must not look like a complete reply.
    test("stream closed before the end marker is not reported as a normal finish", async () => {
      scriptHttp([{ type: "status", code: 200, headers: {} }, ...chunkEvents(c.truncatedChunks), { type: "done" }]);
      const events = await runChat(c);
      expect(textOf(events)).toBe("Hello");
      expect(errorsOf(events).map((e) => e.message)).toEqual([CUT_OFF_MESSAGE]);
      expect(events.some((e) => e.type === "done")).toBe(false);
    });

    test("stream closed before the end marker keeps all the text", async () => {
      scriptHttp([{ type: "status", code: 200, headers: {} }, ...chunkEvents(c.truncatedChunks), { type: "done" }]);
      expect(textOf(await runChat(c))).toBe("Hello");
    });

    test("a malformed line in the middle is skipped, the rest still streams", async () => {
      const garbage = c.label === "ollama" ? "{not json\n" : "data: {not json\n\n";
      scriptHttp([
        { type: "status", code: 200, headers: {} },
        ...chunkEvents([c.okChunks[0], garbage, ...c.okChunks.slice(1)]),
        { type: "done" },
      ]);
      const events = await runChat(c);
      expect(textOf(events)).toBe("Hello");
      expect(errorsOf(events)).toEqual([]);
    });

    test("chunks split at every byte still parse", async () => {
      const all = c.okChunks.join("");
      scriptHttp([{ type: "status", code: 200, headers: {} }, ...[...enc(all)].map((b): HttpEvent => ({ type: "chunk", data: [b] })), { type: "done" }]);
      expect(textOf(await runChat(c))).toBe("Hello");
    });

    // An empty 200 body (proxy or server that closes immediately) must not become a blank reply.
    test("empty 200 body is reported as an error, not a blank reply", async () => {
      scriptHttp([{ type: "status", code: 200, headers: {} }, { type: "done" }]);
      const events = await runChat(c);
      expect(errorsOf(events).map((e) => e.message)).toEqual([EMPTY_REPLY_MESSAGE]);
    });

    test("a 200 carrying a JSON error object instead of a stream surfaces that error", async () => {
      // Proxies (LiteLLM, OpenRouter, Ollama) sometimes answer 200 with a single error object.
      const body = c.label === "ollama" ? `${c.errorBody("model 'x' not found")}\n` : `data: ${c.errorBody("model 'x' not found")}\n\n`;
      scriptHttp([{ type: "status", code: 200, headers: {} }, ...chunkEvents([body]), { type: "done" }]);
      const events = await runChat(c);
      const errs = errorsOf(events);
      expect(errs).toHaveLength(1);
      expect(errs[0].message).toMatch(/model 'x' not found/);
      expectReadable(errs[0].message);
    });

    // A 200 with a bare (non-SSE) JSON error body — what OpenRouter/LiteLLM and some llama.cpp builds
    // send — has no `data:` prefix; the SSE parsers must still surface it.
    // (Ollama is NDJSON, so a bare JSON body is already its normal format: covered by the test above.)
    test.skipIf(c.label === "ollama")("a 200 with a bare JSON error body (no data: prefix) surfaces that error", async () => {
      scriptHttp([{ type: "status", code: 200, headers: { "content-type": "application/json" } }, ...chunkEvents([c.errorBody("upstream failed")]), { type: "done" }]);
      const errs = errorsOf(await runChat(c));
      expect(errs[0]?.message).toMatch(/upstream failed/);
    });
  });

  describe("user abort", () => {
    test("abort before the response: no error event, cancel sent to Rust", async () => {
      const ac = new AbortController();
      ac.abort();
      const calls = scriptHttp([{ type: "error", message: "cancelled" }]);
      const events = await runChat(c, req(), ac.signal);
      expect(calls.some((x) => x.cmd === "cancel_request")).toBe(true);
      // openStream reports this as error "cancelled"; the runner checks signal.aborted and shows "aborted".
      for (const e of errorsOf(events)) expect(e.message).toBe("cancelled");
    });

    test("abort mid-stream: cancel_request sent, text so far kept, stream ends", async () => {
      const ac = new AbortController();
      const calls = scriptHttp([{ type: "status", code: 200, headers: {} }, ...chunkEvents(c.okChunks.slice(0, c.label === "anthropic" ? 3 : 1))], {
        stall: true,
      });
      const events: StreamEvent[] = [];
      let thrown: unknown;
      try {
        for await (const e of c.adapter.chat(c.cfg, "k", req(), ac.signal)) {
          events.push(e);
          if (e.type === "text") ac.abort();
        }
      } catch (e) {
        thrown = e;
      }
      expect(calls.some((x) => x.cmd === "cancel_request")).toBe(true);
      expect(textOf(events)).toBe("Hel");
      // The transport raises AppError("cancelled"); the runner maps it to finishReason "aborted".
      if (thrown) expect((thrown as { kind?: string }).kind).toBe("cancelled");
    });
  });

  describe("huge input", () => {
    test("a 200k-character user message and a 1 MB tool result are sent intact", async () => {
      const big = "lorem ipsum ".repeat(200_000 / 12);
      const toolResult = "x".repeat(1024 * 1024);
      const calls = fakeHttp(200, c.okChunks.join(""));
      const events = await runChat(
        c,
        req([
          msg("user", [{ type: "text", text: big }], "u1"),
          msg("assistant", [{ type: "tool_call", id: "t1", name: "fetch_url", args: { url: "https://e.com" }, status: "done" }], "a1"),
          msg("tool", [{ type: "tool_result", toolCallId: "t1", name: "fetch_url", content: toolResult }], "t1"),
        ]),
      );
      expect(textOf(events)).toBe("Hello");
      const sent = (calls.find((x) => x.cmd === "stream_request")!.args.req as { body: string }).body;
      expect(sent.length).toBeGreaterThan(big.length + toolResult.length);
      expect(sent).toContain(toolResult);
      expect(() => JSON.parse(sent)).not.toThrow();
    });
  });
});

const CLOUDFLARE_502 = `<!DOCTYPE html>
<!--[if lt IE 7]> <html class="no-js ie6 oldie" lang="en-US"> <![endif]-->
<html class="no-js" lang="en-US">
<head>
<title>api.example.com | 502: Bad gateway</title>
<meta charset="UTF-8" />
<style>body{margin:0;padding:0}#cf-wrapper .cf-error-overview{padding:2rem}.cf-highlight{background:#ffd}</style>
<script>(function(){window._cf_chl_opt={cvId:'3',cType:'managed'};var a=document.createElement('script');})();</script>
</head>
<body>
<div id="cf-wrapper"><div class="cf-error-overview"><h1><span class="cf-error-type">Bad gateway</span> <span class="cf-error-code">Error code 502</span></h1>
<p>The web server reported a bad gateway error.</p></div></div>
</body>
</html>`;
