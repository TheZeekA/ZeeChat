import { vi } from "vitest";

vi.mock("../engine/ipc", () => ({
  db: { getSettings: vi.fn(), setSettings: vi.fn() },
}));

import { db } from "../engine/ipc";
import { useSettings } from "./settings";
import { DEFAULT_SETTINGS } from "../engine/settingsDefaults";

beforeEach(() => {
  vi.mocked(db.getSettings).mockReset();
  vi.mocked(db.setSettings).mockReset().mockResolvedValue(undefined);
  useSettings.setState({ settings: structuredClone(DEFAULT_SETTINGS), loaded: false });
});

test("load fills missing fields with defaults", async () => {
  vi.mocked(db.getSettings).mockResolvedValue({ theme: "dark", tools: { webSearch: { engine: "brave" } } });
  await useSettings.getState().load();
  const s = useSettings.getState().settings;
  expect(s.theme).toBe("dark");
  expect(s.tools.webSearch.engine).toBe("brave");
  expect(s.tools.webSearch.enabled).toBe(true);
  expect(s.sendWithEnter).toBe(true);
  expect(useSettings.getState().loaded).toBe(true);
});

test("update deep-merges and persists the full settings object", async () => {
  await useSettings.getState().update({ tools: { calculator: { enabled: false } }, customInstructions: "hi" });
  const s = useSettings.getState().settings;
  expect(s.tools.calculator.enabled).toBe(false);
  expect(s.tools.webSearch.enabled).toBe(true);
  expect(s.customInstructions).toBe("hi");
  expect(db.setSettings).toHaveBeenCalledWith(s);
});

test("update can clear a value by passing undefined explicitly (temperature reset)", async () => {
  await useSettings.getState().update({ generation: { temperature: 0.7, maxTokens: 500 } });
  expect(useSettings.getState().settings.generation.temperature).toBe(0.7);
  await useSettings.getState().update({ generation: { temperature: undefined } });
  expect(useSettings.getState().settings.generation.temperature).toBeUndefined();
  expect(useSettings.getState().settings.generation.maxTokens).toBe(500);
  await useSettings.getState().update({ generation: { maxTokens: undefined } });
  expect(useSettings.getState().settings.generation.maxTokens).toBeUndefined();
});
