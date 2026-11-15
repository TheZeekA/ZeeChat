import { vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import type { Message } from "../../engine/types";

vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn() }));
vi.mock("shiki", () => ({
  codeToHtml: vi.fn(async (code: string) => `<pre class="shiki"><code>${code}</code></pre>`),
}));
vi.mock("../../stores/chat", async (orig) => {
  const real = await orig<typeof import("../../stores/chat")>();
  real.useChat.setState({
    regenerate: vi.fn().mockResolvedValue(undefined),
    continueMessage: vi.fn().mockResolvedValue(undefined),
    answerNow: vi.fn().mockResolvedValue(undefined),
    switchBranch: vi.fn().mockResolvedValue(undefined),
  } as never);
  return real;
});

import { AssistantMessage } from "./AssistantMessage";
import { useChat } from "../../stores/chat";
import { useSettings } from "../../stores/settings";
import { DEFAULT_SETTINGS } from "../../engine/settingsDefaults";

const msg = (parts: Message["parts"], meta?: Message["meta"]): Message => ({
  id: "a1",
  conversationId: "c",
  role: "assistant",
  parts,
  createdAt: 1,
  meta,
});

test("renders reasoning, tool calls and text in order", () => {
  render(
    <AssistantMessage
      message={msg([
        { type: "reasoning", text: "thinking hard", durationMs: 2300 },
        { type: "tool_call", id: "t1", name: "web_search", args: { query: "rust" }, status: "done", result: "1. Rust" },
        { type: "text", text: "**Answer** here" },
      ])}
      streaming={false}
    />,
  );
  const order = [
    screen.getByText(/thought for 2s/i),
    screen.getByText(/searched the web for/i),
    screen.getByText("Answer"),
  ].map((el) => el.compareDocumentPosition(document.body));
  expect(order).toBeDefined();
  expect(screen.getByText(/searched the web for/i)).toHaveTextContent(/rust/);
  expect(screen.getByText("Answer").tagName).toBe("STRONG");
});

test("reasoning block toggles its content", () => {
  render(<AssistantMessage message={msg([{ type: "reasoning", text: "secret plan" }, { type: "text", text: "x" }])} streaming={false} />);
  expect(screen.queryByText("secret plan")).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: /thought/i }));
  expect(screen.getByText("secret plan")).toBeInTheDocument();
});

test("with Show reasoning off, reasoning is hidden but the answer still shows", () => {
  const settings = structuredClone(DEFAULT_SETTINGS);
  settings.generation.streamReasoning = false;
  useSettings.setState({ settings });
  try {
    render(<AssistantMessage message={msg([{ type: "reasoning", text: "secret plan", durationMs: 2300 }, { type: "text", text: "the answer" }])} streaming={false} />);
    expect(screen.queryByText(/thought for/i)).not.toBeInTheDocument();
    expect(screen.getByText("the answer")).toBeInTheDocument();
  } finally {
    useSettings.setState({ settings: structuredClone(DEFAULT_SETTINGS) });
  }
});

test("with Show reasoning off, a reply that is still only thinking shows the typing dot", () => {
  const settings = structuredClone(DEFAULT_SETTINGS);
  settings.generation.streamReasoning = false;
  useSettings.setState({ settings });
  try {
    const { container } = render(<AssistantMessage message={msg([{ type: "reasoning", text: "hmm" }])} streaming />);
    expect(screen.queryByText(/thinking/i)).not.toBeInTheDocument();
    expect(container.querySelector(".animate-pulse")).not.toBeNull();
  } finally {
    useSettings.setState({ settings: structuredClone(DEFAULT_SETTINGS) });
  }
});

test("running tool call shows progress and an error state shows red text", () => {
  render(
    <AssistantMessage
      message={msg([
        { type: "tool_call", id: "t1", name: "fetch_url", args: { url: "https://example.com/x" }, status: "running" },
        { type: "tool_call", id: "t2", name: "calculator", args: { expression: "1/0" }, status: "error", result: "Error: division by zero" },
      ])}
      streaming
    />,
  );
  expect(screen.getByText(/reading example\.com/i)).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: /calculator/i }));
  expect(screen.getByText(/division by zero/)).toBeInTheDocument();
});

