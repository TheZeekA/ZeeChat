import { render, screen } from "@testing-library/react";
import { DEFAULT_SETTINGS } from "../../engine/settingsDefaults";
import type { ProviderConfig } from "../../engine/types";
import { useChat } from "../../stores/chat";
import { useConversations } from "../../stores/conversations";
import { useProviders } from "../../stores/providers";
import { useSettings } from "../../stores/settings";
import { ThinkPicker } from "./ThinkPicker";

const ollama = (thinkLevels?: string[]): ProviderConfig => ({
  id: "o",
  kind: "ollama",
  name: "Ollama",
  baseUrl: "http://localhost:11434",
  hasApiKey: false,
  enabled: true,
  models: [{ id: "qwen3", reasoning: true, ...(thinkLevels ? { thinkLevels } : {}) }],
});

function setup(provider: ProviderConfig, think: string) {
  useSettings.setState({ settings: { ...structuredClone(DEFAULT_SETTINGS), defaultProviderId: "o", defaultModelId: "qwen3" }, loaded: true });
  useProviders.setState({ providers: [provider], loaded: true });
  useConversations.setState({
    items: [{ id: "c", title: "t", createdAt: 1, updatedAt: 1, providerId: "o", modelId: "qwen3", pinned: false, archived: false, params: { think } }],
    loaded: true,
  });
  useChat.setState({ activeId: "c" });
}

test("a think level the model doesn't declare is labelled as what is sent (On)", () => {
  setup(ollama(), "high");
  render(<ThinkPicker />);
  expect(screen.getByRole("button", { name: "Thinking" }).textContent).toContain("Think: On");
});

test("a declared level keeps its label", () => {
  setup(ollama(["low", "medium", "high"]), "high");
  render(<ThinkPicker />);
  expect(screen.getByRole("button", { name: "Thinking" }).textContent).toContain("Think: High");
});
