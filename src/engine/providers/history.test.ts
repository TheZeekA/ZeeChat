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

// The final request of a turn after its tool budget: tools stay defined (same prompt), calling them is off.
const tools = [{ name: "now", description: "time", parameters: { type: "object", properties: {} } }];
const finalReq: ChatRequest = { ...req, tools, toolChoice: "none" };

test("tool_choice none: each adapter disables tool calls its own way", () => {
  expect(buildOpenAIBody(finalReq).tool_choice).toBe("none");
  expect(buildOpenAIBody(finalReq, "generic").tools).toHaveLength(1);
  // llama.cpp / LM Studio only leave a call unparsed under "none": the tools are left out of the prompt.
  for (const flavor of ["llamacpp", "llamaswap", "lmstudio"] as const) {
    const body = buildOpenAIBody(finalReq, flavor);
    expect(body.tools).toBeUndefined();
    expect(body.tool_choice).toBeUndefined();
  }
  expect(buildAnthropicBody(finalReq)).toMatchObject({ tool_choice: { type: "none" }, tools: [expect.anything()] });
  expect(buildGeminiBody(finalReq)).toMatchObject({ toolConfig: { functionCallingConfig: { mode: "NONE" } } });
  // Ollama has no tool_choice: the definitions are left out instead.
  expect(buildOllamaBody(finalReq).tools).toBeUndefined();
});

test("without toolChoice no adapter sends a tool-choice field", () => {
  const normal = { ...req, tools };
  expect(buildOpenAIBody(normal).tool_choice).toBeUndefined();
  expect(buildAnthropicBody(normal).tool_choice).toBeUndefined();
  expect(buildGeminiBody(normal).toolConfig).toBeUndefined();
  expect(buildOllamaBody(normal).tools).toBeDefined();
});
