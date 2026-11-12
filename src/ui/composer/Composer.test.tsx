import { vi } from "vitest";
import { render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import type { ProviderConfig } from "../../engine/types";

vi.mock("../../engine/ipc", async (orig) => ({
  ...(await orig<typeof import("../../engine/ipc")>()),
  db: { setSettings: vi.fn().mockResolvedValue(undefined) },
  files: {
    extractBytes: vi.fn().mockResolvedValue({ type: "image", mime: "image/png", data: "AQID", name: "paste.png", size: 3 }),
    extractFile: vi.fn(),
  },
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn().mockResolvedValue(null) }));
vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: () => ({ onDragDropEvent: vi.fn().mockResolvedValue(() => {}) }),
}));

import { Composer } from "./Composer";
import { useChat } from "../../stores/chat";
import { useSettings } from "../../stores/settings";
import { useProviders } from "../../stores/providers";
import { useConversations } from "../../stores/conversations";
import { DEFAULT_SETTINGS } from "../../engine/settingsDefaults";
import { registerTool, unregisterTool } from "../../engine/tools/registry";

const provider: ProviderConfig = {
  id: "p1",
  kind: "ollama",
  name: "Ollama",
  baseUrl: "http://localhost:11434",
  hasApiKey: false,
  enabled: true,
  models: [
    { id: "m-tools", tools: true, vision: true },
    { id: "m-plain", tools: false, vision: false },
  ],
};

beforeEach(() => {
  useSettings.setState({ settings: { ...structuredClone(DEFAULT_SETTINGS), defaultProviderId: "p1", defaultModelId: "m-tools" }, loaded: true });
  useProviders.setState({ providers: [provider], loaded: true });
  useConversations.setState({ items: [], loaded: true });
  useChat.setState({ activeId: null, messages: [], streaming: false, send: vi.fn().mockResolvedValue(true), stop: vi.fn() } as never);
});

test("Enter sends and Shift+Enter inserts a newline; the reverse when sendWithEnter is off", async () => {
  render(<Composer />);
  const box = screen.getByRole("textbox", { name: /message/i });
  fireEvent.change(box, { target: { value: "hello" } });
  fireEvent.keyDown(box, { key: "Enter", shiftKey: true });
  expect(useChat.getState().send).not.toHaveBeenCalled();
  fireEvent.keyDown(box, { key: "Enter" });
  await waitFor(() => expect(useChat.getState().send).toHaveBeenCalledWith("hello", []));
  expect((box as HTMLTextAreaElement).value).toBe("");

  await useSettings.getState().update({ sendWithEnter: false });
  fireEvent.change(box, { target: { value: "again" } });
  fireEvent.keyDown(box, { key: "Enter" });
  expect(useChat.getState().send).toHaveBeenCalledTimes(1);
  fireEvent.keyDown(box, { key: "Enter", ctrlKey: true });
  await waitFor(() => expect(useChat.getState().send).toHaveBeenCalledTimes(2));
});

test("a send that was not accepted keeps the draft", async () => {
  const send = vi.fn().mockResolvedValue(false);
  useChat.setState({ send } as never);
  render(<Composer />);
  const box = screen.getByRole("textbox", { name: /message/i }) as HTMLTextAreaElement;
  fireEvent.change(box, { target: { value: "keep this" } });
  fireEvent.keyDown(box, { key: "Enter" });
  await waitFor(() => expect(send).toHaveBeenCalledWith("keep this", []));
  await waitFor(() => expect(box.value).toBe("keep this"));
});

test("Send is disabled when empty and becomes Stop while streaming", async () => {
  render(<Composer />);
  expect(screen.getByRole("button", { name: /send message/i })).toBeDisabled();
  useChat.setState({ streaming: true });
  fireEvent.click(await screen.findByRole("button", { name: /stop generating/i }));
  expect(useChat.getState().stop).toHaveBeenCalled();
});

