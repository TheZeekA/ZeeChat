vi.mock("../../engine/ipc", async (orig) => ({
  ...(await orig<typeof import("../../engine/ipc")>()),
  db: { setSettings: vi.fn(async () => {}) },
  secrets: { get: vi.fn(async () => null), set: vi.fn(async () => {}), delete: vi.fn(async () => {}) },
}));

import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { secrets } from "../../engine/ipc";
import { DEFAULT_SETTINGS } from "../../engine/settingsDefaults";
import { useSettings } from "../../stores/settings";
import { fakeHttp } from "../../test/helpers";
import { VoiceTab } from "./VoiceTab";

beforeEach(() => useSettings.setState({ settings: structuredClone(DEFAULT_SETTINGS) }));

describe("VoiceTab", () => {
  it("sets the STT server and guesses the endpoint style", () => {
    render(<VoiceTab />);
    const url = screen.getByLabelText("Server URL");
    fireEvent.change(url, { target: { value: "http://localhost:8080" } });
    fireEvent.blur(url);
    expect(useSettings.getState().settings.voice.stt).toMatchObject({ baseUrl: "http://localhost:8080", style: "whispercpp" });
    expect(screen.getByText("Requests go to http://localhost:8080/inference")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Endpoint style"), { target: { value: "openai" } });
    expect(useSettings.getState().settings.voice.stt.style).toBe("openai");
  });

  it("stores the API key in the secret store", async () => {
    render(<VoiceTab />);
    fireEvent.change(screen.getAllByLabelText("API key")[0], { target: { value: "sk-x" } });
    fireEvent.click(screen.getAllByRole("button", { name: "Save" })[0]);
    await waitFor(() => expect(secrets.set).toHaveBeenCalledWith("voice:stt", "sk-x"));
    expect(useSettings.getState().settings.voice.stt.hasApiKey).toBe(true);
  });

  it("tests the transcription server", async () => {
    useSettings.setState({ settings: { ...structuredClone(DEFAULT_SETTINGS), voice: { ...DEFAULT_SETTINGS.voice, stt: { ...DEFAULT_SETTINGS.voice.stt, baseUrl: "http://localhost:8000/v1" } } } });
    fakeHttp(200, '{"text":""}');
    render(<VoiceTab />);
    fireEvent.click(screen.getByRole("button", { name: "Test connection" }));
    expect(await screen.findByText("Connected to http://localhost:8000/v1/audio/transcriptions.")).toBeInTheDocument();
  });

  it("shows endpoint fields for the endpoint engine and toggles auto-read", () => {
    render(<VoiceTab />);
    expect(screen.queryByLabelText("Audio format")).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Voice engine"), { target: { value: "endpoint" } });
    expect(screen.getByLabelText("Audio format")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("switch", { name: "Auto-read replies" }));
    expect(useSettings.getState().settings.voice).toMatchObject({ autoRead: true, tts: { engine: "endpoint" } });
  });
});
