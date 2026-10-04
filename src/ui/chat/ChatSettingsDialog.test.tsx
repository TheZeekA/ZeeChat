import { vi } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import type { Conversation, ProviderConfig } from "../../engine/types";

vi.mock("../../engine/ipc", async (orig) => ({
  ...(await orig<typeof import("../../engine/ipc")>()),
  db: { updateConversation: vi.fn().mockResolvedValue(undefined), setSettings: vi.fn().mockResolvedValue(undefined) },
}));

import { ChatSettingsDialog, hasChatSettings, parseSchema } from "./ChatSettingsDialog";
import { useChat } from "../../stores/chat";
import { useConversations } from "../../stores/conversations";
import { useProviders } from "../../stores/providers";
import { useSettings } from "../../stores/settings";
import { useUi } from "../../stores/ui";
import { DEFAULT_SETTINGS } from "../../engine/settingsDefaults";

const provider: ProviderConfig = {
  id: "p1",
  kind: "ollama",
  name: "Ollama",
  baseUrl: "http://localhost:11434",
  hasApiKey: false,
  enabled: true,
  models: [{ id: "gpt-oss:20b", reasoning: true, thinkLevels: ["low", "medium", "high"] }],
};
const conv: Conversation = {
  id: "c1",
  title: "x",
  createdAt: 1,
  updatedAt: 1,
  providerId: "p1",
  modelId: "gpt-oss:20b",
  pinned: false,
  archived: false,
};

beforeEach(() => {
  useSettings.setState({ settings: structuredClone(DEFAULT_SETTINGS), loaded: true });
  useProviders.setState({ providers: [provider], loaded: true });
  useConversations.setState({ items: [{ ...conv }], loaded: true });
  useChat.setState({ activeId: "c1", messages: [], streaming: false, draft: {} });
  useUi.setState({ chatSettingsOpen: true });
});

test("saves the system prompt, think level and JSON schema to the conversation", async () => {
  render(<ChatSettingsDialog />);
  fireEvent.change(screen.getByLabelText(/system prompt/i), { target: { value: "Talk like a pirate." } });
  fireEvent.change(screen.getByLabelText(/^thinking$/i), { target: { value: "level:high" } });
  fireEvent.change(screen.getByLabelText(/response format/i), { target: { value: "json_schema" } });
  const schema = screen.getByLabelText(/json schema/i);
  fireEvent.change(schema, { target: { value: "[1, 2]" } });
  expect(screen.getByText(/must be a json object/i)).toBeInTheDocument();
  expect(screen.getByRole("button", { name: /^save$/i })).toBeDisabled();
  fireEvent.change(schema, { target: { value: '{"type":"object"}' } });
  fireEvent.click(screen.getByRole("button", { name: /^save$/i }));
  await waitFor(() => expect(useUi.getState().chatSettingsOpen).toBe(false));
  const saved = useConversations.getState().find("c1")!;
  expect(saved.systemPrompt).toBe("Talk like a pirate.");
  expect(saved.params).toEqual({ think: "high", responseFormat: { type: "json_schema", schema: { type: "object" } } });
});

test("loads existing settings and Reset all clears them", async () => {
  useConversations.setState({ items: [{ ...conv, systemPrompt: "old", params: { responseFormat: { type: "json" }, temperature: 0.1 } }] });
  render(<ChatSettingsDialog />);
  expect(screen.getByLabelText(/system prompt/i)).toHaveValue("old");
  expect(screen.getByLabelText(/response format/i)).toHaveValue("json");
  fireEvent.click(screen.getByRole("button", { name: /reset all/i }));
  fireEvent.click(screen.getByRole("button", { name: /^save$/i }));
  await waitFor(() => expect(useUi.getState().chatSettingsOpen).toBe(false));
  const saved = useConversations.getState().find("c1")!;
  expect(saved.systemPrompt).toBeUndefined();
  expect(saved.params).toBeUndefined();
});

test("without an active chat, settings are kept as a draft for the new chat", async () => {
  useChat.setState({ activeId: null });
  render(<ChatSettingsDialog />);
  expect(screen.getByText(/settings for the new chat/i)).toBeInTheDocument();
  fireEvent.change(screen.getByLabelText(/system prompt/i), { target: { value: "Be brief." } });
  fireEvent.change(screen.getByLabelText(/response format/i), { target: { value: "json" } });
  fireEvent.click(screen.getByRole("button", { name: /^save$/i }));
  await waitFor(() => expect(useChat.getState().draft).toEqual({ systemPrompt: "Be brief.", params: { responseFormat: { type: "json" } } }));
});

test("helpers", () => {
  expect(parseSchema("")).toEqual({ error: "Enter a JSON schema." });
  expect(parseSchema('{"type":"object"}')).toEqual({ schema: { type: "object" } });
  expect("error" in parseSchema("{oops")).toBe(true);
  expect(hasChatSettings(undefined)).toBe(false);
  expect(hasChatSettings({ params: { stop: [] } })).toBe(false);
  expect(hasChatSettings({ systemPrompt: " x " })).toBe(true);
});

test("overflow policy is a per-chat override; the stored summary survives saves and doesn't count as a setting", async () => {
  const summary = { text: "recap", throughId: "m1", createdAt: 1 };
  useConversations.setState({ items: [{ ...conv, params: { contextSummary: summary } }] });
  expect(hasChatSettings(useConversations.getState().find("c1"))).toBe(false);
  render(<ChatSettingsDialog />);
  const select = screen.getByLabelText(/when the context is full/i);
  expect(select).toHaveValue("");
  expect(screen.getByRole("option", { name: /default \(leave out oldest messages\)/i })).toBeInTheDocument();
  fireEvent.change(select, { target: { value: "summarize" } });
  // The engine replaces the summary while the dialog is open: the newer one must be kept.
  const newer = { text: "newer recap", throughId: "m2", createdAt: 2 };
  useConversations.setState({ items: [{ ...conv, params: { contextSummary: newer } }] });
  fireEvent.click(screen.getByRole("button", { name: /reset all/i }));
  fireEvent.change(screen.getByLabelText(/when the context is full/i), { target: { value: "stop" } });
  fireEvent.click(screen.getByRole("button", { name: /^save$/i }));
  await waitFor(() => expect(useUi.getState().chatSettingsOpen).toBe(false));
  expect(useConversations.getState().find("c1")!.params).toEqual({ overflow: "stop", contextSummary: newer });
  expect(hasChatSettings(useConversations.getState().find("c1"))).toBe(true);
});

test("Show token confidence is offered for Ollama and saved as params.logprobs", async () => {
  render(<ChatSettingsDialog />);
  const sw = screen.getByRole("switch", { name: /show token confidence/i });
  expect(sw).toHaveAttribute("aria-checked", "false");
  fireEvent.click(sw);
  fireEvent.click(screen.getByRole("button", { name: /^save$/i }));
  await waitFor(() => expect(useUi.getState().chatSettingsOpen).toBe(false));
  expect(useConversations.getState().find("c1")!.params).toEqual({ logprobs: true });
});

test("Show token confidence is not offered for Anthropic", () => {
  useProviders.setState({ providers: [{ ...provider, kind: "anthropic", models: [{ id: "gpt-oss:20b" }] }] });
  render(<ChatSettingsDialog />);
  expect(screen.queryByRole("switch", { name: /show token confidence/i })).not.toBeInTheDocument();
});
