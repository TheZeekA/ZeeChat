import { vi } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";

vi.mock("../../engine/ipc", async (orig) => ({
  ...(await orig<typeof import("../../engine/ipc")>()),
  db: { setSettings: vi.fn().mockResolvedValue(undefined) },
  appIcon: { apply: vi.fn() },
}));
vi.mock("../common/appIcon", async (orig) => ({
  ...(await orig<typeof import("../common/appIcon")>()),
  renderAppIconPngs: vi.fn().mockResolvedValue([{ size: 16, png: "AAAA" }]),
}));

import { AppIconSection } from "./AppIconSection";
import { useSettings } from "../../stores/settings";
import { DEFAULT_SETTINGS } from "../../engine/settingsDefaults";
import { appIcon } from "../../engine/ipc";
import { renderAppIconPngs } from "../common/appIcon";

beforeEach(() => {
  useSettings.setState({ settings: structuredClone(DEFAULT_SETTINGS), loaded: true });
  vi.mocked(appIcon.apply).mockReset().mockResolvedValue({ shortcutsUpdated: 2, elevationDeclined: false });
  vi.mocked(renderAppIconPngs).mockClear();
});

test("colour options only show for the symbol, and Apply renders, applies and saves it", async () => {
  render(<AppIconSection />);
  expect(screen.getByRole("radio", { name: /classic/i })).toHaveAttribute("aria-checked", "true");
  expect(screen.queryByLabelText(/custom colour/i)).toBeNull();

  fireEvent.click(screen.getByRole("radio", { name: /symbol/i }));
  fireEvent.click(screen.getByRole("button", { name: "Colour #2979FF" }));
  // choosing does not apply until the button is pressed
  expect(useSettings.getState().settings.appIcon.variant).toBe("classic");

  fireEvent.click(screen.getByRole("button", { name: /apply/i }));
  await waitFor(() => expect(useSettings.getState().settings.appIcon).toEqual({ variant: "symbol", color: "#2979FF" }));
  expect(renderAppIconPngs).toHaveBeenCalledWith({ variant: "symbol", color: "#2979FF" });
  expect(appIcon.apply).toHaveBeenCalledWith([{ size: 16, png: "AAAA" }]);
  expect(screen.getByRole("status")).toHaveTextContent("2 shortcuts updated");
});

test("classic restores the built-in icon and a declined UAC prompt is reported", async () => {
  useSettings.setState({ settings: { ...structuredClone(DEFAULT_SETTINGS), appIcon: { variant: "light", color: "#FF1744" } } });
  vi.mocked(appIcon.apply).mockResolvedValue({ shortcutsUpdated: 1, elevationDeclined: true });
  render(<AppIconSection />);
  fireEvent.click(screen.getByRole("radio", { name: /classic/i }));
  fireEvent.click(screen.getByRole("button", { name: /apply/i }));
  await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent(/admin permission was declined/));
  expect(appIcon.apply).toHaveBeenCalledWith([]);
  expect(renderAppIconPngs).not.toHaveBeenCalled();
});

test("errors are shown and the setting is not saved", async () => {
  vi.mocked(appIcon.apply).mockRejectedValue({ kind: "io", message: "boom" });
  render(<AppIconSection />);
  fireEvent.click(screen.getByRole("radio", { name: /light/i }));
  fireEvent.click(screen.getByRole("button", { name: /apply/i }));
  await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("Could not apply the icon: boom"));
  expect(useSettings.getState().settings.appIcon.variant).toBe("classic");
});
