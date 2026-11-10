import { vi } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import type { ModelInfo, ProviderConfig } from "../../engine/types";

vi.mock("../../engine/ipc", async (orig) => ({
  ...(await orig<typeof import("../../engine/ipc")>()),
  db: { upsertProvider: vi.fn().mockResolvedValue(undefined), setSettings: vi.fn().mockResolvedValue(undefined) },
  system: {
    gpuInfo: vi.fn().mockResolvedValue({ adapters: [{ name: "GPU", vendorId: 0x10de, dedicatedVram: 8 * 1024 ** 3, sharedMemory: 0, budget: 8 * 1024 ** 3, currentUsage: 0 }] }),
  },
}));

import { ModelSettingsDialog, ModelSettingsHost } from "./ModelSettingsDialog";
import { useProviders } from "../../stores/providers";
import { useSettings } from "../../stores/settings";
import { useUi } from "../../stores/ui";
import { DEFAULT_SETTINGS } from "../../engine/settingsDefaults";
import { db } from "../../engine/ipc";

const qwen: ModelInfo = { id: "qwen3:8b", reasoning: true, contextLength: 40960 };
const ollama: ProviderConfig = {
  id: "p1",
  kind: "ollama",
  name: "Ollama",
  baseUrl: "http://localhost:11434",
  hasApiKey: false,
  enabled: true,
  models: [qwen],
};

beforeEach(() => {
  useSettings.setState({ settings: structuredClone(DEFAULT_SETTINGS), loaded: true });
  useProviders.setState({ providers: [structuredClone(ollama)], loaded: true });
  useUi.setState({ modelSettings: null });
  vi.mocked(db.upsertProvider).mockClear();
});

test("shows the preset, inherited values as placeholders and Ollama-only fields", () => {
  render(<ModelSettingsDialog open onClose={() => {}} provider={ollama} model={qwen} onSave={() => {}} />);
  expect(screen.getByTestId("preset-note")).toHaveTextContent(/Qwen3 preset.*temperature 0\.6/);
  expect(screen.getByLabelText(/^temperature$/i)).toHaveAttribute("placeholder", "0.6");
  expect(screen.getByLabelText(/context length/i)).toHaveAttribute("placeholder", "8192");
  expect(screen.getByLabelText(/keep loaded/i)).toBeInTheDocument();
  expect(screen.getByLabelText(/^thinking$/i)).toBeInTheDocument();
  expect(screen.queryByText(/advanced \(llama\.cpp\)/i)).not.toBeInTheDocument();
});

test("hosted OpenAI-compatible providers only offer standard fields", () => {
  const groq: ProviderConfig = { ...ollama, kind: "openai", flavor: "generic", baseUrl: "https://api.groq.com/openai/v1", models: [{ id: "llama-3.3-70b" }] };
  render(<ModelSettingsDialog open onClose={() => {}} provider={groq} model={groq.models[0]} onSave={() => {}} />);
  expect(screen.getByLabelText(/^top p$/i)).toBeInTheDocument();
  expect(screen.queryByLabelText(/^top k$/i)).not.toBeInTheDocument();
  expect(screen.queryByLabelText(/^min p$/i)).not.toBeInTheDocument();
  expect(screen.queryByLabelText(/keep loaded/i)).not.toBeInTheDocument();
});

test("a reasoning budget is offered for thinking and Gemini models, and saved with the model", async () => {
  const onSave = vi.fn();
  render(<ModelSettingsDialog open onClose={() => {}} provider={ollama} model={qwen} onSave={onSave} />);
  fireEvent.change(screen.getByLabelText(/^reasoning budget$/i), { target: { value: "4000" } });
  fireEvent.click(screen.getByRole("button", { name: /^save$/i }));
  await waitFor(() => expect(onSave).toHaveBeenCalledWith({ reasoningBudget: 4000 }));
});

