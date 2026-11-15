import { vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { FileAccessCard } from "./FileAccessCard";

test("asks about the files and answers with each button", () => {
  const onAnswer = vi.fn();
  render(<FileAccessCard request={{ callId: "c1", tools: ["read_file"], paths: ["Budget 2026.pdf"] }} onAnswer={onAnswer} />);
  expect(screen.getByRole("group", { name: /look at your existing files/i })).toBeInTheDocument();
  expect(screen.getByText("Budget 2026.pdf")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Allow this time" }));
  fireEvent.click(screen.getByRole("button", { name: "Allow for this chat" }));
  fireEvent.click(screen.getByRole("button", { name: "Deny" }));
  expect(onAnswer.mock.calls.map((c) => c[0])).toEqual(["once", "chat", "deny"]);
});

test("a batch with list_files and reads shows both, and says the answer covers this reply", () => {
  render(<FileAccessCard request={{ callId: "c1", tools: ["list_files", "read_file"], paths: ["2026 GST.pdf"] }} onAnswer={() => {}} />);
  expect(screen.getByText(/list the files in your Workspace/i)).toBeInTheDocument();
  expect(screen.getByText("2026 GST.pdf")).toBeInTheDocument();
  expect(screen.getByText(/any other files it needs in this reply/i)).toBeInTheDocument();
});

test("focus goes to the card, not a button, so a stray Enter grants nothing", () => {
  render(<FileAccessCard request={{ callId: "c1", tools: ["read_file"], paths: ["a.pdf"] }} onAnswer={() => {}} />);
  expect(screen.getByRole("group")).toHaveFocus();
});

test("Escape denies", () => {
  const onAnswer = vi.fn();
  render(<FileAccessCard request={{ callId: "c1", tools: ["read_file"], paths: ["a.pdf"] }} onAnswer={onAnswer} />);
  fireEvent.keyDown(screen.getByRole("group"), { key: "Escape" });
  expect(onAnswer).toHaveBeenCalledWith("deny");
});

test("paths are plain text and a long list collapses", () => {
  const paths = ["<b>x</b>.md", "2.md", "3.md", "4.md", "5.md", "6.md", "7.md"];
  const { container } = render(<FileAccessCard request={{ callId: "c1", tools: ["read_file"], paths }} onAnswer={() => {}} />);
  expect(screen.getByText("<b>x</b>.md")).toBeInTheDocument();
  expect(container.querySelector("b")).toBeNull();
  expect(screen.getByText("and 2 more")).toBeInTheDocument();
  expect(screen.queryByText("6.md")).toBeNull();
});
