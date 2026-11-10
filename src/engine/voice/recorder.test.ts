import { micErrorMessage, pickMimeType, startRecording, uploadFor } from "./recorder";

class FakeRecorder {
  static isTypeSupported = (t: string) => t === "audio/webm;codecs=opus";
  static last: FakeRecorder | undefined;
  state: "inactive" | "recording" = "inactive";
  mimeType: string;
  ondataavailable: ((e: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;
  constructor(
    public stream: unknown,
    opts?: { mimeType?: string },
  ) {
    this.mimeType = opts?.mimeType ?? "";
    FakeRecorder.last = this;
  }
  start() {
    this.state = "recording";
    this.ondataavailable?.({ data: new Blob(["abc"]) });
  }
  stop() {
    this.state = "inactive";
    this.ondataavailable?.({ data: new Blob(["def"]) });
    queueMicrotask(() => this.onstop?.());
  }
}

const track = { stop: vi.fn() };
const getUserMedia = vi.fn();

beforeEach(() => {
  track.stop.mockClear();
  getUserMedia.mockReset();
  vi.stubGlobal("MediaRecorder", FakeRecorder);
  Object.defineProperty(navigator, "mediaDevices", { value: { getUserMedia }, configurable: true });
});
afterEach(() => vi.unstubAllGlobals());

describe("startRecording", () => {
  it("records chunks into one blob and releases the microphone", async () => {
    getUserMedia.mockResolvedValue({ getTracks: () => [track] });
    const rec = await startRecording();
    expect(getUserMedia).toHaveBeenCalledWith({ audio: expect.objectContaining({ channelCount: 1 }) });
    expect(FakeRecorder.last!.mimeType).toBe("audio/webm;codecs=opus");
    const blob = await rec.stop();
    expect(await blob.text()).toBe("abcdef");
    expect(blob.type).toBe("audio/webm;codecs=opus");
    expect(track.stop).toHaveBeenCalled();
  });

  it("cancel releases the microphone", async () => {
    getUserMedia.mockResolvedValue({ getTracks: () => [track] });
    const rec = await startRecording();
    rec.cancel();
    await Promise.resolve();
    expect(track.stop).toHaveBeenCalled();
  });

  it("turns a permission denial into guidance", async () => {
    getUserMedia.mockRejectedValue(Object.assign(new Error("denied"), { name: "NotAllowedError" }));
    await expect(startRecording()).rejects.toThrow(/Microphone access was blocked.*Privacy & security/);
  });

  it("releases the microphone when the recorder cannot start", async () => {
    getUserMedia.mockResolvedValue({ getTracks: () => [track] });
    class Broken {
      static isTypeSupported = () => true;
      constructor() {
        throw new Error("nope");
      }
    }
    vi.stubGlobal("MediaRecorder", Broken);
    await expect(startRecording()).rejects.toThrow(/Couldn't start recording: nope/);
    expect(track.stop).toHaveBeenCalled();
  });

  it("fails clearly without MediaRecorder", async () => {
    vi.stubGlobal("MediaRecorder", undefined);
    await expect(startRecording()).rejects.toThrow(/isn't available/);
  });
});

describe("helpers", () => {
  it("words the common media errors", () => {
    expect(micErrorMessage({ name: "NotFoundError" })).toBe("No microphone found.");
    expect(micErrorMessage({ name: "NotReadableError" })).toMatch(/in use/);
    expect(micErrorMessage(new Error("boom"))).toBe("Couldn't start recording: boom");
  });

  it("picks the first supported container", () => {
    expect(pickMimeType((t) => t === "audio/ogg;codecs=opus")).toBe("audio/ogg;codecs=opus");
    expect(pickMimeType(() => false)).toBeUndefined();
  });

  it("uploads WAV when conversion works, else the original recording", async () => {
    const blob = new Blob(["xyz"], { type: "audio/webm;codecs=opus" });
    const wav = await uploadFor(blob, async () => new Uint8Array([9]));
    expect(wav).toEqual({ data: new Uint8Array([9]), mime: "audio/wav", filename: "speech.wav" });
    const raw = await uploadFor(blob, async () => {
      throw new Error("no decoder");
    });
    expect(raw.mime).toBe("audio/webm");
    expect(raw.filename).toBe("speech.webm");
    expect(Array.from(raw.data)).toEqual([120, 121, 122]);
  });
});
