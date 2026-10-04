import { render, screen, fireEvent } from "@testing-library/react";
import { measureContext } from "../../engine/context";
import type { Message } from "../../engine/types";
import { ContextMeter, meterLevel } from "./ContextMeter";

const history = (chars: number): Message[] => [
  { id: "u", conversationId: "c", role: "user", createdAt: 1, parts: [{ type: "text", text: "x".repeat(chars) }] },
];

test("levels: ok below 80%, warn from 80%, over from 100%", () => {
  expect(meterLevel(0.5)).toBe("ok");
  expect(meterLevel(0.8)).toBe("warn");
  expect(meterLevel(1)).toBe("over");
});

test("shows the share used and a breakdown with the policy when nearly full", () => {
  const usage = measureContext({ numCtx: 4096, history: history(3.5 * 2600), modelId: "m", draftText: "hello" });
  render(<ContextMeter data={{ usage, tokens: usage.used, policy: "truncate" }} />);
  const btn = screen.getByRole("button", { name: /context window \d+% used/i });
  expect(btn).toHaveAttribute("data-level", "warn");
  fireEvent.mouseEnter(btn);
  const tip = screen.getByRole("tooltip");
  expect(tip).toHaveTextContent(/\/ 3,072 tokens/);
  expect(tip).toHaveTextContent(/Reserved for the reply1,024/);
  expect(tip).toHaveTextContent(/Draft/);
  expect(tip).toHaveTextContent(/Nearly full\. The oldest messages will be left out/);
});

test("over the limit with the stop policy says sending is blocked", () => {
  const usage = measureContext({ numCtx: 2048, history: history(20000), modelId: "m" });
  render(<ContextMeter data={{ usage, tokens: usage.used, policy: "stop" }} />);
  const btn = screen.getByRole("button", { name: /context window/i });
  expect(btn).toHaveAttribute("data-level", "over");
  fireEvent.mouseEnter(btn);
  expect(screen.getByRole("tooltip")).toHaveTextContent(/Over the limit\. Sending is blocked/);
});

test("without a known window it shows the token count only", () => {
  render(<ContextMeter data={{ tokens: 12345, policy: "truncate" }} />);
  expect(screen.getByLabelText(/about 12,345 tokens/i)).toHaveTextContent("12.3k");
});
