import { Sparkles } from "lucide-react";
import { findPreset } from "../../engine/presets";
import type { GenParams } from "../../engine/types";

const SHORT: Partial<Record<keyof GenParams, string>> = {
  temperature: "temperature",
  topP: "top_p",
  topK: "top_k",
  minP: "min_p",
  presencePenalty: "presence",
  repeatPenalty: "repeat",
};

export const formatParams = (p: GenParams) =>
  (Object.keys(SHORT) as Array<keyof GenParams>)
    .filter((k) => p[k] !== undefined)
    .map((k) => `${SHORT[k]} ${String(p[k])}`)
    .join(" · ");

/** Shows which model-card preset fills in the values the user hasn't set. */
export function PresetNote({ modelId, enabled }: { modelId: string; enabled: boolean }) {
  const preset = findPreset(modelId);
  let text: string;
  if (!preset) text = "No recommended preset for this model family; the server's defaults apply where nothing is set.";
  else if (!enabled) text = `Recommended preset for ${preset.label} is available but presets are off (Settings → General).`;
  else {
    text = `Using the recommended ${preset.label} preset where nothing is set: ${formatParams(preset.params)}`;
    if (preset.noThink) text += ` (thinking off: ${formatParams(preset.noThink)})`;
    if (preset.foldSystemPrompt) text += ". The system prompt is sent inside the first message, as this model expects";
    text += ".";
  }
  return (
    <p className="flex items-start gap-2 rounded-lg bg-elevated px-3 py-2 text-xs text-secondary" data-testid="preset-note">
      <Sparkles className="mt-0.5 h-3.5 w-3.5 shrink-0 text-tertiary" />
      <span>{text}</span>
    </p>
  );
}
