import { vi } from "vitest";
import { render, screen, fireEvent, waitFor, within } from "@testing-library/react";

vi.mock("../../engine/ipc", async (orig) => ({
  ...(await orig<typeof import("../../engine/ipc")>()),
  db: { upsertProvider: vi.fn().mockResolvedValue(undefined) },
  secrets: { set: vi.fn().mockResolvedValue(undefined), get: vi.fn().mockResolvedValue(null), delete: vi.fn().mockResolvedValue(undefined) },
}));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn() }));

import { ProviderForm } from "./ProviderForm";
import { useProviders } from "../../stores/providers";
import { secrets } from "../../engine/ipc";

beforeEach(() => {
  useProviders.setState({
    providers: [],
    loaded: true,
    testConnection: vi.fn().mockResolvedValue({ ok: true, message: "Connected. 2 models available." }),
    refreshModels: vi.fn().mockResolvedValue([
      { id: "gpt-4o", vision: true, tools: true },
      { id: "gpt-4.1-mini", vision: true, tools: true },
    ]),
  } as never);
  vi.mocked(secrets.set).mockClear();
  // In-memory Credential Manager so saved keys read back.
  const vault = new Map<string, string>();
  vi.mocked(secrets.set).mockImplementation(async (k: string, v: string) => void vault.set(k, v));
  vi.mocked(secrets.get).mockImplementation(async (k: string) => vault.get(k) ?? null);
});

test("stored header values are not shown in the edit form", () => {
  useProviders.setState({
    providers: [
      { id: "p1", kind: "openai", name: "Custom", baseUrl: "https://x/v1", hasApiKey: false, enabled: true, models: [], headers: { Authorization: "Bearer sk-secret" } },
    ],
    loaded: true,
  });
  render(<ProviderForm providerId="p1" onDone={() => {}} />);
  const textarea = screen.getByLabelText(/extra headers/i) as HTMLTextAreaElement;
  expect(textarea.value).toContain("Authorization");
  expect(textarea.value).not.toContain("sk-secret");
});

test("choosing the Ollama preset fills the base URL and offers the key as optional", () => {
  render(<ProviderForm onDone={() => {}} />);
  fireEvent.change(screen.getByLabelText(/preset/i), { target: { value: "ollama" } });
  expect(screen.getByLabelText(/base url/i)).toHaveValue("http://localhost:11434");
  expect(screen.getByLabelText(/^name/i)).toHaveValue("Ollama");
  expect(screen.getByLabelText(/api key \(optional\)/i)).toBeInTheDocument();
});

test("every preset offers an API key field, required for hosted ones", () => {
  render(<ProviderForm onDone={() => {}} />);
  for (const id of ["ollama", "ollamacloud", "llamacpp", "llamaswap", "lmstudio", "openai", "anthropic", "gemini", "openrouter", "groq", "mistral", "deepseek", "xai", "together", "custom"]) {
    fireEvent.change(screen.getByLabelText(/preset/i), { target: { value: id } });
    const label = (screen.getByLabelText(/api key/i) as HTMLInputElement).labels![0].textContent!;
    const hosted = !["ollama", "llamacpp", "llamaswap", "lmstudio", "custom"].includes(id);
    expect(label.includes("optional"), id).toBe(!hosted);
  }
});

test("the Ollama Cloud preset points at ollama.com and saves the key", async () => {
  const onDone = vi.fn();
  render(<ProviderForm onDone={onDone} />);
  fireEvent.change(screen.getByLabelText(/preset/i), { target: { value: "ollamacloud" } });
  expect(screen.getByLabelText(/base url/i)).toHaveValue("https://ollama.com");
  expect(screen.getByLabelText(/api type/i)).toHaveValue("ollama");
  expect(screen.getByRole("button", { name: /get a key/i })).toBeInTheDocument();
  fireEvent.change(screen.getByLabelText(/api key/i), { target: { value: "oc-key" } });
  fireEvent.click(screen.getByRole("button", { name: /^save/i }));
  await waitFor(() => expect(onDone).toHaveBeenCalled());
  expect(secrets.set).toHaveBeenCalledWith(expect.stringMatching(/^provider:/), "oc-key");
  expect(useProviders.getState().providers[0]).toMatchObject({ kind: "ollama", name: "Ollama Cloud", baseUrl: "https://ollama.com", hasApiKey: true });
});