test("pasting an image adds a chip with a thumbnail that can be removed", async () => {
  render(<Composer />);
  const box = screen.getByRole("textbox", { name: /message/i });
  const file = new File([new Uint8Array([1, 2, 3])], "paste.png", { type: "image/png" });
  fireEvent.paste(box, { clipboardData: { files: [file], items: [{ kind: "file", type: "image/png", getAsFile: () => file }], getData: () => "" } });
  const chip = await screen.findByRole("img", { name: /paste\.png/ });
  expect(chip).toHaveAttribute("src", "data:image/png;base64,AQID");
  expect(screen.getByRole("button", { name: /send message/i })).toBeEnabled();
  fireEvent.click(screen.getByRole("button", { name: /remove paste\.png/i }));
  expect(screen.queryByRole("img", { name: /paste\.png/ })).not.toBeInTheDocument();
});

test("Tools popover edits the new chat's tools (not the defaults) and reports models without tool support", async () => {
  useChat.setState({ draft: {} });
  render(<Composer />);
  fireEvent.click(screen.getByRole("button", { name: /tools/i }));
  const sw = await screen.findByRole("switch", { name: /web search/i });
  expect(sw).toHaveAttribute("aria-checked", "true");
  fireEvent.click(sw);
  await waitFor(() => expect(useChat.getState().draft.params?.tools).toEqual({ webSearch: false }));
  expect(useSettings.getState().settings.tools.webSearch.enabled).toBe(true);
  expect(screen.getByRole("switch", { name: /web search/i })).toHaveAttribute("aria-checked", "false");

  // back to the default value: no override left
  fireEvent.click(screen.getByRole("switch", { name: /web search/i }));
  await waitFor(() => expect(useChat.getState().draft.params).toBeUndefined());

  fireEvent.click(screen.getByRole("switch", { name: /calculator/i }));
  fireEvent.click(screen.getByRole("switch", { name: /workspace files/i }));
  await waitFor(() => expect(useChat.getState().draft.params?.tools).toEqual({ calculator: false, workspace: false }));
  fireEvent.click(await screen.findByRole("button", { name: /save as default/i }));
  await waitFor(() => expect(useSettings.getState().settings.tools.calculator.enabled).toBe(false));
  expect(useSettings.getState().settings.tools.workspace.enabled).toBe(false);
  expect(useChat.getState().draft.params).toBeUndefined();

  await useSettings.getState().update({ defaultModelId: "m-plain" });
  expect(await screen.findByText(/not supported by this model/i)).toBeInTheDocument();
});

test("Tools popover edits an open chat's params and can reset them", async () => {
  const setParams = vi.fn().mockResolvedValue(undefined);
  const conv = { id: "c1", title: "Chat", createdAt: 1, updatedAt: 1, providerId: "p1", modelId: "m-tools", pinned: false, archived: false, params: { temperature: 0.5, tools: { fetchUrl: false } } };
  useConversations.setState({ items: [conv], setParams } as never);
  useChat.setState({ activeId: "c1" });
  render(<Composer />);
  fireEvent.click(screen.getByRole("button", { name: /tools/i }));
  expect(await screen.findByRole("switch", { name: /read web pages/i })).toHaveAttribute("aria-checked", "false");
  fireEvent.click(screen.getByRole("switch", { name: /date & time/i }));
  expect(setParams).toHaveBeenLastCalledWith("c1", { temperature: 0.5, tools: { fetchUrl: false, datetime: false } });
  fireEvent.click(screen.getByRole("button", { name: /reset to defaults/i }));
  expect(setParams).toHaveBeenLastCalledWith("c1", { temperature: 0.5, tools: undefined });
});

