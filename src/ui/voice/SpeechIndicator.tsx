// Floating "Reading aloud · Stop" pill, so playback can be stopped without hunting for the message.

import { Loader2, Square, Volume2 } from "lucide-react";
import { useSpeech } from "../../stores/speech";

export function SpeechIndicator() {
  const id = useSpeech((s) => s.speakingId);
  const status = useSpeech((s) => s.status);
  if (!id || id === "voice-test") return null;
  return (
    <div className="pointer-events-none absolute inset-x-0 top-14 z-20 flex justify-center">
      <div className="pointer-events-auto flex items-center gap-2 rounded-full border border-line bg-elevated py-1 pl-3 pr-1 text-xs text-secondary shadow-sm" role="status">
        {status === "loading" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Volume2 className="h-3.5 w-3.5" />}
        {status === "loading" ? "Preparing speech…" : "Reading aloud"}
        <button
          type="button"
          aria-label="Stop reading"
          onClick={() => useSpeech.getState().stop()}
          className="flex h-6 w-6 items-center justify-center rounded-full text-primary hover:bg-hover"
        >
          <Square className="h-3 w-3 fill-current" />
        </button>
      </div>
    </div>
  );
}
