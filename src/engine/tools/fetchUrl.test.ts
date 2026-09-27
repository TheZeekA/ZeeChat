import { vi } from "vitest";
import { fetchUrlTool } from "./fetchUrl";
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
