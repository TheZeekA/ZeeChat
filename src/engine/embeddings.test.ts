import { documentInput, embedPrefix, embedTexts, formatForEmbedding, isEmbeddingModelId, listEmbeddingModels } from "./embeddings";
import { fakeHttp, fakeHttpSequence } from "../test/helpers";
import type { ProviderConfig } from "./types";

const ollama: ProviderConfig = { id: "o", kind: "ollama", name: "Ollama", baseUrl: "http://localhost:11434", hasApiKey: false, enabled: true, models: [] };
const llama: ProviderConfig = { id: "l", kind: "openai", name: "llama", baseUrl: "http://localhost:8080/v1", hasApiKey: false, enabled: true, models: [], flavor: "llamacpp" };

const reqOf = (call: { args: Record<string, unknown> }) => call.args.req as { url: string; method: string; body: string | null };

describe("embedPrefix", () => {
  test("model-specific query and document prefixes", () => {
    expect(embedPrefix("nomic-embed-text:latest", "query")).toBe("search_query: ");
    expect(embedPrefix("nomic-embed-text", "document")).toBe("search_document: ");
    expect(embedPrefix("qwen3-embedding:0.6b", "query")).toBe(
      "Instruct: Given a web search query, retrieve relevant passages that answer the query\nQuery: ",
    );
    expect(embedPrefix("Qwen/Qwen3-Embedding-0.6B-GGUF", "document")).toBe("");
    expect(embedPrefix("embeddinggemma:300m", "query")).toBe("task: search result | query: ");
    expect(embedPrefix("embeddinggemma", "document")).toBe("title: none | text: ");
    expect(embedPrefix("mxbai-embed-large", "query")).toBe("Represent this sentence for searching relevant passages: ");
    expect(embedPrefix("mxbai-embed-large", "document")).toBe("");
    expect(embedPrefix("intfloat/multilingual-e5-large", "query")).toBe("query: ");
    expect(embedPrefix("e5-small-v2", "document")).toBe("passage: ");
    expect(embedPrefix("bge-small-en-v1.5", "query")).toBe("Represent this sentence for searching relevant passages: ");
    expect(embedPrefix("bge-m3", "query")).toBe("");
    expect(embedPrefix("text-embedding-3-small", "query")).toBe("");
    expect(embedPrefix("all-minilm", "document")).toBe("");
  });

  test("formatting helpers", () => {
    expect(formatForEmbedding("nomic-embed-text", "query", "cats?")).toBe("search_query: cats?");
    expect(documentInput("nomic-embed-text", "body", "Guide › Setup")).toBe("search_document: Guide › Setup\n\nbody");
    expect(documentInput("bge-m3", "body", null)).toBe("body");
  });

  test("embedding model ids", () => {
    for (const id of ["nomic-embed-text", "text-embedding-3-large", "bge-m3", "intfloat/e5-base", "all-minilm:l6-v2", "snowflake-arctic-embed", "granite-embedding:30m", "thenlper/gte-small"]) {
      expect(isEmbeddingModelId(id)).toBe(true);
    }
    for (const id of ["llama3.2", "qwen3:8b", "gpt-4o", "gemma3:4b", "phi4"]) expect(isEmbeddingModelId(id)).toBe(false);
  });
});

describe("embedTexts", () => {
  test("Ollama /api/embed", async () => {
    const calls = fakeHttp(200, JSON.stringify({ model: "m", embeddings: [[0.1, 0.2], [0.3, 0.4]] }));
    const v = await embedTexts(ollama, undefined, "nomic-embed-text", ["a", "b"]);
    expect(v).toEqual([[0.1, 0.2], [0.3, 0.4]]);
    const req = reqOf(calls[0]);
    expect(req.url).toBe("http://localhost:11434/api/embed");
    expect(req.method).toBe("POST");
    expect(JSON.parse(req.body!)).toEqual({ model: "nomic-embed-text", input: ["a", "b"] });
  });

  test("OpenAI-compatible /embeddings, ordered by index", async () => {
    const calls = fakeHttp(200, JSON.stringify({ data: [{ index: 1, embedding: [2] }, { index: 0, embedding: [1] }] }));
    const v = await embedTexts(llama, "k", "bge-m3", ["x", "y"]);
    expect(v).toEqual([[1], [2]]);
    const req = reqOf(calls[0]);
    expect(req.url).toBe("http://localhost:8080/v1/embeddings");
    expect(JSON.parse(req.body!)).toEqual({ model: "bge-m3", input: ["x", "y"] });
    expect((calls[0].args.req as { headers: Record<string, string> }).headers.Authorization).toBe("Bearer k");
  });

  test("errors: HTTP failure, wrong count, unsupported provider", async () => {
    fakeHttp(400, JSON.stringify({ error: "model does not support embeddings" }));
    await expect(embedTexts(ollama, undefined, "llama3", ["a"])).rejects.toThrow("does not support embeddings");
    fakeHttp(200, JSON.stringify({ embeddings: [[1]] }));
    await expect(embedTexts(ollama, undefined, "m", ["a", "b"])).rejects.toThrow("1 embeddings for 2 inputs");
    await expect(embedTexts({ ...ollama, kind: "anthropic", name: "Claude" }, undefined, "m", ["a"])).rejects.toThrow("can't compute embeddings");
    expect(await embedTexts(ollama, undefined, "m", [])).toEqual([]);
  });
});

describe("listEmbeddingModels", () => {
  test("Ollama: names that look like embedders plus /api/show 'embedding' capability", async () => {
    const calls = fakeHttpSequence([
      { status: 200, body: JSON.stringify({ models: [{ name: "llama3.2" }, { name: "nomic-embed-text:latest" }, { name: "custom-vec" }] }) },
      { status: 200, body: JSON.stringify({ capabilities: ["completion"] }) },
      { status: 200, body: JSON.stringify({ capabilities: ["embedding"] }) },
    ]);
    const models = await listEmbeddingModels({ ...ollama, id: "o-list" }, undefined);
    expect(models).toEqual(["custom-vec", "nomic-embed-text:latest"]);
    expect(reqOf(calls[0]).url).toBe("http://localhost:11434/api/tags");
    expect(calls.filter((c) => c.cmd === "stream_request" && reqOf(c).url.endsWith("/api/show"))).toHaveLength(2);
  });

  test("OpenAI-compatible: ids that look like embedding models", async () => {
    fakeHttp(200, JSON.stringify({ data: [{ id: "gpt-4o" }, { id: "text-embedding-3-small" }, { id: "nomic-embed-text-v1.5" }] }));
    expect(await listEmbeddingModels(llama)).toEqual(["nomic-embed-text-v1.5", "text-embedding-3-small"]);
  });
});
