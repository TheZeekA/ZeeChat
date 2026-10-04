vi.mock("../../engine/ipc", async (orig) => ({
  ...(await orig<typeof import("../../engine/ipc")>()),
  secrets: { get: vi.fn(async () => "stt-key"), set: vi.fn(), delete: vi.fn() },
}));

import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { DEFAULT_SETTINGS } from "../../engine/settingsDefaults";
import { useSettings } from "../../stores/settings";
import { fakeHttp } from "../../test/helpers";
import { formatDuration, MicButton } from "./MicButton";

class FakeRecorder {
  static isTypeSupported = () => true;
  state = "inactive";
  mimeType = "audio/webm";
  ondataavailable: ((e: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;
  start() {
    this.state = "recording";
  }
  stop() {
    this.state = "inactive";
    this.ondataavailable?.({ data: new Blob(["audio"]) });
    queueMicrotask(() => this.onstop?.());
  }
}

const getUserMedia = vi.fn();
const configure = (baseUrl: string, hasApiKey = false) =>
  useSettings.setState({
    settings: { ...structuredClone(DEFAULT_SETTINGS), voice: { ...DEFAULT_SETTINGS.voice, stt: { ...DEFAULT_SETTINGS.voice.stt, baseUrl, hasApiKey } } },
  });

beforeEach(() => {
  getUserMedia.mockReset();
  vi.stubGlobal("MediaRecorder", FakeRecorder);
  Object.defineProperty(navigator, "mediaDevices", { value: { getUserMedia }, configurable: true });
});
afterEach(() => vi.unstubAllGlobals());

describe("MicButton", () => {
  it("is hidden until a transcription server is configured", () => {
    configure("");
    const { container } = render(<MicButton onTranscript={() => {}} onError={() => {}} />);
    expect(container).toBeEmptyDOMElement();
  });

  it("records, shows the timer, and hands over the transcript", async () => {
    configure("http://localhost:8000/v1", true);
    getUserMedia.mockResolvedValue({ getTracks: () => [{ stop: vi.fn() }] });
    const calls = fakeHttp(200, '{"text":"hello from the mic"}');
    const onTranscript = vi.fn();
    render(<MicButton onTranscript={onTranscript} onError={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "Voice input" }));
    expect(await screen.findByLabelText("Recording time")).toHaveTextContent("0:00");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Stop recording" }));
    });
    await waitFor(() => expect(onTranscript).toHaveBeenCalledWith("hello from the mic"));
    const req = calls[0].args.req as { url: string; headers: Record<string, string> };
    expect(req.url).toBe("http://localhost:8000/v1/audio/transcriptions");
    expect(req.headers.Authorization).toBe("Bearer stt-key");
    expect(screen.getByRole("button", { name: "Voice input" })).toBeInTheDocument();
  });

  it("reports a blocked microphone", async () => {
    configure("http://localhost:8080");
    getUserMedia.mockRejectedValue(Object.assign(new Error("denied"), { name: "NotAllowedError" }));
    const onError = vi.fn();
    render(<MicButton onTranscript={() => {}} onError={onError} />);
    fireEvent.click(screen.getByRole("button", { name: "Voice input" }));
    await waitFor(() => expect(onError).toHaveBeenCalledWith(expect.stringMatching(/Microphone access was blocked/)));
    expect(screen.getByRole("button", { name: "Voice input" })).not.toBeDisabled();
  });

  it("cancel discards the recording", async () => {
    configure("http://localhost:8080");
    const stop = vi.fn();
    getUserMedia.mockResolvedValue({ getTracks: () => [{ stop }] });
    const onTranscript = vi.fn();
    render(<MicButton onTranscript={onTranscript} onError={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "Voice input" }));
    fireEvent.click(await screen.findByRole("button", { name: "Cancel recording" }));
    await waitFor(() => expect(stop).toHaveBeenCalled());
    expect(onTranscript).not.toHaveBeenCalled();
  });

  it("formats durations", () => {
    expect(formatDuration(0)).toBe("0:00");
    expect(formatDuration(65_400)).toBe("1:05");
  });
});
