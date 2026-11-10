import { expect, it } from "vitest";
import { fakeHttp } from "../../test/helpers";
import { DEFAULT_SETTINGS } from "../settingsDefaults";
import type { ProviderConfig } from "../types";
import { shouldPreload, warmUp } from "./warmup";

const ollama: ProviderConfig = {
  id: "o",
  kind: "ollama",
  name: "Ollama",
  baseUrl: "http://localhost:11434",
  hasApiKey: false,
  enabled: true,
  models: [{ id: "qwen3:8b", contextLength: 40960, params: { keepAlive: "30m" } }],
};

it("preloads Ollama models unless switched off", () => {
  expect(shouldPreload(ollama, {})).toBe(true);
  expect(shouldPreload({ ...ollama, baseUrl: "https://ollama.com" }, {})).toBe(false);
  expect(shouldPreload(ollama, { preloadOnSelect: false })).toBe(false);
  expect(shouldPreload({ kind: "openai" }, {})).toBe(false);
});

it("loads with the num_ctx and keep_alive the chat will use", async () => {
  const calls = fakeHttp(200, '{"done":true}');
  expect(await warmUp(ollama, "qwen3:8b", DEFAULT_SETTINGS, undefined, { params: { numCtx: 12288 } })).toBe(true);
  const req = calls[0].args.req as { url: string; body: string };
  expect(req.url).toBe("http://localhost:11434/api/generate");
  expect(JSON.parse(req.body)).toEqual({ model: "qwen3:8b", keep_alive: "30m", options: { num_ctx: 12288 } });
});

it("uses the default context window and never throws", async () => {
  const calls = fakeHttp(200, "{}");
  await warmUp(ollama, "qwen3:8b", DEFAULT_SETTINGS);
  expect(JSON.parse((calls[0].args.req as { body: string }).body).options).toEqual({ num_ctx: 8192 });
  fakeHttp(404, '{"error":"model not found"}');
  expect(await warmUp(ollama, "gone", DEFAULT_SETTINGS)).toBe(false);
  expect(await warmUp(ollama, "qwen3:8b", { ...DEFAULT_SETTINGS, preloadOnSelect: false })).toBe(false);
});
