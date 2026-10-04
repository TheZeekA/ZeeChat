import { vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ProviderConfig } from "../../engine/types";

vi.mock("../../engine/ipc", async (orig) => ({
  ...(await orig<typeof import("../../engine/ipc")>()),
  db: { upsertProvider: vi.fn().mockResolvedValue(undefined), setSettings: vi.fn().mockResolvedValue(undefined) },
  system: {
    gpuInfo: vi.fn().mockResolvedValue({
      adapters: [{ name: "NVIDIA GeForce RTX 4070", vendorId: 0x10de, dedicatedVram: 12 * 1024 ** 3, sharedMemory: 16 * 1024 ** 3, budget: 11.5 * 1024 ** 3, currentUsage: 0 }],
      totalRam: 32e9,
      availableRam: 20e9,
    }),
  },
}));

import { ModelsTab, formatCountdown, gpuShareLabel } from "./ModelsTab";
import { useProviders } from "../../stores/providers";
import { useSettings } from "../../stores/settings";
import { DEFAULT_SETTINGS } from "../../engine/settingsDefaults";
import { __clearShowCache } from "../../engine/models/ollama";
import { fakeHttpRoutes, jsonBody, type RoutedRequest } from "../../test/routes";

const ollama: ProviderConfig = {
  id: "o1",
  kind: "ollama",
  name: "Ollama",
  baseUrl: "http://localhost:11434",
  hasApiKey: false,
  enabled: true,
  models: [{ id: "llama3.1:8b", contextLength: 131072 }],
};
const hosted: ProviderConfig = { ...ollama, id: "h", kind: "openai", flavor: "generic", name: "OpenAI", baseUrl: "https://api.openai.com/v1", models: [] };

const LLAMA_INFO = {
  "general.architecture": "llama",
  "llama.block_count": 32,
  "llama.attention.head_count": 32,
  "llama.attention.head_count_kv": 8,
  "llama.embedding_length": 4096,
};

function serveOllama(extra?: (r: RoutedRequest) => ReturnType<Parameters<typeof fakeHttpRoutes>[0]>) {
  return fakeHttpRoutes((r) => {
    const x = extra?.(r);
    if (x) return x;
    if (r.url.endsWith("/api/tags"))
      return jsonBody({
        models: [
          { name: "llama3.1:8b", size: 4.9e9, details: { parameter_size: "8.0B", quantization_level: "Q4_K_M", family: "llama" } },
          { name: "big:70b", size: 40e9, details: { parameter_size: "70.6B", quantization_level: "Q4_K_M", family: "llama" } },
        ],
      });
    if (r.url.endsWith("/api/ps"))
      return jsonBody({ models: [{ name: "llama3.1:8b", size: 6e9, size_vram: 6e9, context_length: 8192, expires_at: new Date(Date.now() + 4 * 60e3 + 30e3).toISOString() }] });
    if (r.url.endsWith("/api/show")) return jsonBody({ template: "{{ .Prompt }}", parameters: "stop \"<|eot_id|>\"", model_info: { ...LLAMA_INFO, "llama.block_count": JSON.parse(r.body ?? "{}").model === "big:70b" ? 80 : 32 } });
    return undefined;
  });
}

beforeEach(() => {
  __clearShowCache();
  useSettings.setState({ settings: structuredClone(DEFAULT_SETTINGS), loaded: true });
  useProviders.setState({ providers: [structuredClone(ollama), hosted], loaded: true });
});

test("helpers", () => {
  expect(formatCountdown(4 * 60e3 + 5e3)).toBe("unloads in 4:05");
  expect(formatCountdown(3600e3 + 61e3)).toBe("unloads in 1:01:01");
  expect(formatCountdown(500 * 365 * 24 * 3600e3)).toBe("kept loaded");
  expect(gpuShareLabel({ sizeBytes: 10, vramBytes: 4.5 })).toBe("45% GPU");
  expect(gpuShareLabel({ sizeBytes: 10, vramBytes: 0 })).toBe("CPU");
  expect(gpuShareLabel({ sizeBytes: 10, vramBytes: 10 })).toBe("100% GPU");
});

