// Per-model generation settings (ModelInfo.params). Opened from Providers → model row and the ModelPicker.

import { useEffect, useMemo, useState } from "react";
import { canThink, cleanParams, contextWindowFor, reasoningBudgetSupported, resolveParams, supportedParams, thinkLevelsFor } from "../../engine/params";
import type { GenParams, ModelInfo, ProviderConfig } from "../../engine/types";
import { useProviders } from "../../stores/providers";
import { useSettings } from "../../stores/settings";
import { useUi } from "../../stores/ui";
import { Button } from "../common/Button";
import { Modal } from "../common/Modal";
import { FitBadge } from "../models/FitBadge";
import { useOllamaFit } from "../models/hooks";
import { NumberField, ParamRow, ParamsEditor, ResetButton, ThinkSelect, type NumberFieldDef } from "./ParamsEditor";
import { PresetNote } from "./PresetNote";

const FLAVOR_LABEL = { llamacpp: "llama.cpp", llamaswap: "llama-swap", lmstudio: "LM Studio", generic: "OpenAI-compatible" } as const;

const BUDGET_HINT = {
  gemini: "Most tokens Gemini may think for (sent as thinkingBudget; 0 = no thinking, -1 = Gemini decides). Allowed values depend on the model.",
  local: "Most tokens the model may think for before ZeeChat ends its thinking and it answers, as if you pressed Answer now. Approximate.",
};

const formatBytes = (n: number) => (n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : `${Math.round(n / 1e6)} MB`);

export interface ModelSettingsDialogProps {
  open: boolean;
  onClose(): void;
  provider: ProviderConfig;
  model: ModelInfo;
  onSave(params: GenParams | undefined): void | Promise<void>;
}

export function ModelSettingsDialog({ open, onClose, provider, model, onSave }: ModelSettingsDialogProps) {
  const settings = useSettings((s) => s.settings);
  const [draft, setDraft] = useState<GenParams>(model.params ?? {});
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    if (open) setDraft(model.params ?? {});
  }, [open, model.params]);

  const inherited = useMemo(() => {
    const base = resolveParams({ modelId: model.id, model: { ...model, params: undefined }, settings });
    return { ...base, numCtx: contextWindowFor({}, model, settings) };
  }, [model, settings]);
  const fields = supportedParams(provider.kind, provider.flavor);
  const levels = thinkLevelsFor(provider.kind, provider.flavor, model, model.id);
  const thinking = canThink(provider.kind, provider.flavor, model, model.id);
  const budgetDef: NumberFieldDef = {
    key: "reasoningBudget",
    label: "Reasoning budget",
    hint: provider.kind === "gemini" ? BUDGET_HINT.gemini : BUDGET_HINT.local,
    min: provider.kind === "gemini" ? -1 : 0,
    step: 256,
    integer: true,
    empty: "no limit",
  };
  const dirty = JSON.stringify(cleanParams(draft) ?? {}) !== JSON.stringify(model.params ?? {});
  const nCtx = contextWindowFor(resolveParams({ modelId: model.id, model: { ...model, params: draft }, settings }), model, settings);
  const fit = useOllamaFit(provider, model.id, model.sizeBytes, nCtx);

  const facts = [
    provider.name,
    provider.kind === "openai" && provider.flavor ? FLAVOR_LABEL[provider.flavor] : undefined,
    model.contextLength ? `${model.contextLength.toLocaleString()} ctx max` : undefined,
    model.sizeBytes ? formatBytes(model.sizeBytes) : undefined,
  ].filter(Boolean);

  return (
    <Modal open={open} onClose={onClose} title="Model settings" className="max-w-xl">
      <div className="flex flex-col gap-3 px-5 py-4">
        <div>
          <div className="truncate text-sm font-medium text-primary">{model.label ?? model.id}</div>
          <div className="truncate text-xs text-tertiary">{facts.join(" · ")}</div>
        </div>
        <PresetNote modelId={model.id} enabled={settings.generation.usePresets} />
        {thinking && (
          <ParamRow
            label="Thinking"
            hint="Whether the model reasons before answering, and how hard."
            htmlFor="ms-think"
            reset={draft.think !== undefined ? <ResetButton label="Reset Thinking" onClick={() => setDraft(({ think: _t, ...rest }) => rest)} /> : null}
          >
            <ThinkSelect id="ms-think" value={draft.think} inherited={inherited.think} levels={levels} onChange={(think) => setDraft((d) => ({ ...d, think }))} />
          </ParamRow>
        )}
        {reasoningBudgetSupported(provider.kind, provider.flavor, model, model.id) && (
          <NumberField
            def={budgetDef}
            value={draft.reasoningBudget}
            inherited={undefined}
            onChange={(v) => setDraft(({ reasoningBudget: _b, ...rest }) => (v === undefined ? rest : { ...rest, reasoningBudget: v }))}
            idPrefix="ms"
          />
        )}
        <ParamsEditor
          value={draft}
          inherited={inherited}
          onChange={setDraft}
          fields={fields}
          idPrefix="ms"
          maxContext={model.contextLength}
          contextNote={
            fit ? (
              <div className="flex items-center justify-end gap-2 pb-1 pr-7 text-xs text-tertiary">
                VRAM at {nCtx.toLocaleString()} tokens <FitBadge fit={fit} nCtx={nCtx} />
              </div>
            ) : null
          }
        />
        {provider.kind !== "ollama" && fields.has("numCtx") && (
          <p className="text-xs text-tertiary">This server sets its own context size; the value here is only used to budget the conversation.</p>
        )}
      </div>
      <div className="flex items-center justify-between gap-2 border-t border-line px-5 py-3">
        <Button variant="ghost" size="sm" onClick={() => setDraft({})} disabled={Object.keys(draft).length === 0}>
          Reset all
        </Button>
        <div className="flex gap-2">
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant="primary"
            disabled={saving || !dirty}
            onClick={async () => {
              setSaving(true);
              try {
                await onSave(cleanParams(draft));
                onClose();
              } finally {
                setSaving(false);
              }
            }}
          >
            Save
          </Button>
        </div>
      </div>
    </Modal>
  );
}

/** Store-connected instance driven by `useUi().modelSettings` (ModelPicker entry point). */
export function ModelSettingsHost() {
  const target = useUi((s) => s.modelSettings);
  const close = useUi((s) => s.closeModelSettings);
  const provider = useProviders((s) => (target ? s.providers.find((p) => p.id === target.providerId) : undefined));
  const model = provider?.models.find((m) => m.id === target?.modelId);
  if (!target || !provider || !model) return null;
  return (
    <ModelSettingsDialog
      open
      onClose={close}
      provider={provider}
      model={model}
      onSave={(params) => useProviders.getState().setModelParams(provider.id, model.id, params)}
    />
  );
}
