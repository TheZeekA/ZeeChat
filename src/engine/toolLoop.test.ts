import { callKey, createRepeatGuard, isToolCallText, queryTerms, toolPairProblems } from "./toolLoop";
import type { Message } from "./types";

test("callKey ignores object key order but keeps values", () => {
  expect(callKey("web_search", { query: "a", max_results: 3 })).toBe(callKey("web_search", { max_results: 3, query: "a" }));
  expect(callKey("web_search", { query: "a" })).not.toBe(callKey("web_search", { query: "A" }));
});

test("queryTerms drops filler words and splits punctuation", () => {
  expect([...queryTerms("Open-Meteo API documentation forecast_days")].sort()).toEqual(["days", "forecast", "meteo", "open"]);
});

describe("repeat guard", () => {
  const ok = (content = "1. result") => ({ content, isError: false });

  test("an identical answered lookup is a repeat with its earlier result", () => {
    const g = createRepeatGuard();
    expect(g.check("web_search", { query: "x" })).toEqual({ kind: "run" });
    g.record("web_search", { query: "x" }, ok("found"));
    expect(g.check("web_search", { query: "x" })).toEqual({ kind: "repeat", content: "found", isError: false });
  });

  test("a failed lookup may be retried once, then it is a repeat", () => {
    const g = createRepeatGuard();
    g.record("fetch_url", { url: "u" }, { content: "Error: timeout", isError: true });
    expect(g.check("fetch_url", { url: "u" })).toEqual({ kind: "run", retry: true });
    g.record("fetch_url", { url: "u" }, { content: "Error: timeout", isError: true });
    expect(g.check("fetch_url", { url: "u" })).toMatchObject({ kind: "repeat", isError: true });
  });

  test("the alternating searches from the incident are caught once the first was answered", () => {
    const g = createRepeatGuard();
    g.record("web_search", { query: "Open-Meteo API forecast_days parameter 3 days" }, ok());
    for (const q of [
      "Open-Meteo forecast_days parameter",
      "Open-Meteo API documentation forecast days",
      "Open-Meteo API forecast days parameter",
    ]) {
      expect(g.check("web_search", { query: q })).toMatchObject({ kind: "similar" });
    }
  });

  test("searches that add a place, source, date or detail still run", () => {
    const g = createRepeatGuard();
    g.record("web_search", { query: "Open-Meteo forecast days" }, ok());
    expect(g.check("web_search", { query: "Open-Meteo forecast days Waihi" })).toEqual({ kind: "run" });
    expect(g.check("web_search", { query: "Open-Meteo forecast days 2026" })).toEqual({ kind: "run" });
    expect(g.check("web_search", { query: "Waihi New Zealand latitude longitude" })).toEqual({ kind: "run" });
  });

  test("a search that found nothing (or failed) doesn't block a related one", () => {
    const g = createRepeatGuard();
    g.record("web_search", { query: "waihi weather api python" }, ok('No results found for "waihi weather api python".'));
    expect(g.check("web_search", { query: "waihi weather" })).toEqual({ kind: "run" });
  });

  test("tools that may change things are never held back", () => {
    const g = createRepeatGuard();
    g.record("mcp__files__write", { path: "a" }, ok());
    expect(g.check("mcp__files__write", { path: "a" })).toEqual({ kind: "run" });
  });
});

test("toolPairProblems flags unanswered and re-declared calls", () => {
  const m = (role: Message["role"], parts: Message["parts"]): Message => ({ id: role, conversationId: "c", role, createdAt: 1, parts });
  const call = (id: string) => ({ type: "tool_call" as const, id, name: "t", args: {}, status: "done" as const });
  const result = (id: string) => ({ type: "tool_result" as const, toolCallId: id, name: "t", content: "r" });
  expect(toolPairProblems([m("user", []), m("assistant", [call("a")]), m("tool", [result("a")])])).toEqual([]);
  expect(
    toolPairProblems([m("assistant", [call("a")]), m("tool", [result("a")]), m("assistant", [call("a"), call("b")]), m("tool", [result("b")])]),
  ).toEqual(["call a declared again", "call a has no result"]);
});

test("isToolCallText spots tool-call markup written as text, not answers that mention one", () => {
  expect(isToolCallText('<tool_call>\n{"name": "fetch_url", "arguments": {"url": "x"}}\n</tool_call>')).toBe(true);
  expect(isToolCallText('{"name": "web_search", "arguments": {"query": "x"}}')).toBe(true);
  expect(isToolCallText('```json\n{"name": "web_search", "parameters": {}}\n```')).toBe(true);
  expect(isToolCallText("[TOOL_CALLS] [...]")).toBe(true);
  expect(isToolCallText("Here's the script:\n```python\nimport requests\n```")).toBe(false);
  expect(isToolCallText('{"name": "Waihi", "lat": -37.39}')).toBe(false);
  expect(isToolCallText("")).toBe(false);
});
