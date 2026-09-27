import { matchShortcut, isEditableTarget } from "./shortcuts";

const ev = (init: Partial<KeyboardEvent> & { key: string }) => new KeyboardEvent("keydown", { bubbles: true, ...init });

test("matches ctrl or meta plus a letter, case-insensitively", () => {
  expect(matchShortcut(ev({ key: "k", ctrlKey: true }), "ctrl+k")).toBe(true);
  expect(matchShortcut(ev({ key: "K", ctrlKey: true }), "ctrl+k")).toBe(true);
  expect(matchShortcut(ev({ key: "k", metaKey: true }), "ctrl+k")).toBe(true);
  expect(matchShortcut(ev({ key: "k" }), "ctrl+k")).toBe(false);
});

test("requires shift when specified and rejects extra modifiers", () => {
  expect(matchShortcut(ev({ key: "S", ctrlKey: true, shiftKey: true }), "ctrl+shift+s")).toBe(true);
  expect(matchShortcut(ev({ key: "s", ctrlKey: true }), "ctrl+shift+s")).toBe(false);
  expect(matchShortcut(ev({ key: "n", ctrlKey: true, shiftKey: true }), "ctrl+n")).toBe(false);
  expect(matchShortcut(ev({ key: "n", ctrlKey: true, altKey: true }), "ctrl+n")).toBe(false);
});

test("plain keys like Escape match without modifiers and ignore repeats", () => {
  expect(matchShortcut(ev({ key: "Escape" }), "escape")).toBe(true);
  expect(matchShortcut(ev({ key: "Escape", repeat: true }), "escape")).toBe(false);
});

test("isEditableTarget detects inputs, textareas and contenteditable", () => {
  const input = document.createElement("input");
  const div = document.createElement("div");
  const ce = document.createElement("div");
  ce.setAttribute("contenteditable", "true");
  expect(isEditableTarget(input)).toBe(true);
  expect(isEditableTarget(div)).toBe(false);
  expect(isEditableTarget(ce)).toBe(true);
  expect(isEditableTarget(null)).toBe(false);
});
