import { vi } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";

vi.mock("../../engine/ipc", async (orig) => ({
  ...(await orig<typeof import("../../engine/ipc")>()),
  db: { setSettings: vi.fn().mockResolvedValue(undefined) },
  secrets: { get: vi.fn().mockResolvedValue(null) },
  kb: {
    list: vi.fn(),
    listDocuments: vi.fn(),
    create: vi.fn(),
  },
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn().mockResolvedValue(null) }));
vi.mock("../../engine/embeddings", async (orig) => ({
  ...(await orig<typeof import("../../engine/embeddings")>()),
  listEmbeddingModels: vi.fn().mockResolvedValue(["nomic-embed-text:latest"]),
}));

import { kb, type KnowledgeBase } from "../../engine/ipc";
import { DEFAULT_SETTINGS } from "../../engine/settingsDefaults";
import { useKnowledge } from "../../stores/knowledge";
import { useProviders } from "../../stores/providers";
import { useSettings } from "../../stores/settings";
import { KnowledgeTab } from "./KnowledgeTab";

const base: KnowledgeBase = {
  id: "kb1",
  name: "Handbook",
  embedProviderId: "o",
  embedModel: "nomic-embed-text",
  dims: 768,
  ephemeral: false,
  createdAt: 1,
  updatedAt: 1,
  docCount: 2,
  chunkCount: 12,
  embeddedCount: 10,
};

beforeEach(() => {
  useSettings.setState({ settings: structuredClone(DEFAULT_SETTINGS), loaded: true });
  useProviders.setState({ providers: [{ id: "o", kind: "ollama", name: "Ollama", baseUrl: "http://localhost:11434", hasApiKey: false, enabled: true, models: [] }] });
  useKnowledge.setState({ kbs: [], docs: {}, progress: {}, busy: {}, error: undefined });
  vi.mocked(kb.list).mockResolvedValue([base, { ...base, id: "t", name: "chat-file.pdf", ephemeral: true }]);
  vi.mocked(kb.listDocuments).mockResolvedValue([
    { id: "d1", kbId: "kb1", name: "intro.md", size: 2048, chunkCount: 2, addedAt: 1, status: "ready", error: null },
    { id: "d2", kbId: "kb1", name: "broken.pdf", size: 10, chunkCount: 10, addedAt: 2, status: "error", error: "connection refused" },
  ]);
});

test("lists knowledge bases with document status; temporary ones under Chat attachments", async () => {
  render(<KnowledgeTab />);
  expect(await screen.findByText("Handbook")).toBeInTheDocument();
  expect(await screen.findByText("intro.md")).toBeInTheDocument();
  expect(screen.getByText(/connection refused/)).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Resume indexing broken.pdf" })).toBeInTheDocument();
  expect(screen.getByText(/2 chunks are not embedded yet/)).toBeInTheDocument();
  expect(screen.getByText("chat-file.pdf")).toBeInTheDocument();
});

test("creating a knowledge base picks up the provider's embedding models", async () => {
  vi.mocked(kb.list).mockResolvedValue([]);
  vi.mocked(kb.create).mockResolvedValue({ ...base, id: "new", name: "Notes", docCount: 0, chunkCount: 0, embeddedCount: 0 });
  render(<KnowledgeTab />);
  fireEvent.click(await screen.findByRole("button", { name: /new knowledge base/i }));
  fireEvent.change(screen.getByRole("textbox", { name: "Knowledge base name" }), { target: { value: "Notes" } });
  await waitFor(() => expect((screen.getByRole("combobox", { name: "Embedding model" }) as HTMLInputElement).value).toBe("nomic-embed-text:latest"));
  fireEvent.click(screen.getByRole("button", { name: "Create" }));
  await waitFor(() => expect(kb.create).toHaveBeenCalledWith("Notes", "o", "nomic-embed-text:latest", false));
  expect(useSettings.getState().settings.knowledge.defaultEmbed).toEqual({ providerId: "o", modelId: "nomic-embed-text:latest" });
});
