vi.mock("../../engine/ipc", async (orig) => ({
  ...(await orig<typeof import("../../engine/ipc")>()),
  secrets: { get: vi.fn(async () => null), set: vi.fn(), delete: vi.fn() },
  notebooks: { list: vi.fn(async () => []), get: vi.fn(), create: vi.fn(async () => {}), update: vi.fn(async () => {}), delete: vi.fn(async () => {}) },
}));

import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { DEFAULT_SETTINGS } from "../../engine/settingsDefaults";
import type { ProviderConfig } from "../../engine/types";
import { useNotebooks } from "../../stores/notebooks";
import { useProviders } from "../../stores/providers";
import { useSettings } from "../../stores/settings";
import { fakeHttpRoutes } from "../../test/routes";
import { notebookFields, NotebookView } from "./NotebookView";

const llama: ProviderConfig = { id: "l", kind: "openai", flavor: "llamacpp", name: "llama.cpp", baseUrl: "http://localhost:8080/v1", hasApiKey: false, enabled: true, models: [{ id: "qwen" }] };
const ollama: ProviderConfig = { id: "o", kind: "ollama", name: "Ollama", baseUrl: "http://localhost:11434", hasApiKey: false, enabled: true, models: [{ id: "llama3" }] };

beforeEach(() => {
  useProviders.setState({ providers: [llama, ollama], loaded: true });
  useSettings.setState({ settings: structuredClone(DEFAULT_SETTINGS) });
  useNotebooks.setState({
    items: [{ id: "n1", title: "Story", content: "Hello", providerId: "l", modelId: "qwen", createdAt: 1, updatedAt: 1 }],
    activeId: "n1",
    generating: false,
    error: undefined,
    last: null,
    loaded: true,
  });
});

describe("NotebookView", () => {
  it("shows the empty state without an open notebook", () => {
    useNotebooks.setState({ activeId: null });
    render(<NotebookView />);
    expect(screen.getByRole("button", { name: /New notebook/ })).toBeInTheDocument();
  });

  it("Ctrl+Enter continues from the cursor; Undo restores", async () => {
    fakeHttpRoutes((r) => (r.url === "http://localhost:8080/completion" ? { chunks: ['data: {"content":", world","stop":false}\n\n', 'data: {"content":"","stop":true}\n\n'] } : undefined));
    render(<NotebookView />);
    const editor = screen.getByLabelText("Notebook text") as HTMLTextAreaElement;
    expect(editor.value).toBe("Hello");
    editor.setSelectionRange(5, 5);
    fireEvent.keyDown(editor, { key: "Enter", ctrlKey: true });
    await waitFor(() => expect(editor.value).toBe("Hello, world"));
    await waitFor(() => expect(screen.getByRole("button", { name: "Undo last generation" })).not.toBeDisabled());
    fireEvent.click(screen.getByRole("button", { name: "Undo last generation" }));
    expect(editor.value).toBe("Hello");
  });

  it("lists only raw-completion models and switches model", () => {
    useProviders.setState({ providers: [llama, ollama, { ...ollama, id: "a", kind: "anthropic", name: "Anthropic", models: [{ id: "claude" }] }] });
    render(<NotebookView />);
    const select = screen.getByLabelText("Notebook model") as HTMLSelectElement;
    expect([...select.options].filter((o) => !o.disabled).map((o) => o.value)).toEqual(["l::qwen", "o::llama3"]);
    // Providers without raw completion are listed greyed out, with the reason.
    expect(screen.getByRole("group", { name: "Anthropic: no raw-completion API" })).toBeInTheDocument();
    expect(screen.getByRole("option", { name: "claude" })).toBeDisabled();
    fireEvent.change(select, { target: { value: "o::llama3" } });
    expect(useNotebooks.getState().items[0]).toMatchObject({ providerId: "o", modelId: "llama3" });
  });

  it("the help button left of the model picker opens the guide", () => {
    render(<NotebookView />);
    const help = screen.getByRole("button", { name: "What are notebooks?" });
    expect(help.compareDocumentPosition(screen.getByLabelText("Notebook model")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fireEvent.click(help);
    const dialog = screen.getByRole("dialog");
    expect(dialog).toHaveTextContent("continues from your cursor");
    expect(dialog).toHaveTextContent("How to use it");
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("opening a notebook from the empty page doesn't change the hook order", () => {
    useNotebooks.setState({ activeId: null });
    render(<NotebookView />);
    act(() => useNotebooks.setState({ activeId: "n1" }));
    expect(screen.getByLabelText("Notebook text")).toBeInTheDocument();
    act(() => useNotebooks.setState({ activeId: null }));
    expect(screen.getByRole("button", { name: /New notebook/ })).toBeInTheDocument();
  });

  it("the empty page links to the guide", () => {
    useNotebooks.setState({ activeId: null });
    render(<NotebookView />);
    fireEvent.click(screen.getByRole("button", { name: /How notebooks work/ }));
    expect(screen.getByRole("dialog")).toHaveTextContent("Few-shot prompts");
  });

  it("explains why the list is empty when only Gemini/Claude are configured", () => {
    const gemini: ProviderConfig = { ...ollama, id: "g", kind: "gemini", name: "Google Gemini", models: [{ id: "gemini-3-pro" }] };
    useProviders.setState({ providers: [gemini] });
    useNotebooks.setState({ items: [{ id: "n1", title: "Story", content: "", providerId: null, modelId: null, createdAt: 1, updatedAt: 1 }] });
    render(<NotebookView />);
    expect(screen.getByRole("option", { name: "No compatible models" })).toBeInTheDocument();
    expect(screen.getByText(/Notebooks need a model with a raw-completion API/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Add a provider" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Generate" })).toBeDisabled();
  });

  it("offers the params each backend can send", () => {
    const keys = (c: ProviderConfig) => [...notebookFields(c)].sort();
    expect(keys(ollama)).toEqual(expect.arrayContaining(["numCtx", "keepAlive", "topK", "minP", "repeatPenalty", "maxTokens", "stop", "seed"]));
    expect(keys(llama)).toEqual(expect.arrayContaining(["dryMultiplier", "xtcProbability", "topK"]));
    expect(keys(llama)).not.toContain("numCtx");
    expect(keys({ ...llama, flavor: "generic" })).toEqual(["frequencyPenalty", "maxTokens", "presencePenalty", "seed", "stop", "temperature", "topP"]);
  });
});
