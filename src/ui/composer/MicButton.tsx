// Voice input: records from the microphone, transcribes through the configured STT server and hands the
// transcript to the composer. Only shown once Settings → Voice has a transcription server.

import { useEffect, useRef, useState } from "react";
import { Loader2, Mic, Square, X } from "lucide-react";
import { secrets, toAppError } from "../../engine/ipc";
import { startRecording, uploadFor, type Recording } from "../../engine/voice/recorder";
import { STT_SECRET, sttConfigured, transcribe } from "../../engine/voice/stt";
import { cn } from "../../lib/cn";
import { useSettings } from "../../stores/settings";
import { Tooltip } from "../common/Tooltip";

type MicState = "idle" | "starting" | "recording" | "transcribing";

export const formatDuration = (ms: number) => {
  const s = Math.floor(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};

export function MicButton({ onTranscript, onError, disabled }: { onTranscript(text: string): void; onError(message: string): void; disabled?: boolean }) {
  const stt = useSettings((s) => s.settings.voice.stt);
  const [state, setState] = useState<MicState>("idle");
  const [elapsed, setElapsed] = useState(0);
  const rec = useRef<Recording | null>(null);
  const abort = useRef<AbortController | null>(null);

  useEffect(() => {
    if (state !== "recording") return;
    const started = Date.now();
    setElapsed(0);
    const t = setInterval(() => setElapsed(Date.now() - started), 250);
    return () => clearInterval(t);
  }, [state]);
  // Unmount: never leave the microphone open.
  useEffect(
    () => () => {
      rec.current?.cancel();
      abort.current?.abort();
    },
    [],
  );

  if (!sttConfigured(stt)) return null;

  const start = async () => {
    setState("starting");
    try {
      rec.current = await startRecording();
      setState("recording");
    } catch (e) {
      setState("idle");
      onError(e instanceof Error ? e.message : String(e));
    }
  };

  const cancel = () => {
    rec.current?.cancel();
    rec.current = null;
    abort.current?.abort();
    setState("idle");
  };

  const finish = async () => {
    const r = rec.current;
    rec.current = null;
    if (!r) return;
    setState("transcribing");
    const ac = new AbortController();
    abort.current = ac;
    try {
      const blob = await r.stop();
      if (blob.size === 0) throw new Error("Nothing was recorded.");
      const upload = await uploadFor(blob);
      const key = stt.hasApiKey ? ((await secrets.get(STT_SECRET).catch(() => null)) ?? undefined) : undefined;
      const text = await transcribe(stt, key, upload, ac.signal);
      if (text) onTranscript(text);
      else onError("No speech was recognised.");
    } catch (e) {
      if (toAppError(e).kind !== "cancelled" && !ac.signal.aborted) onError(e instanceof Error ? e.message : String(e));
    } finally {
      if (abort.current === ac) abort.current = null;
      setState("idle");
    }
  };

  if (state === "recording" || state === "transcribing") {
    return (
      <div className="flex h-9 items-center gap-1 rounded-full bg-hover pl-3 pr-1 text-sm" role="status" aria-live="polite">
        {state === "recording" ? (
          <>
            <span className="h-2 w-2 animate-pulse rounded-full bg-danger" aria-hidden />
            <span className="w-10 tabular-nums text-secondary" aria-label="Recording time">
              {formatDuration(elapsed)}
            </span>
          </>
        ) : (
          <span className="flex items-center gap-1.5 pr-1 text-secondary">
            <Loader2 className="h-3.5 w-3.5 animate-spin" /> Transcribing…
          </span>
        )}
        <Tooltip label="Cancel">
          <button type="button" aria-label="Cancel recording" onClick={cancel} className="flex h-7 w-7 items-center justify-center rounded-full text-secondary hover:bg-main hover:text-primary">
            <X className="h-4 w-4" />
          </button>
        </Tooltip>
        {state === "recording" && (
          <Tooltip label="Stop and transcribe">
            <button
              type="button"
              aria-label="Stop recording"
              onClick={() => void finish()}
              className="flex h-7 w-7 items-center justify-center rounded-full bg-accent text-accent-fg hover:opacity-90"
            >
              <Square className="h-3 w-3 fill-current" />
            </button>
          </Tooltip>
        )}
      </div>
    );
  }

  return (
    <Tooltip label="Dictate">
      <button
        type="button"
        aria-label="Voice input"
        disabled={disabled || state === "starting"}
        onClick={() => void start()}
        className={cn("flex h-9 w-9 items-center justify-center rounded-full text-primary hover:bg-hover disabled:opacity-40")}
      >
        {state === "starting" ? <Loader2 className="h-4 w-4 animate-spin" /> : <Mic className="h-4.5 w-4.5" />}
      </button>
    </Tooltip>
  );
}