test("shows an error banner with Retry that regenerates", () => {
  render(<AssistantMessage message={msg([{ type: "text", text: "partial" }], { error: "Incorrect API key" })} streaming={false} />);
  expect(screen.getByRole("alert")).toHaveTextContent("Incorrect API key");
  fireEvent.click(screen.getByRole("button", { name: /retry/i }));
  expect(useChat.getState().regenerate).toHaveBeenCalledWith("a1");
});

test("notices are shown and a streaming cursor appears while streaming", () => {
  const { container } = render(
    <AssistantMessage message={msg([{ type: "text", text: "hi" }], { notices: ["1 image was not sent: this model does not support images."] })} streaming />,
  );
  expect(screen.getByText(/not support images/)).toBeInTheDocument();
  expect(container.querySelector(".cursor")).not.toBeNull();
});

test("shows a persistent stats line with tokens and speed once the reply is done", () => {
  render(
    <AssistantMessage
      message={msg([{ type: "text", text: "done" }], { model: "llama3", tokensIn: 12, tokensOut: 1234, tokensPerSecond: 45.25, durationMs: 3100, firstTokenMs: 400 })}
      streaming={false}
    />,
  );
  const stats = screen.getByTestId("message-stats");
  expect(stats).toHaveTextContent("1,234 tokens");
  expect(stats).toHaveTextContent("45.3 tok/s");
  expect(stats).toHaveTextContent("3.1s");
  expect(stats).toHaveTextContent("llama3");
});

test("estimated token counts are marked with a tilde and hidden while streaming", () => {
  const { rerender } = render(<AssistantMessage message={msg([{ type: "text", text: "x" }], { tokensOut: 90, tokensEstimated: true, tokensPerSecond: 10 })} streaming />);
  expect(screen.queryByTestId("message-stats")).not.toBeInTheDocument();
  rerender(<AssistantMessage message={msg([{ type: "text", text: "x" }], { tokensOut: 90, tokensEstimated: true, tokensPerSecond: 10 })} streaming={false} />);
  expect(screen.getByTestId("message-stats")).toHaveTextContent("~90 tokens");
});

test("stats tooltip lists prompt speed, cache, first token and load time", () => {
  render(
    <AssistantMessage
      message={msg([{ type: "text", text: "done" }], {
        model: "qwen3",
        tokensIn: 12000,
        cachedTokens: 8000,
        tokensOut: 100,
        tokensPerSecond: 50,
        promptTokensPerSecond: 2000,
        promptMs: 2000,
        firstTokenMs: 2400,
        loadMs: 4200,
        durationMs: 5000,
      })}
      streaming={false}
    />,
  );
  fireEvent.mouseEnter(screen.getByText(/100 tokens/).parentElement!);
  const details = screen.getByTestId("message-stats-details");
  expect(details).toHaveTextContent("12,000 tokens (8,000 cached)");
  expect(details).toHaveTextContent("2,000 tok/s · 2.00s");
  expect(details).toHaveTextContent("Generation50.0 tok/s");
  expect(details).toHaveTextContent("First token2.40s");
  expect(details).toHaveTextContent("Model load4.20s");
});

test("pending bubble shows prompt progress; Answer now appears while reasoning on llama.cpp", () => {
  const answerNow = vi.fn().mockResolvedValue(undefined);
  useChat.setState({
    answerNow,
    live: { startedAt: Date.now(), local: true, maybeLoading: false, reasoningControl: true, progress: { processed: 3200, total: 12000 } },
  } as never);
  const { rerender } = render(<AssistantMessage message={msg([])} streaming />);
  expect(screen.getByTestId("pending-status")).toHaveTextContent("Reading prompt 3,200 / 12,000 tokens");
  expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "27");
  expect(screen.queryByRole("button", { name: /answer now/i })).not.toBeInTheDocument();

  useChat.setState({ live: { startedAt: Date.now(), local: true, maybeLoading: false, reasoningControl: true, completionId: "c-1" } } as never);
  rerender(<AssistantMessage message={msg([{ type: "reasoning", text: "hmm" }])} streaming />);
  fireEvent.click(screen.getByRole("button", { name: /answer now/i }));
  expect(answerNow).toHaveBeenCalled();

  useChat.setState({ live: { startedAt: Date.now(), local: true, maybeLoading: false, reasoningControl: false, completionId: "c-1" } } as never);
  rerender(<AssistantMessage message={msg([{ type: "reasoning", text: "hmm" }])} streaming />);
  expect(screen.queryByRole("button", { name: /answer now/i })).not.toBeInTheDocument();
  useChat.setState({ live: undefined } as never);
});