test("choosing OpenAI shows the key field and Save stores the key", async () => {
  const onDone = vi.fn();
  render(<ProviderForm onDone={onDone} />);
  fireEvent.change(screen.getByLabelText(/preset/i), { target: { value: "openai" } });
  expect(screen.getByLabelText(/base url/i)).toHaveValue("https://api.openai.com/v1");
  fireEvent.change(screen.getByLabelText(/api key/i), { target: { value: "sk-abc" } });
  fireEvent.click(screen.getByRole("button", { name: /^save/i }));
  await waitFor(() => expect(onDone).toHaveBeenCalled());
  expect(secrets.set).toHaveBeenCalledWith(expect.stringMatching(/^provider:/), "sk-abc");
  expect(useProviders.getState().providers[0]).toMatchObject({ kind: "openai", name: "OpenAI", hasApiKey: true });
});

test("Test connection reports the result", async () => {
  render(<ProviderForm onDone={() => {}} />);
  fireEvent.change(screen.getByLabelText(/preset/i), { target: { value: "ollama" } });
  fireEvent.click(screen.getByRole("button", { name: /test connection/i }));
  expect(await screen.findByText(/connected\. 2 models/i)).toBeInTheDocument();
});

test("Refresh models lists models with editable vision/tools checkboxes", async () => {
  useProviders.setState({
    providers: [
      { id: "p1", kind: "openai", name: "OpenAI", baseUrl: "https://api.openai.com/v1", hasApiKey: true, enabled: true, models: [] },
    ],
  });
  render(<ProviderForm providerId="p1" onDone={() => {}} />);
  fireEvent.click(screen.getByRole("button", { name: /refresh models/i }));
  const row = (await screen.findByText("gpt-4o")).closest("tr")!;
  expect(row).not.toBeNull();
  const vision = row.querySelector('input[aria-label="vision"]') as HTMLInputElement;
  expect(vision.checked).toBe(true);
  fireEvent.click(vision);
  expect(vision.checked).toBe(false);
});

test("a model id can be added by hand for servers that don't list models", async () => {
  render(<ProviderForm onDone={() => {}} />);
  fireEvent.change(screen.getByLabelText(/preset/i), { target: { value: "llamacpp" } });
  fireEvent.change(screen.getByLabelText(/add model id/i), { target: { value: "qwen2.5-7b" } });
  fireEvent.click(screen.getByRole("button", { name: /^add$/i }));
  expect(screen.getByText("qwen2.5-7b")).toBeInTheDocument();
});

test("llama.cpp preset sets the server type; a model row opens its settings dialog", async () => {
  render(<ProviderForm onDone={() => {}} />);
  fireEvent.change(screen.getByLabelText(/preset/i), { target: { value: "llamacpp" } });
  expect(screen.getByLabelText(/server type/i)).toHaveValue("llamacpp");
  fireEvent.change(screen.getByLabelText(/add model id/i), { target: { value: "qwen3-8b" } });
  fireEvent.click(screen.getByRole("button", { name: /^add$/i }));
  fireEvent.click(screen.getByRole("button", { name: /settings for qwen3-8b/i }));
  const dialog = await screen.findByRole("dialog");
  expect(within(dialog).getByText("Model settings")).toBeInTheDocument();
  // llama.cpp-only samplers are offered for this flavor
  expect(screen.getByText(/advanced \(llama\.cpp\)/i)).toBeInTheDocument();
  fireEvent.change(screen.getByLabelText(/^top k$/i), { target: { value: "40" } });
  fireEvent.click(within(dialog).getByRole("button", { name: /^save$/i }));
  await waitFor(() => expect(screen.queryByText(/advanced \(llama\.cpp\)/i)).not.toBeInTheDocument());
  expect(screen.getByRole("button", { name: /settings for qwen3-8b/i })).toHaveAttribute("title", "Model settings (customised)");
});

test("changing the base URL resets the server type to auto-detect", () => {
  render(<ProviderForm onDone={() => {}} />);
  fireEvent.change(screen.getByLabelText(/preset/i), { target: { value: "lmstudio" } });
  expect(screen.getByLabelText(/server type/i)).toHaveValue("lmstudio");
  fireEvent.change(screen.getByLabelText(/base url/i), { target: { value: "http://10.0.0.5:1234/v1" } });
  expect(screen.getByLabelText(/server type/i)).toHaveValue("");
});
