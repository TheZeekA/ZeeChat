import { vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";

vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn() }));
vi.mock("../../engine/ipc", async (orig) => ({ ...(await orig<typeof import("../../engine/ipc")>()), secrets: { get: vi.fn().mockResolvedValue(null), set: vi.fn() } }));

import { DEFAULT_SETTINGS } from "../../engine/settingsDefaults";
import { useSettings } from "../../stores/settings";
import { ToolsTab } from "./ToolsTab";

test("'Ask before reading existing files' is on by default and switches the setting", () => {
  const update = vi.fn().mockResolvedValue(undefined);
  useSettings.setState({ settings: structuredClone(DEFAULT_SETTINGS), loaded: true, update } as never);
  render(<ToolsTab />);
  const sw = screen.getByRole("switch", { name: "Ask before reading existing files" });
  expect(sw).toHaveAttribute("aria-checked", "true");
  fireEvent.click(sw);
  expect(update).toHaveBeenCalledWith({ tools: { workspace: { askBeforeReading: false } } });
});
