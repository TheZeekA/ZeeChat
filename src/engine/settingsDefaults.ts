import type { Settings } from "./types";

export const DEFAULT_SETTINGS: Settings = {
  theme: "system",
  customInstructions: "",
  sendWithEnter: true,
  tools: {
    webSearch: { enabled: true, engine: "ddg", searxngUrl: "" },
    fetchUrl: { enabled: true },
    datetime: { enabled: true },
    calculator: { enabled: true },
    workspace: { enabled: true, askBeforeReading: true },
  },
  generation: {
    streamReasoning: true,
    defaultNumCtx: 8192,
    usePresets: true,
    overflow: "truncate",
  },
  mcpServers: [],
  appIcon: { variant: "classic", color: "#FF1744" },
  knowledge: { topK: 6 },
  voice: {
    stt: { baseUrl: "", model: "whisper-1", style: "openai", hasApiKey: false, language: "" },
    tts: { engine: "system", rate: 1, baseUrl: "", model: "kokoro", voice: "af_heart", format: "mp3", hasApiKey: false },
    autoRead: false,
  },
};

type DeepPartial<T> = { [K in keyof T]?: T[K] extends object ? DeepPartial<T[K]> : T[K] };
export type SettingsPatch = DeepPartial<Settings>;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

/**
 * Deep-merges `patch` over `base`. A key that is present in the patch with the value
 * `undefined` clears that setting (used by "reset" controls); absent keys are left alone.
 */
export function mergeSettings<T>(base: T, patch: unknown): T {
  // Never let a malformed value replace a structured settings object.
  if (!isPlainObject(patch) || !isPlainObject(base)) return base;
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) {
      delete out[k];
      continue;
    }
    const current = out[k];
    if (isPlainObject(current) && !isPlainObject(v)) continue;
    if (Array.isArray(current) && !Array.isArray(v)) continue;
    if (typeof current === "string" && v !== null && typeof v !== "string") continue;
    if (typeof current === "number" && v !== null && typeof v !== "number") continue;
    if (typeof current === "boolean" && v !== null && typeof v !== "boolean") continue;
    out[k] = isPlainObject(v) && isPlainObject(current) ? mergeSettings(current, v) : v;
  }
  return out as T;
}

/** Fills any missing fields of a stored settings blob with defaults; ignores a non-object blob. */
export const normalizeSettings = (stored: unknown): Settings =>
  isPlainObject(stored) ? mergeSettings(structuredClone(DEFAULT_SETTINGS), stored) : structuredClone(DEFAULT_SETTINGS);
