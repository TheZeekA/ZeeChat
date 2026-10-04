vi.mock("../engine/ipc", async (orig) => ({
  ...(await orig<typeof import("../engine/ipc")>()),
  secrets: { get: vi.fn(async () => null), set: vi.fn(), delete: vi.fn() },
  kb: {
    list: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    resetEmbeddings: vi.fn(),
    delete: vi.fn(),
    listDocuments: vi.fn(),
    deleteDocument: vi.fn(),
    setDocumentStatus: vi.fn(),
    prepareDocument: vi.fn(),
    prepareText: vi.fn(),
    pendingChunks: vi.fn(),
    storeEmbeddings: vi.fn(),
    search: vi.fn(),
    getChunks: vi.fn(),
    conversationList: vi.fn(),
    conversationSet: vi.fn(),
  },
}));
vi.mock("../engine/embeddings", async (orig) => ({ ...(await orig<typeof import("../engine/embeddings")>()), embedTexts: vi.fn() }));

import { kb, type KbChunkText, type KbDocument, type KnowledgeBase } from "../engine/ipc";
import { embedTexts } from "../engine/embeddings";
import { DEFAULT_SETTINGS } from "../engine/settingsDefaults";
import type { ProviderConfig } from "../engine/types";
import { EMBED_BATCH, useKnowledge } from "./knowledge";
import { useProviders } from "./providers";
import { useSettings } from "./settings";

const ollama: ProviderConfig = { id: "o", kind: "ollama", name: "Ollama", baseUrl: "http://localhost:11434", hasApiKey: false, enabled: true, models: [] };

const kbRow = (id: string, extra: Partial<KnowledgeBase> = {}): KnowledgeBase => ({
  id,
  name: id,
  embedProviderId: "o",
  embedModel: "nomic-embed-text",
  dims: null,
  ephemeral: false,
  createdAt: 1,
  updatedAt: 1,
  docCount: 0,
  chunkCount: 0,
  embeddedCount: 0,
  ...extra,
});

const doc = (id: string, kbId: string, chunkCount: number): KbDocument => ({ id, kbId, name: `${id}.md`, size: 10, chunkCount, addedAt: 1, status: "indexing", error: null });
const chunks = (docId: string, n: number): KbChunkText[] => Array.from({ length: n }, (_, i) => ({ id: i + 1, docId, text: `chunk ${i}`, heading: i === 0 ? "Intro" : null }));

let rows: KnowledgeBase[];

beforeEach(() => {
  vi.clearAllMocks();
  rows = [kbRow("kb1")];
  useProviders.setState({ providers: [ollama] });
  useSettings.setState({ settings: structuredClone(DEFAULT_SETTINGS) });
  useKnowledge.setState({ kbs: [...rows], docs: {}, progress: {}, busy: {}, loaded: true, chatId: null, chatKbIds: [], error: undefined });
  vi.mocked(kb.list).mockImplementation(async () => [...rows]);
  vi.mocked(kb.listDocuments).mockResolvedValue([doc("d1", "kb1", 20)]);
  vi.mocked(kb.storeEmbeddings).mockResolvedValue(undefined);
  vi.mocked(kb.setDocumentStatus).mockResolvedValue(undefined);
  vi.mocked(kb.conversationSet).mockResolvedValue(undefined);
  vi.mocked(embedTexts).mockImplementation(async (_c, _k, _m, input) => input.map(() => [0.1, 0.2]));
});

test("adding a document chunks it in Rust, embeds in batches with the document prefix and stores vectors", async () => {
  vi.mocked(kb.prepareText).mockResolvedValue({ document: doc("d1", "kb1", 20), chunks: chunks("d1", 20) });
  const progress: Array<Record<string, unknown>> = [];
  const unsub = useKnowledge.subscribe((s) => progress.push({ ...s.progress }));
  await useKnowledge.getState().addText("kb1", "notes.md", "text");
  unsub();

  expect(kb.prepareText).toHaveBeenCalledWith("kb1", "notes.md", "text");
  expect(embedTexts).toHaveBeenCalledTimes(2);
  const [cfg, , model, input] = vi.mocked(embedTexts).mock.calls[0];
  expect(cfg).toBe(ollama);
  expect(model).toBe("nomic-embed-text");
  expect(input).toHaveLength(EMBED_BATCH);
  expect(input[0]).toBe("search_document: Intro\n\nchunk 0");
  expect(vi.mocked(kb.storeEmbeddings).mock.calls.map((c) => c[1].length)).toEqual([16, 4]);
  expect(progress.some((p) => (p.d1 as { done: number } | undefined)?.done === 16)).toBe(true);
  const s = useKnowledge.getState();
  expect(s.progress).toEqual({});
  expect(s.busy).toEqual({});
  expect(s.docs.kb1).toEqual([doc("d1", "kb1", 20)]);
});

