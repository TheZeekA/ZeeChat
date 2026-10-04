// Prior reasoning must never be re-sent: it wastes context and breaks the prompt-cache prefix.

import { buildAnthropicBody } from "./anthropic";
import { buildGeminiBody } from "./gemini";
import { buildOllamaBody } from "./ollama";
import { buildOpenAIBody } from "./openai";
import type { ChatRequest, Message } from "../types";

const history: Message[] = [
  { id: "u1", conversationId: "c", role: "user", createdAt: 1, parts: [{ type: "text", text: "What is 2+2?" }] },
  {
    id: "a1",
    conversationId: "c",
    role: "assistant",
    createdAt: 2,
    parts: [
      { type: "reasoning", text: "SECRET-CHAIN-OF-THOUGHT" },
      { type: "text", text: "It is 4." },
    ],
  },
  { id: "u2", conversationId: "c", role: "user", createdAt: 3, parts: [{ type: "text", text: "And 3+3?" }] },
];

const req: ChatRequest = { model: "m", stream: true, messages: history, system: "Be terse." };

test.each([
  ["openai (generic)", () => buildOpenAIBody(req)],
  ["openai (llama.cpp)", () => buildOpenAIBody(req, "llamacpp")],
  ["ollama", () => buildOllamaBody(req)],
  ["anthropic", () => buildAnthropicBody(req)],
  ["gemini", () => buildGeminiBody(req)],
])("%s: reasoning parts from earlier turns are not sent", (_name, build) => {
  const body = JSON.stringify(build());
  expect(body).not.toContain("SECRET-CHAIN-OF-THOUGHT");
  expect(body).toContain("It is 4.");
});
