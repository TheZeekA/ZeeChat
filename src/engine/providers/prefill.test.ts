// Assistant prefill ("continue" / "Start reply with…") across adapters.

import type { ChatRequest, Message } from "../types";
import { buildAnthropicBody } from "./anthropic";
import { buildGeminiBody } from "./gemini";
import { canContinue } from "./index";
import { buildOllamaBody } from "./ollama";
import { buildOpenAIBody } from "./openai";

const user: Message = { id: "u", conversationId: "c", role: "user", parts: [{ type: "text", text: "Write a poem" }], createdAt: 1 };
const req = (prefill?: string): ChatRequest => ({ model: "m", stream: true, messages: [user], prefill });
const last = <T,>(xs: T[]) => xs[xs.length - 1];

test("canContinue: local servers, Anthropic and Gemini yes; hosted OpenAI-compatible no", () => {
  expect(canContinue({ kind: "ollama" })).toBe(true);
  expect(canContinue({ kind: "openai", flavor: "llamacpp" })).toBe(true);
  expect(canContinue({ kind: "openai", flavor: "lmstudio" })).toBe(true);
  expect(canContinue({ kind: "openai", flavor: "generic" })).toBe(false);
  expect(canContinue({ kind: "openai" })).toBe(false);
  expect(canContinue({ kind: "anthropic" })).toBe(true);
  expect(canContinue({ kind: "gemini" })).toBe(true);
});

test("Ollama: a trailing assistant message carries the prefill", () => {
  const body = buildOllamaBody(req("Roses are red,"));
  expect(last(body.messages as unknown[])).toEqual({ role: "assistant", content: "Roses are red," });
  expect(last(buildOllamaBody(req()).messages as Array<{ role: string }>).role).toBe("user");
  expect(last(buildOllamaBody(req("")).messages as Array<{ role: string }>).role).toBe("user");
});

test("OpenAI-compatible: prefill only for llama.cpp / LM Studio", () => {
  for (const flavor of ["llamacpp", "lmstudio"] as const) {
    expect(last(buildOpenAIBody(req("Roses"), flavor).messages as unknown[])).toEqual({ role: "assistant", content: "Roses" });
  }
  expect(last(buildOpenAIBody(req("Roses"), "generic").messages as Array<{ role: string }>).role).toBe("user");
});

test("Anthropic: native prefill with trailing whitespace trimmed", () => {
  const body = buildAnthropicBody(req("Roses are red, \n"));
  expect(last(body.messages as unknown[])).toEqual({ role: "assistant", content: [{ type: "text", text: "Roses are red," }] });
  expect(last(buildAnthropicBody(req("  ")).messages as Array<{ role: string }>).role).toBe("user");
});

test("Gemini: prefill is a final model turn", () => {
  const body = buildGeminiBody(req("Roses"));
  expect(last(body.contents as unknown[])).toEqual({ role: "model", parts: [{ text: "Roses" }] });
});
