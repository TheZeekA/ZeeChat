import { vi } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";

vi.mock("../../engine/ipc", async (orig) => ({
  ...(await orig<typeof import("../../engine/ipc")>()),
  db: { setSettings: vi.fn().mockResolvedValue(undefined) },
}));

import { GeneralTab } from "./GeneralTab";
import { useSettings } from "../../stores/settings";
import { useProviders } from "../../stores/providers";
import { DEFAULT_SETTINGS } from "../../engine/settingsDefaults";
import { db } from "../../engine/ipc";

beforeEach(() => {
  useSettings.setState({ settings: structuredClone(DEFAULT_SETTINGS), loaded: true });
  useProviders.setState({
    providers: [{ id: "p1", kind: "ollama", name: "Ollama", baseUrl: "http://localhost:11434", hasApiKey: false, enabled: true, models: [{ id: "llama3" }] }],
    loaded: true,
  });
  vi.mocked(db.setSettings).mockClear();
});

test("theme select updates settings", async () => {
  render(<GeneralTab />);
  fireEvent.change(screen.getByLabelText(/theme/i), { target: { value: "dark" } });
  await waitFor(() => expect(useSettings.getState().settings.theme).toBe("dark"));
  expect(db.setSettings).toHaveBeenCalled();
});

test("custom instructions persist on blur and send-key toggle persists immediately", async () => {
  render(<GeneralTab />);
  const ta = screen.getByLabelText(/custom instructions/i);
  fireEvent.change(ta, { target: { value: "Be brief." } });
  expect(useSettings.getState().settings.customInstructions).toBe("");
  fireEvent.blur(ta);
  await waitFor(() => expect(useSettings.getState().settings.customInstructions).toBe("Be brief."));

  fireEvent.click(screen.getByRole("switch", { name: /send with enter/i }));
  await waitFor(() => expect(useSettings.getState().settings.sendWithEnter).toBe(false));
});

test("preload model on select defaults on and can be switched off", async () => {
  render(<GeneralTab />);
  const sw = screen.getByRole("switch", { name: /preload model when selected/i });
  expect(sw).toHaveAttribute("aria-checked", "true");
  fireEvent.click(sw);
  await waitFor(() => expect(useSettings.getState().settings.preloadOnSelect).toBe(false));
});

test("default model select lists provider models and stores both ids", async () => {
  render(<GeneralTab />);
  fireEvent.change(screen.getByLabelText(/default model/i), { target: { value: "p1::llama3" } });
  await waitFor(() => expect(useSettings.getState().settings).toMatchObject({ defaultProviderId: "p1", defaultModelId: "llama3" }));
});

test("temperature slider and stream reasoning toggle persist", async () => {
  render(<GeneralTab />);
  fireEvent.change(screen.getByLabelText(/^temperature/i), { target: { value: "0.3" } });
  await waitFor(() => expect(useSettings.getState().settings.generation.temperature).toBe(0.3));
  fireEvent.click(screen.getByRole("switch", { name: /show reasoning/i }));
  await waitFor(() => expect(useSettings.getState().settings.generation.streamReasoning).toBe(false));
});

test("default context length and recommended presets are editable", async () => {
  render(<GeneralTab />);
  const ctx = screen.getByLabelText(/default context length/i);
  expect(ctx).toHaveValue("8192");
  fireEvent.change(ctx, { target: { value: "32768" } });
  await waitFor(() => expect(useSettings.getState().settings.generation.defaultNumCtx).toBe(32768));
  fireEvent.click(screen.getByRole("switch", { name: /apply recommended presets/i }));
  await waitFor(() => expect(useSettings.getState().settings.generation.usePresets).toBe(false));
});

test("global overflow policy defaults to truncate and is editable", async () => {
  render(<GeneralTab />);
  const select = screen.getByLabelText(/when the context is full/i);
  expect(select).toHaveValue("truncate");
  fireEvent.change(select, { target: { value: "summarize" } });
  await waitFor(() => expect(useSettings.getState().settings.generation.overflow).toBe("summarize"));
});

test("background tasks model defaults to the chat's model and can be set and cleared", async () => {
  render(<GeneralTab />);
  const select = screen.getByLabelText(/background tasks model/i) as HTMLSelectElement;
  expect(select.value).toBe("");
  expect(screen.getByRole("option", { name: "Same as chat" })).toBeInTheDocument();
  fireEvent.change(select, { target: { value: "p1::llama3" } });
  await waitFor(() => expect(useSettings.getState().settings.utilityModel).toEqual({ providerId: "p1", modelId: "llama3" }));
  fireEvent.change(select, { target: { value: "" } });
  await waitFor(() => expect(useSettings.getState().settings.utilityModel).toBeUndefined());
});

test("a background tasks model that disappeared is flagged", () => {
  useSettings.setState({ settings: { ...structuredClone(DEFAULT_SETTINGS), utilityModel: { providerId: "gone", modelId: "old" } }, loaded: true });
  render(<GeneralTab />);
  expect(screen.getByText(/no longer available/i)).toBeInTheDocument();
});

test("tool-call temperature: editable, switchable off (null) and back to the default", async () => {
  render(<GeneralTab />);
  const value = screen.getByRole("spinbutton", { name: /tool-call temperature value/i });
  expect(value).toHaveValue(0.3);
  fireEvent.change(value, { target: { value: "0.2" } });
  await waitFor(() => expect(useSettings.getState().settings.generation.toolTemperature).toBe(0.2));
  fireEvent.click(screen.getByRole("switch", { name: /lower temperature for tool rounds/i }));
  await waitFor(() => expect(useSettings.getState().settings.generation.toolTemperature).toBeNull());
  expect(screen.queryByRole("spinbutton", { name: /tool-call temperature value/i })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("switch", { name: /lower temperature for tool rounds/i }));
  await waitFor(() => expect(useSettings.getState().settings.generation.toolTemperature).toBeUndefined());
});