describe("Phase 4", () => {
  const text = (t: string): Message["parts"] => [{ type: "text", text: t }];

  test("a cut-off reply offers a prominent Continue when the provider can continue", () => {
    const { rerender } = render(<AssistantMessage message={msg(text("Once upon"), { finishReason: "length" })} streaming={false} canContinue />);
    fireEvent.click(screen.getByRole("button", { name: /^continue$/i }));
    expect(useChat.getState().continueMessage).toHaveBeenCalledWith("a1");
    expect(screen.queryByRole("button", { name: /continue response/i })).toBeNull();
    // stopped by the user, and failed with partial text: also prominent
    rerender(<AssistantMessage message={msg(text("Once"), { finishReason: "aborted" })} streaming={false} canContinue />);
    expect(screen.getByRole("button", { name: /^continue$/i })).toBeInTheDocument();
    rerender(<AssistantMessage message={msg(text("Once"), { finishReason: "error", error: "boom" })} streaming={false} canContinue />);
    expect(screen.getByRole("button", { name: /^continue$/i })).toBeInTheDocument();
  });

  test("a finished reply has Continue among the message actions only; none when the provider can't continue", () => {
    const { rerender } = render(<AssistantMessage message={msg(text("Done."), { finishReason: "stop" })} streaming={false} canContinue />);
    expect(screen.queryByRole("button", { name: /^continue$/i })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /continue response/i }));
    expect(useChat.getState().continueMessage).toHaveBeenCalledWith("a1");
    rerender(<AssistantMessage message={msg(text("Once"), { finishReason: "length" })} streaming={false} />);
    expect(screen.queryByRole("button", { name: /continue/i })).toBeNull();
  });

  test("regenerated replies show the version navigator", () => {
    render(<AssistantMessage message={msg(text("v2"))} streaming={false} branch={{ index: 1, count: 2, ids: ["a0", "a1"] }} />);
    expect(screen.getByText("2 / 2")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /previous version/i }));
    expect(useChat.getState().switchBranch).toHaveBeenCalledWith("a1", -1);
    expect(screen.getByRole("button", { name: /next version/i })).toBeDisabled();
  });

  test("Answer now falls back to stop-and-continue where the provider can continue", () => {
    const thinking = msg([{ type: "reasoning", text: "hmm" }]);
    useChat.setState({ live: { startedAt: Date.now(), local: true, maybeLoading: false, reasoningControl: false, canContinue: true } } as never);
    const { rerender } = render(<AssistantMessage message={thinking} streaming />);
    fireEvent.click(screen.getByRole("button", { name: /answer now/i }));
    expect(useChat.getState().answerNow).toHaveBeenCalled();
    // not while tool calls are part of the reply, nor when the provider can't continue
    rerender(<AssistantMessage message={msg([{ type: "tool_call", id: "t", name: "x", args: {}, status: "done" }, { type: "reasoning", text: "hmm" }])} streaming />);
    expect(screen.queryByRole("button", { name: /answer now/i })).toBeNull();
    useChat.setState({ live: { startedAt: Date.now(), local: false, maybeLoading: false, reasoningControl: false, canContinue: false } } as never);
    rerender(<AssistantMessage message={thinking} streaming />);
    expect(screen.queryByRole("button", { name: /answer now/i })).toBeNull();
    useChat.setState({ live: undefined } as never);
  });
});

test("a waiting file call shows the access question, and its buttons answer for this reply", () => {
  const answerFileAccess = vi.fn();
  useChat.setState({
    answerFileAccess,
    live: { startedAt: Date.now(), local: false, maybeLoading: false, reasoningControl: false, fileAccess: { callId: "t1", tools: ["read_file"], paths: ["a.pdf"] } },
  } as never);
  render(<AssistantMessage message={msg([{ type: "tool_call", id: "t1", name: "read_file", args: { path: "a.pdf" }, status: "waiting" }])} streaming />);
  expect(screen.getByText(/waiting for your ok/i)).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Deny" }));
  expect(answerFileAccess).toHaveBeenCalledWith("a1", "deny");
  useChat.setState({ live: undefined } as never);
});
