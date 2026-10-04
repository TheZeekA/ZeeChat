// Recommended sampler settings from model cards, keyed by model family (detected from the model id).
// These are the lowest-priority layer in resolveParams(); anything the user sets wins.

import type { GenParams } from "./types";

export interface ModelPreset {
  id: string;
  /** Human-readable family name shown in the UI. */
  label: string;
  params: GenParams;
  /** Used instead of `params` when thinking is explicitly off (hybrid thinking models). */
  noThink?: GenParams;
  /** The model card says "no system prompt": fold it into the first user turn instead. */
  foldSystemPrompt?: boolean;
}

interface PresetRule extends ModelPreset {
  match: RegExp;
}

const QWEN3_THINKING: GenParams = { temperature: 0.6, topP: 0.95, topK: 20, minP: 0 };
const QWEN3_INSTRUCT: GenParams = { temperature: 0.7, topP: 0.8, topK: 20, minP: 0 };

// First match wins, so more specific families come before the ones whose names they contain
// (qwen3.5 / qwen3-coder before qwen3, magistral before mistral, R1 distills before llama/qwen).
const RULES: PresetRule[] = [
  { id: "qwq", label: "QwQ", match: /qwq/, params: { temperature: 0.6, topP: 0.95, topK: 40, minP: 0 } },
  { id: "deepseek-r1", label: "DeepSeek R1", match: /deepseek-?r1|r1-distill/, params: { temperature: 0.6, topP: 0.95 }, foldSystemPrompt: true },
  { id: "qwen3.5-coder", label: "Qwen3.5 Coder", match: /qwen3\.5.*coder/, params: { temperature: 0.6, topP: 0.95, topK: 20 } },
  { id: "qwen3.5", label: "Qwen3.5", match: /qwen3\.5/, params: { temperature: 1.0, topP: 0.95, topK: 20, presencePenalty: 1.5 } },
  { id: "qwen3-coder", label: "Qwen3 Coder", match: /qwen3-?coder/, params: { temperature: 0.7, topP: 0.8, topK: 20, repeatPenalty: 1.05 } },
  { id: "qwen3-thinking", label: "Qwen3 (thinking)", match: /qwen3.*thinking/, params: QWEN3_THINKING },
  { id: "qwen3-instruct", label: "Qwen3 Instruct", match: /qwen3.*instruct/, params: QWEN3_INSTRUCT },
  { id: "qwen3", label: "Qwen3", match: /qwen3/, params: QWEN3_THINKING, noThink: QWEN3_INSTRUCT },
  { id: "gpt-oss", label: "gpt-oss", match: /gpt-oss/, params: { temperature: 1.0, topP: 1.0 } },
  { id: "gemma", label: "Gemma 3/4", match: /gemma-?[34]/, params: { temperature: 1.0, topP: 0.95, topK: 64, minP: 0.01 } },
  { id: "magistral", label: "Magistral", match: /magistral/, params: { temperature: 0.7, topP: 0.95 } },
  { id: "mistral", label: "Mistral", match: /ministral|mistral|devstral/, params: { temperature: 0.15 } },
  { id: "llama3", label: "Llama 3", match: /llama-?3/, params: { temperature: 0.6, topP: 0.9 } },
  { id: "glm4", label: "GLM-4", match: /glm-?4/, params: { temperature: 0.6, topP: 0.95 } },
  { id: "phi4", label: "Phi-4", match: /phi-?4/, params: { temperature: 0.8 } },
];

/** The recommended preset for a model id, or undefined for unknown families. */
export function findPreset(modelId: string): ModelPreset | undefined {
  const id = modelId.toLowerCase();
  const rule = RULES.find((r) => r.match.test(id));
  if (!rule) return undefined;
  const { match: _match, ...preset } = rule;
  return preset;
}

/** Preset params for the current thinking state (hybrid models use different samplers with thinking off). */
export function presetParams(preset: ModelPreset | undefined, thinking: boolean | string | undefined): GenParams {
  if (!preset) return {};
  return thinking === false && preset.noThink ? preset.noThink : preset.params;
}
