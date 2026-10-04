// Mock local-model servers for end-to-end smoke tests of the local-LLM features.
//   Ollama     on http://127.0.0.1:11435   (/api/tags, /api/show, /api/ps, /api/chat, /api/generate,
//                                           /api/embed, /api/pull, /api/delete, /api/copy, /api/version)
//   llama.cpp  on http://127.0.0.1:8091    (/props, /tokenize, /models, /v1/models, /v1/chat/completions,
//                                           /v1/chat/completions/control, /completion, /v1/completions,
//                                           /v1/embeddings, /v1/rerank, /slots)
//   llama-swap on http://127.0.0.1:8092    (/v1/models with meta.llamaswap + status, /running with cmd,
//                                           /health, /api/version, POST /api/models/unload[/<id>], GET /unload,
//                                           /upstream/<model>/… and model-routed /v1/chat/completions,
//                                           /completion… forwarded to the llama.cpp handlers; a request for a
//                                           model that isn't running starts it (SWAP_LOAD_MS, default 1500)
//                                           and swaps the running one out)
// Every request (method, path, parsed JSON body) is appended to MOCK_LOG (default ./mock-local.jsonl), so a
// smoke test can assert exactly what the app sent. Ports: OLLAMA_PORT / LLAMA_PORT / SWAP_PORT.
//
// Reply behaviour (keyed on the last user message):
//   "slow"   → prompt progress (llama.cpp) / generation crawl slowly so progress UI can be inspected
//   "long"   → a long reply
//   "stop"   → finish_reason / done_reason "length" (truncated reply → Continue button)
// A trailing assistant message (prefill / continue) is continued: the reply starts after it.
import fs from "node:fs";
import http from "node:http";

const OLLAMA_PORT = Number(process.env.OLLAMA_PORT ?? 11435);
const LLAMA_PORT = Number(process.env.LLAMA_PORT ?? 8091);
const SWAP_PORT = Number(process.env.SWAP_PORT ?? 8092);
const LOG = process.env.MOCK_LOG ?? "mock-local.jsonl";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function log(server, req, body) {
  const line = { t: new Date().toISOString(), server, method: req.method, path: req.url, body };
  fs.appendFileSync(LOG, JSON.stringify(line) + "\n");
}

