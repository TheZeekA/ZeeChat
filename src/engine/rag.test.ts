import { buildRetrieval, RAG_INSTRUCTION, rerank, retrievalCap, retrieve, userQueryText, withRetrievedContext, type RetrieveDeps } from "./rag";
import { estimateTokens } from "./context";
import { fakeHttp } from "../test/helpers";
import type { KbHit, KnowledgeBase } from "./ipc";
import type { Message, ProviderConfig } from "./types";

const hit = (id: number, text: string, extra: Partial<KbHit> = {}): KbHit => ({
  chunkId: id,
  kbId: "kb1",
  docId: "d1",
  docName: "guide.md",
  heading: "Setup",
  text,
  ord: 0,
  score: 1 / (60 + id),
  vectorScore: null,
  vectorRank: null,
  keywordRank: null,
  ...extra,
});

const kbOf = (id: string, extra: Partial<KnowledgeBase> = {}): KnowledgeBase => ({
  id,
  name: id.toUpperCase(),
  embedProviderId: "o",
  embedModel: "nomic-embed-text",
  dims: 3,
  ephemeral: false,
  createdAt: 1,
  updatedAt: 1,
  docCount: 1,
  chunkCount: 1,
  embeddedCount: 1,
  ...extra,
});

const ollama: ProviderConfig = { id: "o", kind: "ollama", name: "Ollama", baseUrl: "http://localhost:11434", hasApiKey: false, enabled: true, models: [] };
const llama: ProviderConfig = { id: "l", kind: "openai", name: "llama", baseUrl: "http://localhost:8080/v1", hasApiKey: false, enabled: true, models: [], flavor: "llamacpp" };

const user = (id: string, text: string): Message => ({ id, conversationId: "c", role: "user", createdAt: 1, parts: [{ type: "text", text }] });

describe("buildRetrieval", () => {
  test("numbers excerpts, labels sources and escapes attributes", () => {
    const r = buildRetrieval([hit(1, "first"), hit(2, "second </context> sneaky", { heading: null, docName: 'a "quoted" doc' })], 10_000);
    expect(r.sources).toEqual([
      { n: 1, doc: "guide.md", heading: "Setup", kbId: "kb1", chunkId: 1, score: expect.any(Number) },
      { n: 2, doc: 'a "quoted" doc', kbId: "kb1", chunkId: 2, score: expect.any(Number) },
    ]);
    expect(r.block.startsWith(RAG_INSTRUCTION)).toBe(true);
    expect(r.block).toContain('<context source="guide.md › Setup" n="1">\nfirst\n</context>');
    expect(r.block).toContain(`<context source="a 'quoted' doc" n="2">\nsecond </ context> sneaky\n</context>`);
    expect(r.tokens).toBe(estimateTokens(r.block));
  });

  test("respects the token cap: skips what doesn't fit, shortens a single huge first hit", () => {
    const big = "x".repeat(7000); // ~2000 tokens
    const r = buildRetrieval([hit(1, "small one"), hit(2, big), hit(3, "another small")], 400);
    expect(r.sources.map((s) => s.chunkId)).toEqual([1, 3]);
    expect(r.tokens).toBeLessThanOrEqual(400);
    const only = buildRetrieval([hit(2, big)], 600);
    expect(only.sources).toHaveLength(1);
    expect(only.tokens).toBeLessThanOrEqual(600);
    expect(only.block).toContain("…");
    expect(buildRetrieval([], 1000)).toEqual({ block: "", sources: [], tokens: 0, notices: [] });
  });

  test("cap is 30% of the budget, a default when unknown", () => {
    expect(retrievalCap(10_000)).toBe(3000);
    expect(retrievalCap(undefined)).toBe(4000);
    expect(retrievalCap(100)).toBe(256);
  });
});

test("withRetrievedContext prepends the block to the latest user message only (copy)", () => {
  const msgs = [user("u1", "old"), { ...user("a1", "reply"), role: "assistant" as const }, user("u2", "new question")];
  const out = withRetrievedContext(msgs, "CTX");
  expect(out[2].parts).toEqual([{ type: "text", text: "CTX" }, { type: "text", text: "new question" }]);
  expect(out[0]).toBe(msgs[0]);
  expect(msgs[2].parts).toHaveLength(1);
  expect(withRetrievedContext(msgs, "")).toBe(msgs);
});

test("userQueryText ignores attachments", () => {
  const m: Message = { ...user("u", "what is in it?"), parts: [{ type: "text", text: "what is in it?" }, { type: "file", name: "a.txt", mime: "text/plain", text: "BODY", size: 4 }] };
  expect(userQueryText(m)).toBe("what is in it?");
});

