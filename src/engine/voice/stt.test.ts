import { DEFAULT_SETTINGS, normalizeSettings } from "../settingsDefaults";
import { fakeHttp, fakeHttpFailure } from "../../test/helpers";
import { guessSttStyle, sttConfigured, transcribe, transcriptFrom, transcriptionFields, transcriptionUrl, type SttSettings } from "./stt";
import { speechBody, speechUrl, synthesize } from "./tts";

const stt = (over: Partial<SttSettings> = {}): SttSettings => ({ ...DEFAULT_SETTINGS.voice.stt, baseUrl: "http://localhost:8000/v1", ...over });
const audio = { data: new Uint8Array([1, 2, 3]), mime: "audio/wav", filename: "speech.wav" };

describe("voice settings", () => {
  it("defaults voice off with system voices, and fills it into older settings", () => {
    const s = normalizeSettings({ theme: "dark" });
    expect(s.voice.stt.baseUrl).toBe("");
    expect(s.voice.tts.engine).toBe("system");
    expect(s.voice.autoRead).toBe(false);
    expect(sttConfigured(s.voice.stt)).toBe(false);
    expect(sttConfigured(stt())).toBe(true);
  });

  it("guesses the endpoint style from the URL", () => {
    expect(guessSttStyle("http://localhost:8000/v1")).toBe("openai");
    expect(guessSttStyle("https://api.openai.com/v1/")).toBe("openai");
    expect(guessSttStyle("http://localhost:8080")).toBe("whispercpp");
  });
});

describe("transcription request", () => {
  it("builds the URL per endpoint style", () => {
    expect(transcriptionUrl(stt())).toBe("http://localhost:8000/v1/audio/transcriptions");
    expect(transcriptionUrl(stt({ baseUrl: "http://localhost:8080/", style: "whispercpp" }))).toBe("http://localhost:8080/inference");
    expect(transcriptionUrl(stt({ baseUrl: "http://localhost:8080/v1", style: "whispercpp" }))).toBe("http://localhost:8080/inference");
  });

  it("sends file, model, language (when set) and response_format", () => {
    const names = (s: SttSettings) => transcriptionFields(s, audio).map((f) => f.name);
    expect(names(stt())).toEqual(["file", "model", "response_format"]);
    expect(names(stt({ language: "de", model: "" }))).toEqual(["file", "language", "response_format"]);
  });

  it("reads JSON or plain-text transcripts", () => {
    expect(transcriptFrom('{"text":" Hello there. "}')).toBe("Hello there.");
    expect(transcriptFrom("plain words\n")).toBe("plain words");
  });

  it("uploads a multipart body as base64 with the bearer key", async () => {
    const calls = fakeHttp(200, '{"text":"hello world"}');
    await expect(transcribe(stt(), "sk-1", audio)).resolves.toBe("hello world");
    const req = calls[0].args.req as { url: string; method: string; headers: Record<string, string>; bodyBase64: string; body: unknown };
    expect(req.url).toBe("http://localhost:8000/v1/audio/transcriptions");
    expect(req.method).toBe("POST");
    expect(req.body).toBeNull();
    expect(req.headers.Authorization).toBe("Bearer sk-1");
    const boundary = req.headers["Content-Type"].match(/boundary=(.+)$/)![1];
    const text = atob(req.bodyBase64);
    expect(text.startsWith(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="speech.wav"`)).toBe(true);
    expect(text).toContain('name="model"\r\n\r\nwhisper-1\r\n');
    expect(text.endsWith(`--${boundary}--\r\n`)).toBe(true);
  });

  it("reports HTTP errors with a hint on 404", async () => {
    fakeHttp(404, "Not Found");
    await expect(transcribe(stt(), undefined, audio)).rejects.toThrow(/Transcription failed: HTTP 404.*endpoint style/);
  });

  it("reports unreachable servers", async () => {
    fakeHttpFailure("error sending request: connection refused");
    await expect(transcribe(stt(), undefined, audio)).rejects.toThrow(/Can't reach the transcription server at http:\/\/localhost:8000\/v1/);
  });
});

describe("speech endpoint", () => {
  const tts = { ...DEFAULT_SETTINGS.voice.tts, engine: "endpoint" as const, baseUrl: "http://localhost:8880/v1" };

  it("builds an OpenAI /audio/speech request", () => {
    expect(speechUrl(tts)).toBe("http://localhost:8880/v1/audio/speech");
    expect(speechBody(tts, "Hi.")).toEqual({ model: "kokoro", input: "Hi.", voice: "af_heart", response_format: "mp3" });
    expect(speechBody({ ...tts, rate: 1.5 }, "Hi.")).toMatchObject({ speed: 1.5 });
  });

  it("returns the audio as a blob typed by the response", async () => {
    const calls = fakeHttp(200, "ID3fakeaudio", { "content-type": "audio/mpeg" });
    const blob = await synthesize(tts, "k", "Hello.");
    expect(blob.type).toBe("audio/mpeg");
    expect(blob.size).toBe("ID3fakeaudio".length);
    const req = calls[0].args.req as { body: string; headers: Record<string, string> };
    expect(JSON.parse(req.body)).toMatchObject({ input: "Hello.", voice: "af_heart" });
    expect(req.headers.Authorization).toBe("Bearer k");
  });

  it("surfaces server errors", async () => {
    fakeHttp(400, '{"detail":"voice not found"}');
    await expect(synthesize(tts, undefined, "Hello.")).rejects.toThrow("Speech failed: voice not found");
  });
});