test("embedding errors mark the document; cancelling stops between batches", async () => {
  vi.mocked(kb.prepareText).mockResolvedValue({ document: doc("d1", "kb1", 20), chunks: chunks("d1", 20) });
  vi.mocked(embedTexts).mockRejectedValueOnce(new Error("model not found"));
  await useKnowledge.getState().addText("kb1", "a.md", "t");
  expect(kb.setDocumentStatus).toHaveBeenCalledWith("d1", "error", "model not found");
  expect(useKnowledge.getState().error).toBe("model not found");

  vi.clearAllMocks();
  vi.mocked(kb.list).mockImplementation(async () => [...rows]);
  vi.mocked(kb.listDocuments).mockResolvedValue([doc("d1", "kb1", 20)]);
  vi.mocked(kb.setDocumentStatus).mockResolvedValue(undefined);
  vi.mocked(kb.pendingChunks).mockResolvedValue(chunks("d1", 20));
  vi.mocked(embedTexts).mockImplementation(async (_c, _k, _m, input) => {
    useKnowledge.getState().cancel("kb1");
    return input.map(() => [1]);
  });
  await useKnowledge.getState().resume("kb1", "d1");
  expect(kb.storeEmbeddings).not.toHaveBeenCalled();
  expect(kb.setDocumentStatus).toHaveBeenCalledWith("d1", "error", "Indexing cancelled");
});

test("changing the embedding model re-embeds every pending chunk", async () => {
  vi.mocked(kb.update).mockResolvedValue(kbRow("kb1", { embedModel: "bge-m3" }));
  rows = [kbRow("kb1", { embedModel: "bge-m3" })];
  vi.mocked(kb.pendingChunks).mockResolvedValue(chunks("d1", 3));
  await useKnowledge.getState().update("kb1", "kb1", "o", "bge-m3");
  expect(kb.pendingChunks).toHaveBeenCalledWith("kb1", undefined);
  expect(vi.mocked(embedTexts).mock.calls[0][2]).toBe("bge-m3");
  expect(useSettings.getState().settings.knowledge.defaultEmbed).toEqual({ providerId: "o", modelId: "bge-m3" });
  // a rename alone doesn't
  vi.clearAllMocks();
  vi.mocked(kb.update).mockResolvedValue(kbRow("kb1", { name: "x", embedModel: "bge-m3" }));
  await useKnowledge.getState().update("kb1", "x", "o", "bge-m3");
  expect(embedTexts).not.toHaveBeenCalled();
});

test("chat attachments: toggling persists for a chat; a new chat's picks are adopted when it is created", async () => {
  vi.mocked(kb.conversationList).mockResolvedValue(["kb1"]);
  await useKnowledge.getState().syncChat("c1");
  expect(useKnowledge.getState().chatKbIds).toEqual(["kb1"]);
  await useKnowledge.getState().toggleChatKb("kb1");
  expect(kb.conversationSet).toHaveBeenLastCalledWith("c1", []);

  await useKnowledge.getState().syncChat(null);
  await useKnowledge.getState().toggleChatKb("kb1");
  expect(useKnowledge.getState().chatKbIds).toEqual(["kb1"]);
  expect(kb.conversationSet).toHaveBeenCalledTimes(1); // drafts stay in memory
  await useKnowledge.getState().adoptDraft("c2");
  expect(kb.conversationSet).toHaveBeenLastCalledWith("c2", ["kb1"]);
  expect(useKnowledge.getState().chatId).toBe("c2");
});

test("index instead of pasting: a temporary KB with the default embedding model, attached to the chat", async () => {
  const temp = kbRow("tmp", { ephemeral: true, name: "big.pdf" });
  vi.mocked(kb.create).mockResolvedValue(temp);
  vi.mocked(kb.prepareDocument).mockResolvedValue({ document: doc("d9", "tmp", 1), chunks: chunks("d9", 1) });
  vi.mocked(kb.conversationList).mockResolvedValue([]);
  await useKnowledge.getState().syncChat("c1");
  await useKnowledge.getState().indexAttachment({ type: "file", name: "big.pdf", mime: "application/pdf", text: "…", size: 9 }, "C:\\big.pdf");
  // falls back to the newest regular KB's model
  expect(kb.create).toHaveBeenCalledWith("big.pdf", "o", "nomic-embed-text", true);
  expect(kb.conversationSet).toHaveBeenCalledWith("c1", ["tmp"]);
  await vi.waitFor(() => expect(kb.prepareDocument).toHaveBeenCalledWith("tmp", "C:\\big.pdf"));

  useKnowledge.setState({ kbs: [] });
  await expect(
    useKnowledge.getState().indexAttachment({ type: "file", name: "x", mime: "text/plain", text: "x", size: 1 }),
  ).rejects.toThrow(/embedding model/);
});
