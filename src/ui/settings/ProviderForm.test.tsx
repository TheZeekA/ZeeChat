import { vi } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";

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
});

test("choosing the Ollama preset fills the base URL and hides the key field", () => {
  render(<ProviderForm onDone={() => {}} />);
  fireEvent.change(screen.getByLabelText(/preset/i), { target: { value: "ollama" } });
  expect(screen.getByLabelText(/base url/i)).toHaveValue("http://localhost:11434");
  expect(screen.getByLabelText(/^name/i)).toHaveValue("Ollama");
  expect(screen.queryByLabelText(/api key/i)).not.toBeInTheDocument();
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