test("Tools popover warns when a local model gets more than 12 tools", async () => {
  const extra = Array.from({ length: 5 }, (_, i) => ({
    mcpServerId: "big",
    definition: { name: `mcp__big__t${i}`, description: "tool", parameters: { type: "object" } },
    run: async () => "",
  }));
  for (const t of extra) registerTool(t);
  try {
    useChat.setState({ draft: {} });
    render(<Composer />);
    fireEvent.click(screen.getByRole("button", { name: /tools/i }));
    expect(await screen.findByText(/13 tools are on/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("switch", { name: /calculator/i }));
    await waitFor(() => expect(screen.queryByText(/tools are on/i)).not.toBeInTheDocument());
  } finally {
    for (const t of extra) unregisterTool(t.definition.name);
  }
});

test("Enter during IME composition does not send", async () => {
  render(<Composer />);
  const box = screen.getByRole("textbox", { name: /message/i });
  fireEvent.change(box, { target: { value: "日本語" } });
  fireEvent.keyDown(box, { key: "Enter", isComposing: true });
  fireEvent.keyDown(box, { key: "Process", keyCode: 229 });
  await new Promise((r) => setTimeout(r, 10));
  expect(useChat.getState().send).not.toHaveBeenCalled();
});

test("shows the context meter for the current model, counting the draft after a short pause", async () => {
  render(<Composer />);
  const meter = screen.getByRole("button", { name: /context window \d+% used/i });
  fireEvent.mouseEnter(meter);
  expect(screen.getByRole("tooltip")).toHaveTextContent(/Draft0/);
  fireEvent.mouseLeave(meter);
  fireEvent.change(screen.getByRole("textbox", { name: /message/i }), { target: { value: "x".repeat(700) } });
  fireEvent.mouseEnter(meter);
  await waitFor(() => expect(screen.getByRole("tooltip")).toHaveTextContent(/Draft204/));
});

describe("think picker", () => {
  const thinker: ProviderConfig = { ...provider, models: [{ id: "gpt-oss", reasoning: true, thinkLevels: ["low", "medium", "high"] }, { id: "plain", reasoning: false }] };

  test("is hidden for models that cannot think", () => {
    useProviders.setState({ providers: [thinker] });
    useSettings.setState({ settings: { ...useSettings.getState().settings, defaultModelId: "plain" } });
    render(<Composer />);
    expect(screen.queryByRole("button", { name: /thinking/i })).not.toBeInTheDocument();
  });

  test("offers the model's levels and writes the choice to the new-chat draft", async () => {
    useProviders.setState({ providers: [thinker] });
    useSettings.setState({ settings: { ...useSettings.getState().settings, defaultModelId: "gpt-oss" } });
    useChat.setState({ draft: {} });
    render(<Composer />);
    const btn = screen.getByRole("button", { name: /thinking/i });
    fireEvent.click(btn);
    expect(screen.getByRole("menuitem", { name: /default \(on\)/i })).toBeInTheDocument();
    for (const l of ["Off", "On", "Low", "Medium", "High"]) expect(screen.getByRole("menuitem", { name: l })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("menuitem", { name: "High" }));
    expect(useChat.getState().draft.params?.think).toBe("high");
    expect(btn).toHaveTextContent("Think: High");
  });
});

test("Start reply with: the text is sent as the reply prefill, then the field resets", async () => {
  render(<Composer />);
  fireEvent.click(screen.getByRole("button", { name: /start reply with/i }));
  fireEvent.change(screen.getByRole("textbox", { name: /start reply with/i }), { target: { value: "Sure! Here" } });
  const box = screen.getByRole("textbox", { name: /message/i });
  fireEvent.change(box, { target: { value: "list three fruits" } });
  fireEvent.keyDown(box, { key: "Enter" });
  await waitFor(() => expect(useChat.getState().send).toHaveBeenCalledWith("list three fruits", [], { prefill: "Sure! Here" }));
  expect(screen.queryByRole("textbox", { name: /start reply with/i })).toBeNull();
});

test("Start reply with is not offered for hosted OpenAI-compatible providers", () => {
  useProviders.setState({ providers: [{ ...provider, kind: "openai", flavor: "generic", baseUrl: "https://api.openai.com/v1" }] });
  render(<Composer />);
  expect(screen.queryByRole("button", { name: /start reply with/i })).toBeNull();
});

describe("knowledge", () => {
  test("the Knowledge menu attaches knowledge bases to the chat", async () => {
    const { useKnowledge } = await import("../../stores/knowledge");
    const toggleChatKb = vi.fn().mockResolvedValue(undefined);
    useKnowledge.setState({
      loaded: true,
      chatKbIds: [],
      kbs: [
        { id: "kb1", name: "Handbook", embedProviderId: "p1", embedModel: "nomic-embed-text", dims: 768, ephemeral: false, createdAt: 1, updatedAt: 1, docCount: 3, chunkCount: 9, embeddedCount: 9 },
        { id: "tmp", name: "temp.pdf", embedProviderId: "p1", embedModel: "nomic-embed-text", dims: 768, ephemeral: true, createdAt: 1, updatedAt: 1, docCount: 1, chunkCount: 1, embeddedCount: 1 },
      ],
      toggleChatKb,
      syncChat: vi.fn().mockResolvedValue(undefined),
    });
    render(<Composer />);
    fireEvent.click(screen.getByRole("button", { name: "Knowledge" }));
    const item = await screen.findByRole("menuitemcheckbox", { name: /handbook/i });
    expect(screen.queryByRole("menuitemcheckbox", { name: /temp\.pdf/i })).toBeNull();
    fireEvent.click(item);
    expect(toggleChatKb).toHaveBeenCalledWith("kb1");

    useKnowledge.setState({ chatKbIds: ["kb1"] });
    expect(await screen.findByRole("button", { name: "Detach Handbook" })).toBeInTheDocument();
  });

  test("a file larger than half the context offers to index it instead of pasting", async () => {
    const { files } = await import("../../engine/ipc");
    const { useKnowledge } = await import("../../stores/knowledge");
    const indexAttachment = vi.fn().mockResolvedValue(undefined);
    useKnowledge.setState({ loaded: true, chatKbIds: [], kbs: [], indexAttachment, syncChat: vi.fn().mockResolvedValue(undefined) });
    vi.mocked(files.extractBytes).mockResolvedValueOnce({ type: "file", name: "huge.txt", mime: "text/plain", text: "word ".repeat(8000), size: 40000 });
    render(<Composer />);
    const box = screen.getByRole("textbox", { name: /message/i });
    const file = new File(["x"], "huge.txt", { type: "text/plain" });
    fireEvent.paste(box, { clipboardData: { items: [{ kind: "file", getAsFile: () => file }], files: [file] } });
    const offer = await screen.findByRole("button", { name: /index instead of pasting/i });
    fireEvent.click(offer);
    await waitFor(() => expect(indexAttachment).toHaveBeenCalledWith(expect.objectContaining({ name: "huge.txt" }), undefined));
    await waitFor(() => expect(screen.queryByRole("button", { name: /remove huge\.txt/i })).toBeNull());
  });
});

test("Compare: models picked for a new chat go into its draft and show as removable chips", async () => {
  useChat.setState({ draft: {} });
  render(<Composer />);
  fireEvent.click(screen.getByRole("button", { name: /compare models/i }));
  const list = await screen.findByRole("listbox", { name: /models to compare/i });
  // The chat's own model is not offered.
  expect(within(list).queryByRole("option", { name: /m-tools/ })).not.toBeInTheDocument();
  fireEvent.click(within(list).getByRole("option", { name: /m-plain/ }));
  expect(useChat.getState().draft.params?.compare).toEqual([{ providerId: "p1", modelId: "m-plain" }]);
  expect(screen.getByLabelText("Compared models")).toHaveTextContent("m-plain");
  expect(screen.getByRole("button", { name: /compare models/i })).toHaveTextContent("Compare · 2");

  fireEvent.click(screen.getByRole("button", { name: /stop comparing with m-plain/i }));
  expect(useChat.getState().draft.params?.compare).toBeUndefined();
  expect(screen.queryByLabelText("Compared models")).not.toBeInTheDocument();
});