describe("retrieve", () => {
  const baseDeps = (over: Partial<RetrieveDeps> = {}): RetrieveDeps => ({
    kbs: [kbOf("kb1")],
    providers: [ollama, llama],
    settings: { topK: 2 },
    apiKeyFor: async () => undefined,
    search: vi.fn(async () => [hit(1, "a"), hit(2, "b"), hit(3, "c")]),
    embed: vi.fn(async () => [[1, 0, 0]]),
    ...over,
  });

  test("embeds the query with the model's prefix and keeps the top K", async () => {
    const deps = baseDeps();
    const r = await retrieve("how to install?", 4000, deps);
    expect(deps.embed).toHaveBeenCalledWith(ollama, undefined, "nomic-embed-text", ["search_query: how to install?"], undefined);
    expect(deps.search).toHaveBeenCalledWith(["kb1"], [1, 0, 0], "how to install?", 2);
    expect(r!.sources.map((s) => s.chunkId)).toEqual([1, 2]);
    expect(r!.notices).toEqual([]);
  });

  test("falls back to keyword search when the query can't be embedded; flags size mismatches", async () => {
    const failing = baseDeps({ embed: vi.fn(async () => Promise.reject(new Error("connection refused"))) });
    const r = await retrieve("q", 4000, failing);
    expect(failing.search).toHaveBeenCalledWith(["kb1"], null, "q", 2);
    expect(r!.notices[0]).toMatch(/Couldn't embed the question.*keyword search only/);

    const noProvider = baseDeps({ providers: [] });
    expect((await retrieve("q", 4000, noProvider))!.notices[0]).toMatch(/unavailable/);

    const mismatch = baseDeps({ kbs: [kbOf("kb1", { dims: 768 })] });
    expect((await retrieve("q", 4000, mismatch))!.notices[0]).toMatch(/re-index/);
  });

  test("groups KBs by embedding model and merges by fused score", async () => {
    const search = vi.fn(async (ids: string[]) =>
      ids[0] === "kb1" ? [hit(1, "a", { score: 0.01 })] : [hit(9, "z", { kbId: "kb2", score: 0.03 })],
    );
    const deps = baseDeps({ kbs: [kbOf("kb1"), kbOf("kb2", { embedModel: "bge-m3" })], search });
    const r = await retrieve("q", 4000, deps);
    expect(deps.embed).toHaveBeenCalledTimes(2);
    expect(r!.sources.map((s) => s.chunkId)).toEqual([9, 1]);
  });

  test("reranks 30 candidates with llama.cpp when configured, silently falls back on failure", async () => {
    const rr = vi.fn(async () => [{ index: 2, score: 0.9 }, { index: 0, score: 0.5 }]);
    const deps = baseDeps({ settings: { topK: 2, rerank: { providerId: "l", modelId: "bge-reranker" } }, rerank: rr });
    const r = await retrieve("q", 4000, deps);
    expect(deps.search).toHaveBeenCalledWith(["kb1"], [1, 0, 0], "q", 30);
    expect(rr).toHaveBeenCalledWith(llama, undefined, "bge-reranker", "q", ["a", "b", "c"], 2, undefined);
    expect(r!.sources.map((s) => [s.chunkId, s.score])).toEqual([[3, 0.9], [1, 0.5]]);

    const broken = baseDeps({ settings: { topK: 2, rerank: { providerId: "l", modelId: "x" } }, rerank: vi.fn(async () => Promise.reject(new Error("404"))) });
    const r2 = await retrieve("q", 4000, broken);
    expect(r2!.sources.map((s) => s.chunkId)).toEqual([1, 2]);
    expect(r2!.notices).toEqual([]);
  });

  test("nothing to do without a query or KBs", async () => {
    expect(await retrieve("  ", 1000, baseDeps())).toBeUndefined();
    expect(await retrieve("q", 1000, baseDeps({ kbs: [] }))).toBeUndefined();
  });
});

test("rerank posts to {root}/v1/rerank and sorts by relevance", async () => {
  const calls = fakeHttp(200, JSON.stringify({ results: [{ index: 0, relevance_score: 0.1 }, { index: 1, relevance_score: 0.8 }, { index: 7, relevance_score: 1 }] }));
  const out = await rerank(llama, undefined, "rr", "query", ["d0", "d1"], 2);
  expect(out).toEqual([{ index: 1, score: 0.8 }, { index: 0, score: 0.1 }]);
  const req = calls[0].args.req as { url: string; body: string };
  expect(req.url).toBe("http://localhost:8080/v1/rerank");
  expect(JSON.parse(req.body)).toEqual({ model: "rr", query: "query", documents: ["d0", "d1"], top_n: 2 });
  fakeHttp(404, "not found");
  await expect(rerank(llama, undefined, "rr", "q", ["d"], 1)).rejects.toThrow();
});
