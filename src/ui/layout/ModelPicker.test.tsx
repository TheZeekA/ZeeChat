import { vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import type { Conversation, ProviderConfig } from "../../engine/types";

vi.mock("../../engine/ipc", async (orig) => ({
  ...(await orig<typeof import("../../engine/ipc")>()),
  db: {
    updateConversation: vi.fn().mockResolvedValue(undefined),
    setSettings: vi.fn().mockResolvedValue(undefined),
  },
}));

import { ModelPicker } from "./ModelPicker";
import { useProviders } from "../../stores/providers";
import { useConversations } from "../../stores/conversations";
import { useChat } from "../../stores/chat";
import { useSettings } from "../../stores/settings";
import { useUi } from "../../stores/ui";
import { DEFAULT_SETTINGS } from "../../engine/settingsDefaults";
import { fakeHttpRoutes } from "../../test/routes";

const providers: ProviderConfig[] = [
  {
    id: "p1",
    kind: "ollama",
    name: "Ollama",
    baseUrl: "http://localhost:11434",
    hasApiKey: false,
    enabled: true,
    models: [
      { id: "llava:latest", vision: true, tools: false },
      { id: "qwen3:8b", vision: false, tools: true },
    ],
  },
  {
    id: "p2",
    kind: "anthropic",
    name: "Anthropic",
    baseUrl: "https://api.anthropic.com",
    hasApiKey: true,
    enabled: true,
    models: [{ id: "claude-sonnet-5", label: "Claude Sonnet 5", vision: true, tools: true }],
  },
];

const conv: Conversation = {
  id: "c1",
  title: "x",
  createdAt: 1,
  updatedAt: 1,
  providerId: "p1",
  modelId: "qwen3:8b",
  pinned: false,
  archived: false,
};

beforeEach(() => {
  useProviders.setState({ providers, loaded: true });
  useConversations.setState({ items: [conv], loaded: true });
  useChat.setState({ activeId: "c1", messages: [], streaming: false });
  useSettings.setState({ settings: { ...structuredClone(DEFAULT_SETTINGS), defaultProviderId: "p1", defaultModelId: "qwen3:8b" }, loaded: true });
});

test("shows the active model and lists models grouped by provider with capability badges", () => {
  render(<ModelPicker />);
  const trigger = screen.getByRole("button", { name: /qwen3:8b/ });
  fireEvent.click(trigger);
  expect(screen.getByText("Ollama")).toBeInTheDocument();
  expect(screen.getByText("Anthropic")).toBeInTheDocument();
  expect(screen.getByRole("option", { name: /Claude Sonnet 5/ })).toBeInTheDocument();
  expect(screen.getByRole("option", { name: /llava:latest/ })).toHaveTextContent(/vision/i);
  expect(screen.getByRole("option", { name: /llava:latest/ })).not.toHaveTextContent(/tools/i);
});

test("opening the picker re-lists local models (at most every 30 s); closing it doesn't", () => {
  const refreshLocal = vi.spyOn(useProviders.getState(), "refreshLocal").mockImplementation(() => {});
  render(<ModelPicker />);
  const trigger = screen.getByRole("button", { name: /qwen3:8b/ });
  fireEvent.click(trigger);
  expect(refreshLocal).toHaveBeenCalledWith(30_000);
  fireEvent.click(trigger);
  expect(refreshLocal).toHaveBeenCalledTimes(1);
  refreshLocal.mockRestore();
});

test("choosing a model switches the active conversation", async () => {
  render(<ModelPicker />);
  fireEvent.click(screen.getByRole("button", { name: /qwen3:8b/ }));
  fireEvent.click(screen.getByRole("option", { name: /Claude Sonnet 5/ }));
  await vi.waitFor(() => expect(useConversations.getState().find("c1")).toMatchObject({ providerId: "p2", modelId: "claude-sonnet-5" }));
  expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
});

test("with no active conversation it sets the default model in settings", async () => {
  useChat.setState({ activeId: null });
  render(<ModelPicker />);
  fireEvent.click(screen.getByRole("button", { name: /qwen3:8b/ }));
  fireEvent.click(screen.getByRole("option", { name: /Claude Sonnet 5/ }));
  await vi.waitFor(() =>
    expect(useSettings.getState().settings).toMatchObject({ defaultProviderId: "p2", defaultModelId: "claude-sonnet-5" }),
  );
});

test("with no providers it prompts to add one", () => {
  useProviders.setState({ providers: [], loaded: true });
  useChat.setState({ activeId: null });
  render(<ModelPicker />);
  expect(screen.getByRole("button", { name: /add a provider/i })).toBeInTheDocument();
});

test("picking an Ollama model preloads it with the chat's context window, unless switched off", async () => {
  const reqs = fakeHttpRoutes(() => ({ body: "{}" }));
  render(<ModelPicker />);
  fireEvent.click(screen.getByRole("button", { name: /qwen3:8b/ }));
  fireEvent.click(screen.getByRole("option", { name: /llava:latest/ }));
  await vi.waitFor(() => expect(reqs).toHaveLength(1));
  expect(reqs[0].url).toBe("http://localhost:11434/api/generate");
  expect(JSON.parse(reqs[0].body!)).toEqual({ model: "llava:latest", keep_alive: "5m", options: { num_ctx: 8192 } });

  // Hosted model: nothing to preload.
  fireEvent.click(screen.getByRole("button", { name: /llava:latest/ }));
  fireEvent.click(screen.getByRole("option", { name: /Claude Sonnet 5/ }));
  await vi.waitFor(() => expect(useConversations.getState().find("c1")?.providerId).toBe("p2"));

  useSettings.setState({ settings: { ...useSettings.getState().settings, preloadOnSelect: false } });
  fireEvent.click(screen.getByRole("button", { name: /Claude Sonnet 5/ }));
  fireEvent.click(screen.getByRole("option", { name: /qwen3:8b/ }));
  await vi.waitFor(() => expect(useConversations.getState().find("c1")?.modelId).toBe("qwen3:8b"));
  expect(reqs).toHaveLength(1);
});

test("the picker links to the current model's settings", () => {
  render(<ModelPicker />);
  fireEvent.click(screen.getByRole("button", { name: /qwen3:8b/ }));
  fireEvent.click(screen.getByRole("button", { name: /settings for qwen3:8b/i }));
  expect(useUi.getState().modelSettings).toEqual({ providerId: "p1", modelId: "qwen3:8b" });
  expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
});
