import { vi } from "vitest";
import { fetchUrlTool, NO_READABLE_TEXT } from "./fetchUrl";
import { isEmptyResult } from "../toolLoop";
import { DEFAULT_SETTINGS } from "../settingsDefaults";

vi.mock("../ipc", () => ({
  fetch: { readable: vi.fn() },
}));

import { fetch as ipcFetch } from "../ipc";

test("returns title, url and text", async () => {
  vi.mocked(ipcFetch.readable).mockResolvedValue({ title: "Example", url: "https://example.com/", text: "Body" });
  const out = await fetchUrlTool.run({ url: "https://example.com" }, { settings: DEFAULT_SETTINGS });
  expect(out).toBe("Title: Example\nURL: https://example.com/\n\nBody");
});

test("rejects non-http urls before calling the backend", async () => {
  vi.mocked(ipcFetch.readable).mockClear();
  const out = await fetchUrlTool.run({ url: "file:///etc/passwd" }, { settings: DEFAULT_SETTINGS });
  expect(out).toMatch(/^Error: .*http/);
  expect(ipcFetch.readable).not.toHaveBeenCalled();
});

test("a page without readable text says so (and counts as an empty result)", async () => {
  vi.mocked(ipcFetch.readable).mockResolvedValue({ title: "Weather API", url: "https://openweathermap.org/api", text: "  " });
  const out = await fetchUrlTool.run({ url: "https://openweathermap.org/api" }, { settings: DEFAULT_SETTINGS });
  expect(out).toBe(`Title: Weather API\nURL: https://openweathermap.org/api\n\n${NO_READABLE_TEXT} this page probably needs JavaScript to show its content. Try a different source.`);
  expect(isEmptyResult(out)).toBe(true);
  expect(isEmptyResult("Title: Example\nURL: https://example.com/\n\nBody")).toBe(false);
});
