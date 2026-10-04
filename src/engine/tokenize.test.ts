import { vi } from "vitest";

vi.mock("./providers/common", async (orig) => ({
  ...(await orig<typeof import("./providers/common")>()),
  fetchJson: vi.fn(),
}));

import { estimateMessageTokens, IMAGE_TOKENS, MESSAGE_OVERHEAD } from "./context";
import { fetchJson } from "./providers/common";
import { __resetTokenizeCache, canTokenize, exactCounter, hashText, primeTokenCounts } from "./tokenize";
import type { Message, ProviderConfig } from "./types";

const cfg: ProviderConfig = {
  id: "llama",
  kind: "openai",
  name: "llama.cpp",
  baseUrl: "http://localhost:8080/v1",
  hasApiKey: false,
  enabled: true,
  models: [],
  flavor: "llamacpp",
};

const msg = (id: string, text: string, extra: Partial<Message> = {}): Message => ({
  id,
  conversationId: "c",
  role: "user",
  createdAt: 1,
  parts: [{ type: "text", text }],
  ...extra,
});

beforeEach(() => {
  __resetTokenizeCache();
  vi.mocked(fetchJson).mockReset();
});

test("only llama.cpp providers tokenize", () => {
  expect(canTokenize(cfg)).toBe(true);
  expect(canTokenize({ ...cfg, flavor: "lmstudio" })).toBe(false);
  expect(canTokenize({ ...cfg, kind: "ollama", flavor: undefined })).toBe(false);
});

test("hashText is stable and text-sensitive", () => {
  expect(hashText("abc")).toBe(hashText("abc"));
  expect(hashText("abc")).not.toBe(hashText("abd"));
});

test("POSTs {content} to {root}/tokenize once per message text and caches the count", async () => {
  vi.mocked(fetchJson).mockResolvedValue({ tokens: [1, 2, 3] });
  const m = msg("u1", "hello");
  expect(await primeTokenCounts(cfg, undefined, "model", [m])).toBe(true);
  expect(fetchJson).toHaveBeenCalledTimes(1);
  const opts = vi.mocked(fetchJson).mock.calls[0][0];
  expect(opts.url).toBe("http://localhost:8080/tokenize");
  expect(opts.method).toBe("POST");
  expect(JSON.parse(opts.body!)).toEqual({ content: "hello" });

  await primeTokenCounts(cfg, undefined, "model", [m]);
  expect(fetchJson).toHaveBeenCalledTimes(1);

  const count = exactCounter(cfg, "model");
  expect(count(m)).toBe(MESSAGE_OVERHEAD + 3);
  // Edited text → new key → estimate until primed again.
  const edited = msg("u1", "hello there, a longer text");
  expect(count(edited)).toBe(estimateMessageTokens(edited));
  // Images are added on top of the text count.
  const withImage = msg("u1", "hello", { parts: [{ type: "text", text: "hello" }, { type: "image", mime: "image/png", data: "x" }] });
  expect(count(withImage)).toBe(MESSAGE_OVERHEAD + 3 + IMAGE_TOKENS);
});

test("a server without /tokenize is remembered as unsupported; transport errors are retried later", async () => {
  vi.mocked(fetchJson).mockRejectedValueOnce(Object.assign(new Error("down"), { kind: "network" }));
  expect(await primeTokenCounts(cfg, undefined, "model", [msg("a", "x")])).toBe(false);
  expect(canTokenize(cfg)).toBe(true);

  vi.mocked(fetchJson).mockRejectedValueOnce(Object.assign(new Error("Not Found"), { status: 404 }));
  expect(await primeTokenCounts(cfg, undefined, "model", [msg("a", "x"), msg("b", "y")])).toBe(false);
  expect(canTokenize(cfg)).toBe(false);
  expect(fetchJson).toHaveBeenCalledTimes(2);
  // Falls back to estimates.
  expect(exactCounter(cfg, "model")(msg("a", "x"))).toBe(estimateMessageTokens(msg("a", "x")));
});

test("an unexpected reply shape also disables tokenizing", async () => {
  vi.mocked(fetchJson).mockResolvedValue({ hello: "world" });
  expect(await primeTokenCounts(cfg, undefined, "model", [msg("a", "x")])).toBe(false);
  expect(canTokenize(cfg)).toBe(false);
});
