import { vi } from "vitest";
import { enabledTools, runTool, BUILTIN_TOOLS, registerTool, unregisterTool } from "./registry";
import { DEFAULT_SETTINGS } from "../settingsDefaults";
import type { Tool } from "./types";

vi.mock("../ipc", () => ({
  search: { webSearch: vi.fn() },
  fetch: { readable: vi.fn() },
}));

test("all built-in tools are enabled by default and honour settings switches", () => {
  const names = enabledTools(DEFAULT_SETTINGS).map((t) => t.definition.name);
  expect(names).toEqual(["web_search", "fetch_url", "get_current_datetime", "calculator"]);
  const s = structuredClone(DEFAULT_SETTINGS);
  s.tools.webSearch.enabled = false;
  s.tools.calculator.enabled = false;
  expect(enabledTools(s).map((t) => t.definition.name)).toEqual(["fetch_url", "get_current_datetime"]);
});

test("every built-in tool has an object JSON schema", () => {
  for (const t of BUILTIN_TOOLS) {
    expect(t.definition.parameters).toMatchObject({ type: "object" });
    expect(t.definition.description.length).toBeGreaterThan(10);
  }
});

test("runTool dispatches, reports unknown tools, and wraps thrown errors", async () => {
  const ctx = { settings: DEFAULT_SETTINGS };
  expect(await runTool("calculator", { expression: "1+1" }, ctx)).toEqual({ content: "2", isError: false });
  expect(await runTool("missing", {}, ctx)).toEqual({ content: "Unknown tool: missing", isError: true });

  const boom: Tool = {
    definition: { name: "boom", description: "always throws", parameters: { type: "object", properties: {} } },
    run: async () => {
      throw new Error("kaboom");
    },
  };
  registerTool(boom);
  try {
    expect(await runTool("boom", {}, ctx)).toEqual({ content: "Error: kaboom", isError: true });
  } finally {
    unregisterTool("boom");
  }
});

test("a tool result starting with Error: is flagged as an error", async () => {
  const r = await runTool("calculator", { expression: "1/0" }, { settings: DEFAULT_SETTINGS });
  expect(r.isError).toBe(true);
});
