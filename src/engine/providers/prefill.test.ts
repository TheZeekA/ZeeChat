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

test("canContinue: local servers, older Claude models and Gemini yes; hosted OpenAI-compatible no", () => {
  expect(canContinue({ kind: "ollama" }, "m")).toBe(true);
  expect(canContinue({ kind: "openai", flavor: "llamacpp" }, "m")).toBe(true);
  expect(canContinue({ kind: "openai", flavor: "lmstudio" }, "m")).toBe(true);
  expect(canContinue({ kind: "openai", flavor: "generic" }, "m")).toBe(false);
  expect(canContinue({ kind: "openai" }, "m")).toBe(false);
  expect(canContinue({ kind: "gemini" }, "m")).toBe(true);
  // Claude: prefill works before 4.6 only.
  for (const id of ["claude-3-5-sonnet-20241022", "claude-3-opus-20240229", "claude-3-7-sonnet-latest", "claude-sonnet-4-20250514", "claude-opus-4-0", "claude-opus-4-1-20250805", "claude-sonnet-4-5", "claude-haiku-4-5-20251001", "claude-opus-4-5"]) {
    expect([id, canContinue({ kind: "anthropic" }, id)]).toEqual([id, true]);
  }
  for (const id of ["claude-opus-4-6", "claude-sonnet-4-6", "claude-opus-4-7", "claude-opus-5", "claude-sonnet-5-5", "claude-fable-5", "claude-fable-5-1", "some-new-model"]) {
    expect([id, canContinue({ kind: "anthropic" }, id)]).toEqual([id, false]);
  }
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
