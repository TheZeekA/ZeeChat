// Read aloud: one message at a time, through the system voices (Web Speech) or an OpenAI-compatible
// speech endpoint. Endpoint playback is sentence-chunked: chunk n+1 is synthesised while chunk n plays.

import { create } from "zustand";
import { secrets, toAppError } from "../engine/ipc";
import { TTS_SECRET } from "../engine/voice/stt";
import { chunkSentences, speakableText } from "../engine/voice/speechText";
import { synthesize, type TtsSettings } from "../engine/voice/tts";
import type { Message } from "../engine/types";
import { useSettings } from "./settings";

/** Chunks synthesised ahead of the one playing. */
export const LOOKAHEAD = 2;

type SpeechStatus = "idle" | "loading" | "speaking";

interface SpeechState {
  /** Id of the message being read (null = nothing). */
  speakingId: string | null;
  status: SpeechStatus;
  /** Last failure, and the message it happened on. */
  error?: { id: string; message: string };
  /** Reads `markdown` aloud (stops whatever is playing first). */
  speak(id: string, markdown: string): Promise<void>;
  stop(): void;
  clearError(): void;
}

/** Injectable platform hooks (tests replace them). */
export const __speechDeps = {
  synthesize,
  getApiKey: async (): Promise<string | undefined> => (await secrets.get(TTS_SECRET).catch(() => null)) ?? undefined,
  /** Plays one audio blob to the end; resolves early (without error) when `signal` aborts. */
  playBlob(blob: Blob, signal: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(blob);
      // The rate went to the server as `speed`; playbackRate stays 1 so the pitch is untouched.
      const audio = new Audio(url);
      const done = () => {
        signal.removeEventListener("abort", onAbort);
        URL.revokeObjectURL(url);
      };
      const onAbort = () => {
        audio.pause();
        done();
        resolve();
      };
      signal.addEventListener("abort", onAbort, { once: true });
      audio.onended = () => {
        done();
        resolve();
      };
      audio.onerror = () => {
        done();
        reject(new Error("The speech server returned audio this app can't play."));
      };
      audio.play().catch((e) => {
        done();
        reject(e instanceof Error ? e : new Error(String(e)));
      });
    });
  },
  synth: (): SpeechSynthesis | undefined => (typeof speechSynthesis !== "undefined" ? speechSynthesis : undefined),
};

let controller: AbortController | null = null;

/** Visible text of a message (text parts only; reasoning and tool output are never read). */
export const messageSpeechText = (m: Pick<Message, "parts">) =>
  m.parts
    .filter((p): p is Extract<Message["parts"][number], { type: "text" }> => p.type === "text")
    .map((p) => p.text)
    .join("\n\n");

/** Plays chunks in order, synthesising up to LOOKAHEAD chunks ahead. */
export async function playChunks(
  chunks: string[],
  tts: TtsSettings,
  apiKey: string | undefined,
  signal: AbortSignal,
  onPlaying: () => void,
  deps: Pick<typeof __speechDeps, "synthesize" | "playBlob"> = __speechDeps,
): Promise<void> {
  const pending: Array<Promise<Blob> | undefined> = [];
  const fetchAt = (i: number) => {
    if (i < chunks.length && !pending[i]) {
      const p = deps.synthesize(tts, apiKey, chunks[i], signal);
      p.catch(() => {}); // surfaced when awaited
      pending[i] = p;
    }
  };
  for (let i = 0; i < chunks.length; i++) {
    for (let k = i; k <= i + LOOKAHEAD; k++) fetchAt(k);
    const blob = await pending[i]!;
    if (signal.aborted) return;
    onPlaying();
    await deps.playBlob(blob, signal);
    if (signal.aborted) return;
  }
}

function speakSystem(chunks: string[], tts: TtsSettings, signal: AbortSignal, onPlaying: () => void): Promise<void> {
  const synth = __speechDeps.synth();
  if (!synth) return Promise.reject(new Error("System voices aren't available in this webview."));
  const voice = tts.systemVoice ? synth.getVoices().find((v) => v.voiceURI === tts.systemVoice) : undefined;
  return new Promise((resolve, reject) => {
    if (!chunks.length) return resolve();
    signal.addEventListener("abort", () => {
      synth.cancel();
      resolve();
    }, { once: true });
    synth.cancel();
    chunks.forEach((c, i) => {
      const u = new SpeechSynthesisUtterance(c);
      if (voice) {
        u.voice = voice;
        u.lang = voice.lang;
      }
      u.rate = tts.rate || 1;
      if (i === 0) u.onstart = onPlaying;
      if (i === chunks.length - 1) u.onend = () => resolve();
      u.onerror = (e) => {
        if (e.error === "canceled" || e.error === "interrupted") return resolve();
        reject(new Error(`Speech failed: ${e.error}`));
      };
      synth.speak(u);
    });
  });
}

export const useSpeech = create<SpeechState>((set, get) => ({
  speakingId: null,
  status: "idle",

  async speak(id, markdown) {
    get().stop();
    const chunks = chunkSentences(speakableText(markdown));
    if (!chunks.length) return;
    const ac = new AbortController();
    controller = ac;
    set({ speakingId: id, status: "loading", error: undefined });
    const tts = useSettings.getState().settings.voice.tts;
    const playing = () => {
      if (controller === ac) set({ status: "speaking" });
    };
    try {
      if (tts.engine === "endpoint") {
        if (!tts.baseUrl.trim()) throw new Error("Set a speech endpoint in Settings → Voice, or switch to system voices.");
        const key = tts.hasApiKey ? await __speechDeps.getApiKey() : undefined;
        await playChunks(chunks, tts, key, ac.signal, playing);
      } else {
        await speakSystem(chunks, tts, ac.signal, playing);
      }
    } catch (e) {
      if (controller === ac && !ac.signal.aborted && toAppError(e).kind !== "cancelled") {
        set({ error: { id, message: e instanceof Error ? e.message : String(e) } });
      }
    } finally {
      if (controller === ac) {
        controller = null;
        set({ speakingId: null, status: "idle" });
      }
    }
  },

  stop() {
    if (controller) {
      controller.abort();
      controller = null;
    }
    __speechDeps.synth()?.cancel();
    if (get().speakingId !== null || get().status !== "idle") set({ speakingId: null, status: "idle" });
  },

  clearError() {
    set({ error: undefined });
  },
}));
