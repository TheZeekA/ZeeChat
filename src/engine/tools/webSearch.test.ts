import { vi } from "vitest";
import { webSearchTool } from "./webSearch";
import { DEFAULT_SETTINGS } from "../settingsDefaults";

vi.mock("../ipc", () => ({
  search: { webSearch: vi.fn() },
}));

import { search } from "../ipc";

test("formats results as a numbered list and passes engine settings", async () => {
  vi.mocked(search.webSearch).mockResolvedValue([
    { title: "Rust", url: "https://rust-lang.org", snippet: "A language" },
    { title: "Crates", url: "https://crates.io", snippet: "Packages" },
  ]);
  const settings = structuredClone(DEFAULT_SETTINGS);
  settings.tools.webSearch.engine = "searxng";
  settings.tools.webSearch.searxngUrl = "http://sx.local";
  const out = await webSearchTool.run({ query: "rust", max_results: 2 }, { settings });
  expect(search.webSearch).toHaveBeenCalledWith("searxng", "rust", 2, "http://sx.local");
  expect(out).toBe("1. Rust\n   https://rust-lang.org\n   A language\n\n2. Crates\n   https://crates.io\n   Packages");
});

test("empty results and missing query are reported clearly", async () => {
  vi.mocked(search.webSearch).mockResolvedValue([]);
  expect(await webSearchTool.run({ query: "zzz" }, { settings: DEFAULT_SETTINGS })).toBe("No results found for \"zzz\".");
  expect(await webSearchTool.run({}, { settings: DEFAULT_SETTINGS })).toMatch(/^Error: .*query/);
});
