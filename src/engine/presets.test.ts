import { findPreset, presetParams } from "./presets";

test.each([
  ["qwen3:8b", "qwen3"],
  ["Qwen/Qwen3-30B-A3B-Thinking-2507", "qwen3-thinking"],
  ["qwen3-235b-a22b-instruct-2507", "qwen3-instruct"],
  ["qwen3-coder:30b", "qwen3-coder"],
  ["qwen3.5:27b", "qwen3.5"],
  ["qwen3.5-coder", "qwen3.5-coder"],
  ["qwq:32b", "qwq"],
  ["deepseek-r1:14b", "deepseek-r1"],
  ["DeepSeek-R1-Distill-Llama-8B", "deepseek-r1"],
  ["gpt-oss:20b", "gpt-oss"],
  ["gemma3:12b", "gemma"],
  ["google/gemma-3-27b-it", "gemma"],
  ["mistral-small3.2:24b", "mistral"],
  ["ministral-8b", "mistral"],
  ["magistral:24b", "magistral"],
  ["llama3.1:8b", "llama3"],
  ["meta-llama/Llama-3.3-70B-Instruct", "llama3"],
  ["glm-4.6", "glm4"],
  ["phi4:14b", "phi4"],
])("%s → %s", (id, preset) => {
  expect(findPreset(id)?.id).toBe(preset);
});

test("unknown families get no preset", () => {
  expect(findPreset("gpt-4o")).toBeUndefined();
  expect(findPreset("claude-sonnet-5")).toBeUndefined();
  expect(findPreset("some-finetune")).toBeUndefined();
});

test("recommended values", () => {
  expect(findPreset("qwen3:8b")?.params).toEqual({ temperature: 0.6, topP: 0.95, topK: 20, minP: 0 });
  expect(findPreset("gemma3")?.params).toEqual({ temperature: 1.0, topP: 0.95, topK: 64, minP: 0.01 });
  expect(findPreset("mistral-small")?.params).toEqual({ temperature: 0.15 });
  expect(findPreset("deepseek-r1:7b")?.foldSystemPrompt).toBe(true);
});

test("presetParams picks the non-thinking variant only when thinking is explicitly off", () => {
  const qwen = findPreset("qwen3:8b");
  expect(presetParams(qwen, false)).toEqual({ temperature: 0.7, topP: 0.8, topK: 20, minP: 0 });
  expect(presetParams(qwen, true).temperature).toBe(0.6);
  expect(presetParams(qwen, undefined).temperature).toBe(0.6);
  expect(presetParams(findPreset("gemma3"), false).temperature).toBe(1.0);
  expect(presetParams(undefined, true)).toEqual({});
});
