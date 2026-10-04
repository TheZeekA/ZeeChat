import { vi } from "vitest";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import type { Message, Part } from "../../engine/types";

vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn() }));
vi.mock("shiki", () => ({
  codeToHtml: vi.fn(async (code: string) => `<pre class="shiki"><code>${code}</code></pre>`),
}));
vi.mock("../../stores/chat", async (orig) => {
  const real = await orig<typeof import("../../stores/chat")>();
  real.useChat.setState({ regenerate: vi.fn().mockResolvedValue(undefined) } as never);
  return real;
});

import { confidenceClass, showToken, TokenView } from "./TokenView";
import { AssistantMessage } from "./AssistantMessage";
import { useChat } from "../../stores/chat";

type TextPart = Extract<Part, { type: "text" }>;
const L = Math.log;

const part: TextPart = {
  type: "text",
  text: "Sure: The cat sat",
  tokensStart: 6,
  tokens: [
    { t: "The", lp: L(0.95), top: [{ t: "The", lp: L(0.95) }, { t: "A", lp: L(0.04) }] },
    { t: " cat", lp: L(0.3), top: [{ t: " dog", lp: L(0.6) }, { t: " cat", lp: L(0.3) }, { t: " bird", lp: L(0.1) }] },
    { t: " sat", lp: L(0.7) },
  ],
};

const tokenEl = (text: string) => {
  const el = [...document.querySelectorAll<HTMLElement>("[data-token]")].find((e) => e.textContent === text);
  if (!el) throw new Error(`no token ${JSON.stringify(text)}`);
  return el;
};

test("tints tokens by probability and shows the summary line", () => {
  render(<TokenView parts={[part]} />);
  expect(screen.getByText(/average confidence/i)).toHaveTextContent("Average confidence 65%");
  expect(screen.getByText(/lowest/i)).toHaveTextContent("Lowest 30%");
  expect(screen.getByText(/tokens below 50%/i)).toHaveTextContent("1 of 3 tokens below 50%");
  expect(tokenEl("The").className).toContain(confidenceClass(0.95));
  expect(tokenEl(" cat").className).toContain(confidenceClass(0.3));
  expect(confidenceClass(0.95)).not.toBe(confidenceClass(0.3));
  // Untracked text before the tokens (the prefill) is shown plainly.
  expect(screen.getByText("Sure:")).not.toHaveAttribute("data-token");
});

test("focusing a token shows its top alternatives with percentages", () => {
  render(<TokenView parts={[part]} onPick={vi.fn()} />);
  fireEvent.focus(tokenEl(" cat"));
  const pop = screen.getByRole("dialog", { name: /token alternatives/i });
  expect(within(pop).getByRole("button", { name: /continue with ␣dog \(60%\)/i })).toBeEnabled();
  expect(within(pop).getByRole("button", { name: /chosen ␣cat \(30%\)/i })).toBeDisabled();
  expect(within(pop).getByRole("button", { name: /␣bird \(10%\)/i })).toBeInTheDocument();
});

test("hovering opens the popover after a short pause", () => {
  vi.useFakeTimers();
  try {
    render(<TokenView parts={[part]} />);
    fireEvent.mouseOver(tokenEl("The"));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    act(() => void vi.advanceTimersByTime(300));
    expect(screen.getByRole("dialog", { name: /token alternatives/i })).toHaveTextContent("A");
  } finally {
    vi.useRealTimers();
  }
});

test("picking an alternative passes the text before the token plus the alternative", () => {
  const onPick = vi.fn();
  render(<TokenView parts={[part]} onPick={onPick} />);
  fireEvent.focus(tokenEl(" cat"));
  fireEvent.click(screen.getByRole("button", { name: /continue with ␣dog/i }));
  expect(onPick).toHaveBeenCalledWith("Sure: The dog");
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
});

test("without onPick the alternatives are disabled and explain why", () => {
  render(<TokenView parts={[part]} pickDisabledReason="This provider can't start a reply with given text" />);
  fireEvent.focus(tokenEl(" cat"));
  const dog = screen.getByRole("button", { name: /␣dog/i });
  expect(dog).toBeDisabled();
  expect(dog).toHaveAttribute("title", "This provider can't start a reply with given text");
  expect(screen.getByRole("dialog")).toHaveTextContent(/can't start a reply/);
});

test("truncated token data is noted and the rest of the text shown plainly", () => {
  render(<TokenView parts={[{ type: "text", text: "ab and more", tokens: [{ t: "ab", lp: 0 }], tokensTruncated: true }]} />);
  expect(screen.getByText(/only part of the reply/i)).toBeInTheDocument();
  expect(screen.getByText("and more", { exact: false })).not.toHaveAttribute("data-token");
});

test("showToken makes whitespace visible", () => {
  expect(showToken(" a ")).toBe("␣a␣");
  expect(showToken("\n")).toBe("⏎");
  expect(showToken("")).toBe("∅");
});

// ---- inside the assistant message ------------------------------------------------------

const msg = (parts: Message["parts"]): Message => ({ id: "a1", conversationId: "c", role: "assistant", parts, createdAt: 1 });

test("the Token confidence action only appears when the reply has tokens, and toggles the view", () => {
  const { rerender } = render(<AssistantMessage message={msg([{ type: "text", text: "plain" }])} streaming={false} />);
  expect(screen.queryByRole("button", { name: /token confidence/i })).not.toBeInTheDocument();

  rerender(<AssistantMessage message={msg([part])} streaming={false} canPrefill />);
  const toggle = screen.getByRole("button", { name: /token confidence/i });
  expect(screen.queryByTestId("token-view")).not.toBeInTheDocument();
  fireEvent.click(toggle);
  expect(screen.getByTestId("token-view")).toBeInTheDocument();
  expect(toggle).toHaveAttribute("aria-pressed", "true");
  fireEvent.click(toggle);
  expect(screen.queryByTestId("token-view")).not.toBeInTheDocument();
});

test("picking an alternative regenerates the reply as a new branch with the prefill", () => {
  const regenerate = useChat.getState().regenerate as ReturnType<typeof vi.fn>;
  regenerate.mockClear();
  render(<AssistantMessage message={msg([part])} streaming={false} canPrefill />);
  fireEvent.click(screen.getByRole("button", { name: /token confidence/i }));
  fireEvent.focus(tokenEl(" cat"));
  fireEvent.click(screen.getByRole("button", { name: /continue with ␣dog/i }));
  expect(regenerate).toHaveBeenCalledWith("a1", { prefill: "Sure: The dog" });
});

test("providers that can't prefill get disabled alternatives", () => {
  render(<AssistantMessage message={msg([part])} streaming={false} />);
  fireEvent.click(screen.getByRole("button", { name: /token confidence/i }));
  fireEvent.focus(tokenEl(" cat"));
  expect(screen.getByRole("button", { name: /␣dog/i })).toBeDisabled();
});
