// "Read aloud" message action: speaks the reply's visible text; becomes a stop button while it plays.

import { Loader2, Square, Volume2 } from "lucide-react";
import { cn } from "../../lib/cn";
import { useSpeech } from "../../stores/speech";
import { Tooltip } from "../common/Tooltip";

export function ReadAloudButton({ messageId, text, className }: { messageId: string; text: string; className: string }) {
  const active = useSpeech((s) => s.speakingId === messageId);
  const loading = useSpeech((s) => s.speakingId === messageId && s.status === "loading");
  const error = useSpeech((s) => (s.error?.id === messageId ? s.error.message : undefined));
  if (!text.trim()) return null;
  const label = active ? "Stop reading" : error ? `Read aloud failed: ${error}` : "Read aloud";
  return (
    <Tooltip label={label}>
      <button
        type="button"
        aria-label={active ? "Stop reading" : "Read aloud"}
        aria-pressed={active}
        className={cn(className, active && "bg-active text-primary", error && !active && "text-danger")}
        onClick={() => {
          const s = useSpeech.getState();
          if (active) s.stop();
          else {
            s.clearError();
            void s.speak(messageId, text);
          }
        }}
      >
        {loading ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : active ? <Square className="h-3 w-3 fill-current" /> : <Volume2 className="h-3.5 w-3.5" />}
      </button>
    </Tooltip>
  );
}
