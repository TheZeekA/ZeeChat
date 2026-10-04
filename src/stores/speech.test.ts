vi.mock("../engine/ipc", async (orig) => ({
  ...(await orig<typeof import("../engine/ipc")>()),
  secrets: { get: vi.fn(async () => "tts-key"), set: vi.fn(), delete: vi.fn() },
}));

import { DEFAULT_SETTINGS } from "../engine/settingsDefaults";
import { __speechDeps, LOOKAHEAD, messageSpeechText, playChunks, useSpeech } from "./speech";
import { useSettings } from "./settings";

const tts = { ...DEFAULT_SETTINGS.voice.tts, engine: "endpoint" as const, baseUrl: "http://localhost:8880/v1" };
const original = { ...__speechDeps };

afterEach(() => {
  Object.assign(__speechDeps, original);
  useSpeech.getState().stop();
  useSpeech.setState({ error: undefined });
});

describe("playChunks", () => {
  it("plays in order while synthesising at most LOOKAHEAD chunks ahead", async () => {
    const log: string[] = [];
    let synthCalls = 0;
    const deps = {
      synthesize: vi.fn(async (_t: unknown, _k: unknown, text: string) => {
        synthCalls++;
        log.push(`synth ${text}`);
        return new Blob([text]);
      }),
      playBlob: vi.fn(async (blob: Blob) => {
        log.push(`play ${await blob.text()} (synthesised ${synthCalls})`);
      }),
    };
    const playing = vi.fn();
    await playChunks(["a", "b", "c", "d", "e"], tts, "k", new AbortController().signal, playing, deps);
    expect(log.filter((l) => l.startsWith("play")).map((l) => l.slice(5, 6))).toEqual(["a", "b", "c", "d", "e"]);
    // when "a" starts, only a + LOOKAHEAD chunks have been requested
    expect(log.find((l) => l.startsWith("play a"))).toBe(`play a (synthesised ${1 + LOOKAHEAD})`);
    expect(deps.synthesize).toHaveBeenCalledTimes(5);
    expect(deps.synthesize.mock.calls[0][1]).toBe("k");
    expect(playing).toHaveBeenCalledTimes(5);
  });

  it("stops when aborted", async () => {
    const ac = new AbortController();
    const played: string[] = [];
    const deps = {
      synthesize: async (_t: unknown, _k: unknown, text: string) => new Blob([text]),
      playBlob: async (blob: Blob) => {
        played.push(await blob.text());
        ac.abort();
      },
    };
    await playChunks(["a", "b", "c"], tts, undefined, ac.signal, () => {}, deps);
    expect(played).toEqual(["a"]);
  });
});

describe("useSpeech", () => {
  it("reads markdown through the endpoint and returns to idle", async () => {
    useSettings.setState({ settings: { ...structuredClone(DEFAULT_SETTINGS), voice: { ...DEFAULT_SETTINGS.voice, tts: { ...tts, hasApiKey: true } } } });
    const spoken: string[] = [];
    __speechDeps.synthesize = vi.fn(async (_t, key, text) => {
      expect(key).toBe("tts-key");
      return new Blob([text]);
    });
    __speechDeps.playBlob = vi.fn(async (blob: Blob) => {
      expect(useSpeech.getState()).toMatchObject({ speakingId: "m1", status: "speaking" });
      spoken.push(await blob.text());
    });
    await useSpeech.getState().speak("m1", "# Title\n\nThis is a sentence that is long enough.\n\n```js\ncode()\n```");
    expect(spoken).toEqual(["Title. This is a sentence that is long enough."]);
    expect(useSpeech.getState()).toMatchObject({ speakingId: null, status: "idle" });
  });

  it("records an error against the message", async () => {
    useSettings.setState({ settings: { ...structuredClone(DEFAULT_SETTINGS), voice: { ...DEFAULT_SETTINGS.voice, tts } } });
    __speechDeps.synthesize = vi.fn(async () => {
      throw new Error("Speech failed: voice not found");
    });
    await useSpeech.getState().speak("m2", "Hello there, this is long enough to be one chunk.");
    expect(useSpeech.getState().error).toEqual({ id: "m2", message: "Speech failed: voice not found" });
    expect(useSpeech.getState().speakingId).toBeNull();
  });

  it("asks for an endpoint when none is set", async () => {
    useSettings.setState({ settings: { ...structuredClone(DEFAULT_SETTINGS), voice: { ...DEFAULT_SETTINGS.voice, tts: { ...tts, baseUrl: "" } } } });
    await useSpeech.getState().speak("m3", "Hello.");
    expect(useSpeech.getState().error?.message).toMatch(/Settings → Voice/);
  });

  it("speaks with system voices, one utterance per chunk, and stop cancels", async () => {
    useSettings.setState({ settings: { ...structuredClone(DEFAULT_SETTINGS), voice: { ...DEFAULT_SETTINGS.voice, tts: { ...DEFAULT_SETTINGS.voice.tts, rate: 1.25 } } } });
    const queued: Array<{ text: string; rate: number; onend?: () => void; onstart?: () => void }> = [];
    const synth = { speak: vi.fn((u) => queued.push(u)), cancel: vi.fn(), getVoices: () => [] };
    __speechDeps.synth = () => synth as unknown as SpeechSynthesis;
    vi.stubGlobal(
      "SpeechSynthesisUtterance",
      class {
        rate = 1;
        constructor(public text: string) {}
      },
    );
    const done = useSpeech.getState().speak("m4", "The first sentence is right here, and it is long. The second sentence follows it, also long.");
    await vi.waitFor(() => expect(queued).toHaveLength(2));
    expect(queued.map((u) => u.text)).toEqual(["The first sentence is right here, and it is long.", "The second sentence follows it, also long."]);
    expect(queued[0].rate).toBe(1.25);
    queued[0].onstart?.();
    expect(useSpeech.getState().status).toBe("speaking");
    useSpeech.getState().stop();
    await done;
    expect(synth.cancel).toHaveBeenCalled();
    expect(useSpeech.getState().speakingId).toBeNull();
    vi.unstubAllGlobals();
  });
});

describe("messageSpeechText", () => {
  it("joins text parts only", () => {
    expect(
      messageSpeechText({
        parts: [
          { type: "reasoning", text: "thinking" },
          { type: "text", text: "One." },
          { type: "tool_call", id: "1", name: "x", args: {}, status: "done" },
          { type: "text", text: "Two." },
        ],
      }),
    ).toBe("One.\n\nTwo.");
  });
});