test("lists models with loaded state, GPU card and fit badges (local providers only)", async () => {
  serveOllama();
  render(<ModelsTab />);
  const list = await screen.findByRole("list", { name: "Models" });
  await within(list).findByText("llama3.1:8b");
  expect(screen.getByRole("combobox", { name: "Provider" })).toHaveTextContent("Ollama");
  expect(screen.queryByRole("option", { name: "OpenAI" })).toBeNull();
  expect(await screen.findByText("NVIDIA GeForce RTX 4070")).toBeInTheDocument();

  const [big, small] = within(list).getAllByRole("listitem");
  expect(small).toHaveTextContent("100% GPU");
  expect(small).toHaveTextContent(/8,192 ctx/);
  expect(small).toHaveTextContent(/unloads in 4:[23]\d/);
  // 70B at Q4 on a 12 GB card: partial offload. The loaded 8B shows its real GPU share, not the estimate.
  await waitFor(() => expect(within(big).getByText(/Partial offload \(~\d+% on GPU\)/)).toBeInTheDocument());
  expect(within(small).queryByText("Fits on GPU")).toBeNull();
});

test("unloads, loads with the chat's context and deletes after confirming", async () => {
  const reqs = serveOllama((r) => (r.url.endsWith("/api/generate") || r.url.endsWith("/api/delete") ? { body: "{}" } : undefined));
  render(<ModelsTab />);
  await screen.findByText("big:70b");

  fireEvent.click(screen.getByRole("button", { name: "Unload llama3.1:8b" }));
  await waitFor(() => expect(reqs.some((r) => r.url.endsWith("/api/generate") && JSON.parse(r.body!).keep_alive === 0)).toBe(true));

  fireEvent.click(screen.getByRole("button", { name: "Load big:70b" }));
  await waitFor(() => {
    const load = reqs.find((r) => r.url.endsWith("/api/generate") && JSON.parse(r.body!).model === "big:70b");
    expect(load && JSON.parse(load.body!)).toEqual({ model: "big:70b", keep_alive: "5m", options: { num_ctx: 8192 } });
  });

  fireEvent.click(screen.getByRole("button", { name: "Delete big:70b" }));
  expect(reqs.some((r) => r.method === "DELETE")).toBe(false);
  fireEvent.click(screen.getByRole("button", { name: "Delete" }));
  await waitFor(() => expect(reqs.find((r) => r.method === "DELETE")?.body).toBe('{"model":"big:70b"}'));
});

test("shows template and parameters in the info drawer", async () => {
  serveOllama();
  render(<ModelsTab />);
  await screen.findByText("big:70b");
  fireEvent.click(screen.getByRole("button", { name: "Info for llama3.1:8b" }));
  expect(await screen.findByText("{{ .Prompt }}")).toBeInTheDocument();
  expect(screen.getByText('stop "<|eot_id|>"')).toBeInTheDocument();
});

test("pulls with a progress bar", async () => {
  const lines = [
    { status: "pulling manifest" },
    { status: "pulling abc", digest: "sha256:abc", total: 1000, completed: 250 },
    { status: "success" },
  ].map((l) => JSON.stringify(l) + "\n");
  const reqs = serveOllama((r) => (r.url.endsWith("/api/pull") ? { chunks: lines } : undefined));
  render(<ModelsTab />);
  await screen.findByText("big:70b");
  fireEvent.change(screen.getByRole("textbox", { name: "Model to pull" }), { target: { value: "qwen3:8b" } });
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: /pull/i }));
  });
  expect(await screen.findByText("qwen3:8b downloaded.")).toBeInTheDocument();
  expect(JSON.parse(reqs.find((r) => r.url.endsWith("/api/pull"))!.body!)).toEqual({ model: "qwen3:8b", stream: true });
});

test("empty state without local providers", () => {
  useProviders.setState({ providers: [hosted], loaded: true });
  render(<ModelsTab />);
  expect(screen.getByText(/Add an Ollama, llama\.cpp, llama-swap or LM Studio provider/)).toBeInTheDocument();
  expect(screen.queryByRole("list", { name: "Unrecognised local providers" })).toBeNull();
  expect(screen.getByRole("button", { name: /server tips/i })).toBeInTheDocument();
});

test("the KV cache type picker is shown for Ollama", async () => {
  serveOllama();
  render(<ModelsTab />);
  expect(await screen.findByRole("combobox", { name: "KV cache type" })).toHaveValue("f16");
});

test("server tips expand with copy buttons", async () => {
  serveOllama();
  render(<ModelsTab />);
  fireEvent.click(screen.getByRole("button", { name: /server tips/i }));
  expect(screen.getByText("OLLAMA_KV_CACHE_TYPE=q8_0")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Copy OLLAMA_FLASH_ATTENTION=1" })).toBeInTheDocument();
  expect(screen.queryByText("--jinja")).toBeNull();
});