async function readBody(req) {
  let raw = "";
  for await (const c of req) raw += c;
  if (!raw) return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

const json = (res, code, obj) => {
  res.writeHead(code, { "content-type": "application/json" });
  res.end(JSON.stringify(obj));
};

/** Crude tokenizer: words with their leading whitespace. */
const tokenize = (s) => s.match(/\s*\S+|\s+/g) ?? [];
const countTokens = (s) => Math.max(1, Math.ceil((s ?? "").length / 4));

const contentText = (c) => (typeof c === "string" ? c : Array.isArray(c) ? c.map((p) => p.text ?? "").join(" ") : "");

function replyFor(messages) {
  const last = messages[messages.length - 1];
  const lastUser = [...messages].reverse().find((m) => m.role === "user");
  const text = contentText(lastUser?.content);
  const prefill = last?.role === "assistant" ? contentText(last.content) : "";
  const ctxBlock = /<context/.test(text) ? " I used the provided context (the secret code is ZEBRA-42)." : "";
  let reply = `Mock reply to: "${text.replace(/<context[\s\S]*<\/context>/g, "").trim().slice(0, 50)}".${ctxBlock} Streaming works.`;
  if (/long/i.test(text)) reply += " " + "This sentence pads the reply so it is long. ".repeat(20);
  if (/concise title/i.test(text)) reply = "Mock Chat Title";
  if (prefill) reply = " and so the reply continues after the prefill.";
  return { reply, text, prefill };
}

/** Deterministic pseudo-logprobs for a token: alternatives are the token with a suffix. */
function logprobFor(tok, i) {
  const lp = -((i * 37) % 23) / 10; // 0 … -2.2
  const top = [{ token: tok, logprob: lp }];
  for (let k = 1; k < 5; k++) top.push({ token: `${tok.trimEnd()}${["!", "?", "s", "ly"][k - 1]}`, logprob: lp - k * 0.7 });
  return { token: tok, logprob: lp, bytes: [...Buffer.from(tok, "utf8")], top_logprobs: top };
}

/** Bag-of-words hashed embedding (dims 64) so similar texts are close. */
function embed(s) {
  const v = new Array(64).fill(0);
  for (const w of (s ?? "").toLowerCase().match(/[a-z0-9-]+/g) ?? []) {
    let h = 2166136261;
    for (const ch of w) h = Math.imul(h ^ ch.charCodeAt(0), 16777619);
    v[(h >>> 0) % 64] += 1;
  }
  const n = Math.hypot(...v) || 1;
  return v.map((x) => x / n);
}

// ---- Ollama ------------------------------------------------------------------------------

const ollamaModels = new Map([
  ["qwen3:8b", { size: 5_200_000_000, family: "qwen3", params: "8.2B", quant: "Q4_K_M", caps: ["completion", "tools", "thinking"], ctx: 40960 }],
  ["gpt-oss:20b", { size: 13_000_000_000, family: "gptoss", params: "20.9B", quant: "MXFP4", caps: ["completion", "tools", "thinking"], ctx: 131072, levels: ["low", "medium", "high"] }],
  ["llama3.2:3b", { size: 2_000_000_000, family: "llama", params: "3.2B", quant: "Q4_K_M", caps: ["completion", "tools"], ctx: 131072 }],
  ["nomic-embed-text:latest", { size: 274_000_000, family: "nomic-bert", params: "137M", quant: "F16", caps: ["embedding"], ctx: 2048 }],
]);
const loaded = new Map([["qwen3:8b", { ctx: 8192, until: Date.now() + 5 * 60_000 }]]);

function archInfo(id, m) {
  const arch = m.family;
  return {
    "general.architecture": arch,
    "general.parameter_count": 8_190_735_360,
    [`${arch}.context_length`]: m.ctx,
    [`${arch}.block_count`]: 36,
    [`${arch}.embedding_length`]: 4096,
    [`${arch}.attention.head_count`]: 32,
    [`${arch}.attention.head_count_kv`]: 8,
    [`${arch}.attention.key_length`]: 128,
    [`${arch}.attention.value_length`]: 128,
  };
}

async function ollama(req, res) {
  const url = new URL(req.url, "http://x");
  const body = req.method === "GET" ? undefined : await readBody(req);
  log("ollama", req, body);
  const p = url.pathname;
  if (p === "/" || p === "/api/version") return json(res, 200, p === "/" ? "Ollama is running" : { version: "0.12.3" });
  if (p === "/api/tags") {
    return json(res, 200, {
      models: [...ollamaModels].map(([name, m]) => ({
        name,
        model: name,
        size: m.size,
        digest: "sha256:" + name.length,
        details: { family: m.family, parameter_size: m.params, quantization_level: m.quant, format: "gguf" },
      })),
    });
  }
  if (p === "/api/show") {
    const m = ollamaModels.get(body?.model) ?? ollamaModels.get(body?.model + ":latest");
    if (!m) return json(res, 404, { error: `model '${body?.model}' not found` });
    const out = {
      modelfile: `FROM ${body.model}\nPARAMETER temperature 0.6`,
      template: "{{ .Prompt }}",
      parameters: "temperature 0.6\ntop_k 20",
      details: { family: m.family, parameter_size: m.params, quantization_level: m.quant },
      model_info: archInfo(body.model, m),
      capabilities: m.caps,
    };
    if (m.levels) out.thinking = { values: m.levels, default: "medium" };
    return json(res, 200, out);
  }
  if (p === "/api/ps") {
    return json(res, 200, {
      models: [...loaded].map(([name, l]) => {
        const m = ollamaModels.get(name);
        return { name, model: name, size: m.size + 1_000_000_000, size_vram: Math.round((m.size + 1_000_000_000) * 0.6), context_length: l.ctx, expires_at: new Date(l.until).toISOString() };
      }),
    });
  }
  if (p === "/api/delete") {
    if (!ollamaModels.delete(body?.model)) return json(res, 404, { error: "model not found" });
    loaded.delete(body.model);
    return json(res, 200, {});
  }
  if (p === "/api/copy") {
    const m = ollamaModels.get(body?.source);
    if (!m) return json(res, 404, { error: "model not found" });
    ollamaModels.set(body.destination, { ...m });
    return json(res, 200, {});
  }
  if (p === "/api/pull") {
    res.writeHead(200, { "content-type": "application/x-ndjson" });
    const line = (o) => res.write(JSON.stringify(o) + "\n");
    line({ status: "pulling manifest" });
    const total = 400_000_000;
    for (let c = 0; c <= total; c += 40_000_000) {
      line({ status: "pulling abc123", digest: "sha256:abc123", total, completed: c });
      await sleep(300);
    }
    line({ status: "verifying sha256 digest" });
    line({ status: "writing manifest" });
    line({ status: "success" });
    const name = body?.model?.includes(":") ? body.model : `${body?.model}:latest`;
    ollamaModels.set(name, { size: total, family: "llama", params: "1B", quant: "Q8_0", caps: ["completion"], ctx: 8192 });
    return res.end();
  }
  if (p === "/api/embed") {
    const input = Array.isArray(body?.input) ? body.input : [body?.input];
    return json(res, 200, { model: body?.model, embeddings: input.map(embed) });
  }
  if (p === "/api/generate") {
    const keep = body?.keep_alive;
    if (!body?.prompt) {
      if (keep === 0 || keep === "0") loaded.delete(body.model);
      else loaded.set(body.model, { ctx: body?.options?.num_ctx ?? 4096, until: Date.now() + 5 * 60_000 });
      return json(res, 200, { model: body.model, response: "", done: true, done_reason: keep === 0 ? "unload" : "load" });
    }
    res.writeHead(200, { "content-type": "application/x-ndjson" });
    for (const tok of tokenize(" Once upon a time, the notebook continued the text nicely.")) {
      res.write(JSON.stringify({ model: body.model, response: tok, done: false }) + "\n");
      await sleep(30);
    }
    res.write(JSON.stringify({ model: body.model, response: "", done: true, done_reason: "stop", prompt_eval_count: countTokens(body.prompt), eval_count: 10, eval_duration: 200e6, prompt_eval_duration: 50e6, total_duration: 300e6 }) + "\n");
    return res.end();
  }
  if (p === "/api/chat") {
    const msgs = body?.messages ?? [];
    if (!ollamaModels.has(body?.model)) return json(res, 404, { error: `model "${body?.model}" not found, try pulling it first` });
    const m = ollamaModels.get(body.model);
    if (body.think !== undefined && body.think !== false && !m.caps.includes("thinking")) return json(res, 400, { error: `"${body.model}" does not support thinking` });
    const { reply, text } = replyFor(msgs);
    const slow = /slow/i.test(text);
    loaded.set(body.model, { ctx: body?.options?.num_ctx ?? 4096, until: Date.now() + 5 * 60_000 });
    res.writeHead(200, { "content-type": "application/x-ndjson" });
    const line = (o) => res.write(JSON.stringify({ model: body.model, created_at: new Date().toISOString(), ...o }) + "\n");
    if (slow) await sleep(2500);
    if (body.think) {
      for (const tok of tokenize("Let me think about this step by step. The user wants a reply.")) {
        line({ message: { role: "assistant", content: "", thinking: tok }, done: false });
        await sleep(25);
      }
    }
    let i = 0;
    for (const tok of tokenize(reply)) {
      const chunk = { message: { role: "assistant", content: tok }, done: false };
      if (body.logprobs) chunk.logprobs = [logprobFor(tok, i)];
      line(chunk);
      i++;
      await sleep(slow ? 150 : 20);
    }
    const promptTokens = countTokens(JSON.stringify(msgs));
    const cached = Math.floor(promptTokens * 0.5);
    line({
      message: { role: "assistant", content: "" },
      done: true,
      done_reason: /stop/i.test(text) ? "length" : "stop",
      total_duration: 1_500_000_000,
      load_duration: 900_000_000,
      prompt_eval_count: promptTokens - cached,
      prompt_eval_cached_count: cached,
      prompt_eval_duration: 120_000_000,
      eval_count: i,
      eval_duration: 400_000_000,
    });
    return res.end();
  }
  json(res, 404, { error: "404 page not found" });
}

// ---- llama.cpp -----------------------------------------------------------------------------

const LLAMA_MODEL = "Qwen3-8B-Q4_K_M.gguf";
const LLAMA_CTX = 8192;
const endedReasoning = new Set();

function sseWrite(res, obj) {
  res.write(`data: ${JSON.stringify(obj)}\n\n`);
}

/** `pre`: a request forwarded by the llama-swap mock (body already read, path rewritten). */
async function llama(req, res, pre) {
  const url = new URL(pre?.path ?? req.url, "http://x");
  const body = pre ? pre.body : req.method === "GET" ? undefined : await readBody(req);
  if (!pre) log("llama", req, body);
  const p = url.pathname;
  if (p === "/health") return json(res, 200, { status: "ok" });
  if (p === "/props") {
    return json(res, 200, {
      default_generation_settings: { n_ctx: LLAMA_CTX, params: { temperature: 0.8 } },
      total_slots: 2,
      model_path: `C:/models/${LLAMA_MODEL}`,
      chat_template: "{{ messages }}",
      modalities: { vision: false, audio: false },
      build_info: "b6700-mock",
    });
  }
  if (p === "/models" || p === "/v1/models") {
    return json(res, 200, {
      object: "list",
      data: [
        { id: LLAMA_MODEL, object: "model", owned_by: "llamacpp", meta: { n_ctx_train: 40960, n_params: 8_190_735_360, size: 5_000_000_000 } },
        { id: "bge-reranker-v2-m3", object: "model", owned_by: "llamacpp" },
        { id: "nomic-embed-text-v1.5", object: "model", owned_by: "llamacpp" },
      ],
    });
  }
  if (p === "/tokenize") return json(res, 200, { tokens: tokenize(body?.content ?? "").map((_, i) => i + 1) });
  if (p === "/slots" && req.method === "GET") return json(res, 200, [{ id: 0, n_ctx: LLAMA_CTX / 2, is_processing: false }, { id: 1, n_ctx: LLAMA_CTX / 2, is_processing: false }]);
  if (p.startsWith("/slots/")) {
    const action = url.searchParams.get("action");
    if (action === "save") return json(res, 200, { id_slot: Number(p.split("/")[2]), filename: body?.filename, n_saved: 100, n_written: 4096, timings: { save_ms: 2 } });
    if (action === "restore") return json(res, 200, { id_slot: Number(p.split("/")[2]), filename: body?.filename, n_restored: 100, n_read: 4096, timings: { restore_ms: 2 } });
    return json(res, 200, { id_slot: Number(p.split("/")[2]), n_erased: 0 });
  }
  if (p === "/v1/embeddings" || p === "/embeddings") {
    const input = Array.isArray(body?.input) ? body.input : [body?.input];
    return json(res, 200, { object: "list", model: body?.model, data: input.map((s, index) => ({ object: "embedding", index, embedding: embed(s) })), usage: { prompt_tokens: 1, total_tokens: 1 } });
  }
  if (p === "/v1/rerank" || p === "/rerank") {
    const q = embed(body?.query);
    const results = (body?.documents ?? []).map((d, index) => ({ index, relevance_score: embed(d).reduce((s, x, i) => s + x * q[i], 0) }));
    results.sort((a, b) => b.relevance_score - a.relevance_score);
    return json(res, 200, { model: body?.model, results: results.slice(0, body?.top_n ?? results.length) });
  }
  if (p === "/v1/chat/completions/control") {
    if (body?.action === "reasoning_end") endedReasoning.add(body.id);
    return json(res, 200, { success: true });
  }
  if (p === "/completion" || p === "/v1/completions" || p === "/completions") {
    const legacy = p !== "/completion";
    res.writeHead(200, { "content-type": "text/event-stream" });
    let n = 0;
    for (const tok of tokenize(" and then llama.cpp continued the notebook text.")) {
      sseWrite(res, legacy ? { choices: [{ index: 0, text: tok, finish_reason: null }] } : { content: tok, stop: false });
      n++;
      await sleep(30);
    }
    if (legacy) {
      sseWrite(res, { choices: [{ index: 0, text: "", finish_reason: "stop" }], usage: { prompt_tokens: countTokens(body?.prompt), completion_tokens: n } });
      res.write("data: [DONE]\n\n");
    } else {
      sseWrite(res, { content: "", stop: true, stop_type: "eos", tokens_predicted: n, tokens_evaluated: countTokens(body?.prompt), timings: { prompt_n: countTokens(body?.prompt), prompt_ms: 40, predicted_n: n, predicted_ms: 300, predicted_per_second: n / 0.3, cache_n: 0 } });
    }
    return res.end();
  }
  if (p === "/v1/chat/completions" || p === "/chat/completions") {
    const msgs = body?.messages ?? [];
    const { reply, text } = replyFor(msgs);
    const slow = /slow/i.test(text);
    const id = "chatcmpl-mock" + Date.now();
    const base = { id, object: "chat.completion.chunk", created: Math.floor(Date.now() / 1000), model: LLAMA_MODEL };
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    const promptN = countTokens(JSON.stringify(msgs));
    const cache = Math.floor(promptN / 3);
    if (body.return_progress) {
      const steps = slow ? 12 : 4;
      for (let s = 1; s <= steps; s++) {
        sseWrite(res, { ...base, choices: [], prompt_progress: { total: promptN, cache, processed: cache + Math.round(((promptN - cache) * s) / steps), time_ms: s * 50 } });
        await sleep(slow ? 400 : 60);
      }
    }
    const thinking = body?.chat_template_kwargs?.enable_thinking !== false && /think/i.test(text);
    if (thinking) {
      const steps = tokenize("Reasoning in llama.cpp: considering the question carefully.".repeat(slow ? 4 : 1));
      for (const tok of steps) {
        if (endedReasoning.has(id)) break; // "Answer now" (reasoning control)
        sseWrite(res, { ...base, choices: [{ index: 0, delta: { reasoning_content: tok }, finish_reason: null }] });
        await sleep(slow ? 250 : 25);
      }
    }
    let i = 0;
    for (const tok of tokenize(reply)) {
      const choice = { index: 0, delta: { content: tok }, finish_reason: null };
      if (body.logprobs) choice.logprobs = { content: [logprobFor(tok, i)] };
      sseWrite(res, { ...base, choices: [choice] });
      i++;
      await sleep(slow ? 120 : 20);
    }
    sseWrite(res, {
      ...base,
      choices: [{ index: 0, delta: {}, finish_reason: /stop/i.test(text) ? "length" : "stop" }],
      usage: { prompt_tokens: promptN, completion_tokens: i, total_tokens: promptN + i },
      timings: { cache_n: cache, prompt_n: promptN - cache, prompt_ms: 210.5, prompt_per_second: (promptN - cache) / 0.2105, predicted_n: i, predicted_ms: i * 20, predicted_per_second: 50 },
    });
    res.write("data: [DONE]\n\n");
    return res.end();
  }
  json(res, 404, { error: { code: 404, message: "File Not Found", type: "not_found_error" } });
}

// ---- llama-swap ----------------------------------------------------------------------------
// One llama-server per model, started on demand (any request naming the model, or /upstream/<model>/…),
// swapping out the running one. Upstream requests are answered by the llama.cpp mock above.

const SWAP_LOAD_MS = Number(process.env.SWAP_LOAD_MS ?? 1500);
const swapModels = new Map([
  ["qwen3-8b", { name: "Qwen3 8B (mock)", file: "C:\\models\\Qwen3-8B-Q4_K_M.gguf", ctx: 32768, port: 6101, ctk: "q8_0" }],
  ["gemma3-4b", { name: "Gemma 3 4B (mock)", file: "C:\\models\\gemma-3-4b-it-Q8_0.gguf", ctx: 16384, port: 6102, ctk: "f16" }],
]);
/** model → "starting" | "ready" | "stopping" */
const swapState = new Map([["qwen3-8b", "ready"]]);

const swapCmd = (id) => {
  const m = swapModels.get(id);
  return [
    "C:\\llama\\bin\\llama-server.exe",
    `--port ${m.port}`,
    `--model ${m.file}`,
    `--alias ${id}`,
    `--ctx-size ${m.ctx}`,
    "--n-gpu-layers 999",
    "--flash-attn on",
    `--cache-type-k ${m.ctk}`,
    `--cache-type-v ${m.ctk}`,
    "--jinja",
  ].join("\n");
};

const swapError = (res, code, message) => json(res, code, { src: "llama-swap", error: { code, message, type: "not_found_error" } });

async function swapLoad(id) {
  const state = swapState.get(id);
  if (state === "ready") return;
  if (state === "starting") {
    while (swapState.get(id) === "starting") await sleep(50);
    return;
  }
  for (const other of [...swapState.keys()]) if (other !== id) swapState.delete(other); // swap the others out
  swapState.set(id, "starting");
  await sleep(SWAP_LOAD_MS);
  swapState.set(id, "ready");
}

/** Forwards to the llama.cpp mock as `id`'s llama-server. */
async function swapForward(req, res, id, path, body) {
  await swapLoad(id);
  return llama(req, res, { path, body: body && typeof body === "object" && body.model ? { ...body, model: id } : body });
}

const SWAP_MODEL_ROUTES = new Set(["/v1/chat/completions", "/v1/completions", "/completion", "/infill", "/v1/embeddings", "/v1/rerank", "/rerank", "/v1/reranking", "/reranking"]);

async function llamaSwap(req, res) {
  const url = new URL(req.url, "http://x");
  const body = req.method === "GET" ? undefined : await readBody(req);
  log("swap", req, body);
  const p = url.pathname;
  if (p === "/health") {
    res.writeHead(200, { "content-type": "text/plain" });
    return res.end("OK");
  }
  if (p === "/api/version") return json(res, 200, { build_date: "2026-10-01", commit: "mock", version: "v257" });
  if (p === "/v1/models" || p === "/models") {
    return json(res, 200, {
      object: "list",
      data: [...swapModels].map(([id, m]) => {
        const running = swapState.has(id);
        return {
          id,
          object: "model",
          created: Math.floor(Date.now() / 1000),
          owned_by: "llama-swap",
          name: m.name,
          meta: { llamaswap: { type: "model" }, ...(swapState.get(id) === "ready" ? { n_ctx: m.ctx } : {}) },
          status: { value: running ? "loaded" : "unloaded" },
        };
      }),
    });
  }
  if (p === "/running") {
    return json(res, 200, {
      running: [...swapState].map(([model, state]) => ({ model, state, cmd: swapCmd(model), proxy: `http://127.0.0.1:${swapModels.get(model).port}`, ttl: 0, name: swapModels.get(model).name, description: "" })),
    });
  }
  if ((p === "/api/models/unload" && req.method === "POST") || (p === "/unload" && req.method === "GET")) {
    swapState.clear();
    if (p === "/unload") {
      res.writeHead(200, { "content-type": "text/plain" });
      return res.end("OK");
    }
    return json(res, 200, { msg: "ok" });
  }
  const un = /^\/api\/models\/unload\/(.+)$/.exec(p);
  if (un && req.method === "POST") {
    const id = decodeURIComponent(un[1]);
    if (!swapModels.has(id)) return swapError(res, 404, "model not found");
    swapState.delete(id);
    res.writeHead(200, { "content-type": "text/plain" });
    return res.end("OK");
  }
  const up = /^\/upstream\/([^/]+)(\/.*)?$/.exec(p);
  if (up) {
    const id = decodeURIComponent(up[1]);
    if (!swapModels.has(id)) return swapError(res, 404, `model ${id} not found`);
    return swapForward(req, res, id, (up[2] ?? "/") + url.search, body);
  }
  if (p === "/props") {
    const id = url.searchParams.get("model");
    if (!id) return swapError(res, 404, "no model id could be identified");
    if (!swapModels.has(id)) return swapError(res, 404, `could not find suitable inference handler for ${id}`);
    return swapForward(req, res, id, "/props", undefined);
  }
  if (SWAP_MODEL_ROUTES.has(p) && req.method === "POST") {
    const id = body?.model;
    if (!id) return swapError(res, 400, "missing or invalid 'model' key");
    if (!swapModels.has(id)) return swapError(res, 404, `could not find suitable inference handler for ${id}`);
    return swapForward(req, res, id, p, body);
  }
  return swapError(res, 404, "no model id could be identified");
}

const wrap = (fn) => (req, res) =>
  fn(req, res).catch((e) => {
    console.error(e);
    if (!res.headersSent) json(res, 500, { error: String(e) });
    else res.end();
  });

http.createServer(wrap(ollama)).listen(OLLAMA_PORT, "127.0.0.1", () => console.log(`mock ollama on http://127.0.0.1:${OLLAMA_PORT}`));
http.createServer(wrap(llama)).listen(LLAMA_PORT, "127.0.0.1", () => console.log(`mock llama.cpp on http://127.0.0.1:${LLAMA_PORT}/v1`));
http.createServer(wrap(llamaSwap)).listen(SWAP_PORT, "127.0.0.1", () => console.log(`mock llama-swap on http://127.0.0.1:${SWAP_PORT}/v1`));