test("no reasoning budget for models that can't think or servers that can't end thinking; Gemini always", () => {
  const { unmount } = render(<ModelSettingsDialog open onClose={() => {}} provider={ollama} model={{ id: "llama3", reasoning: false }} onSave={() => {}} />);
  expect(screen.queryByLabelText(/^reasoning budget$/i)).not.toBeInTheDocument();
  unmount();
  const groq: ProviderConfig = { ...ollama, kind: "openai", flavor: "generic", baseUrl: "https://api.groq.com/openai/v1", models: [{ id: "o3-mini" }] };
  const second = render(<ModelSettingsDialog open onClose={() => {}} provider={groq} model={groq.models[0]} onSave={() => {}} />);
  expect(screen.queryByLabelText(/^reasoning budget$/i)).not.toBeInTheDocument();
  second.unmount();
  const gemini: ProviderConfig = { ...ollama, kind: "gemini", baseUrl: "https://generativelanguage.googleapis.com", models: [{ id: "gemini-2.5-flash" }] };
  render(<ModelSettingsDialog open onClose={() => {}} provider={gemini} model={gemini.models[0]} onSave={() => {}} />);
  expect(screen.getByLabelText(/^reasoning budget$/i)).toBeInTheDocument();
});

test("edits are saved cleaned; reset all clears them", async () => {
  const onSave = vi.fn();
  const onClose = vi.fn();
  render(<ModelSettingsDialog open onClose={onClose} provider={ollama} model={{ ...qwen, params: { seed: 1 } }} onSave={onSave} />);
  fireEvent.change(screen.getByLabelText(/context length/i), { target: { value: "16384" } });
  fireEvent.change(screen.getByLabelText(/keep loaded/i), { target: { value: "-1" } });
  fireEvent.change(screen.getByLabelText(/^thinking$/i), { target: { value: "off" } });
  fireEvent.change(screen.getByLabelText(/stop sequences/i), { target: { value: "###\n" } });
  fireEvent.click(screen.getByRole("button", { name: /^save$/i }));
  await waitFor(() => expect(onClose).toHaveBeenCalled());
  expect(onSave).toHaveBeenCalledWith({ seed: 1, numCtx: 16384, keepAlive: "-1", think: false, stop: ["###"] });

  onSave.mockClear();
  fireEvent.click(screen.getByRole("button", { name: /reset all/i }));
  fireEvent.click(screen.getByRole("button", { name: /^save$/i }));
  await waitFor(() => expect(onSave).toHaveBeenCalledWith(undefined));
});

test("the store-connected host persists to the provider", async () => {
  useUi.getState().openModelSettings("p1", "qwen3:8b");
  render(<ModelSettingsHost />);
  fireEvent.change(screen.getByLabelText(/^top k$/i), { target: { value: "30" } });
  fireEvent.click(screen.getByRole("button", { name: /^save$/i }));
  await waitFor(() => expect(useUi.getState().modelSettings).toBeNull());
  expect(useProviders.getState().providers[0].models[0].params).toEqual({ topK: 30 });
  expect(db.upsertProvider).toHaveBeenCalled();
});

test("shows the VRAM fit at the effective context length for Ollama models", async () => {
  const { fakeHttpRoutes, jsonBody } = await import("../../test/routes");
  fakeHttpRoutes((r) =>
    r.url.endsWith("/api/show")
      ? jsonBody({ model_info: { "general.architecture": "llama", "llama.block_count": 32, "llama.attention.head_count": 32, "llama.attention.head_count_kv": 8, "llama.embedding_length": 4096 } })
      : r.url.endsWith("/api/ps")
        ? jsonBody({ models: [] })
        : undefined,
  );
  const llama: ModelInfo = { id: "llama3.1:8b", contextLength: 131072, sizeBytes: 4.9e9 };
  render(<ModelSettingsDialog open onClose={() => {}} provider={{ ...ollama, models: [llama] }} model={llama} onSave={() => {}} />);
  expect(await screen.findByText("Fits on GPU")).toBeInTheDocument();
  expect(screen.getByText(/VRAM at 8,192 tokens/)).toBeInTheDocument();
  // 64k context: 8 GiB of KV cache no longer fits an 8 GiB card.
  fireEvent.change(screen.getByLabelText(/context length/i), { target: { value: "65536" } });
  expect(await screen.findByText(/Partial offload/)).toBeInTheDocument();
});
