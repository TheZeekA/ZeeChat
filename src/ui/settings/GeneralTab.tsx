import { useEffect, useState } from "react";
import type { OverflowPolicy } from "../../engine/types";
import { useProviders } from "../../stores/providers";
import { OVERFLOW_HINT, OVERFLOW_LABELS, OVERFLOW_POLICIES } from "../params/overflow";
import { DEFAULT_TOOL_TEMPERATURE } from "../../engine/params";
import { useSettings } from "../../stores/settings";
import { Switch } from "../common/Switch";
import { AppIconSection } from "./AppIconSection";
import { Input, Row, Section, Select } from "./Field";

const CONTEXT_CHOICES = [2048, 4096, 8192, 16384, 32768, 65536, 131072];

export function GeneralTab() {
  const settings = useSettings((s) => s.settings);
  const update = useSettings((s) => s.update);
  const providers = useProviders((s) => s.providers);
  const [instructions, setInstructions] = useState(settings.customInstructions);
  useEffect(() => setInstructions(settings.customInstructions), [settings.customInstructions]);

  const defaultValue = settings.defaultProviderId && settings.defaultModelId ? `${settings.defaultProviderId}::${settings.defaultModelId}` : "";
  const utility = settings.utilityModel;
  const utilityValue = utility ? `${utility.providerId}::${utility.modelId}` : "";
  const modelGroups = providers
    .filter((p) => p.enabled)
    .map((p) => (
      <optgroup key={p.id} label={p.name}>
        {p.models.map((m) => (
          <option key={m.id} value={`${p.id}::${m.id}`}>
            {m.label ?? m.id}
          </option>
        ))}
      </optgroup>
    ));
  const utilityMissing = !!utility && !providers.some((p) => p.enabled && p.id === utility.providerId && p.models.some((m) => m.id === utility.modelId));

  return (
    <div>
      <Section>
        <Row label="Theme" htmlFor="theme">
          <Select id="theme" value={settings.theme} onChange={(e) => void update({ theme: e.target.value as typeof settings.theme })}>
            <option value="system">System</option>
            <option value="light">Light</option>
            <option value="dark">Dark</option>
          </Select>
        </Row>
        <Row label="Default model" hint="Used for new chats." htmlFor="default-model">
          <Select
            id="default-model"
            value={defaultValue}
            onChange={(e) => {
              const [providerId, modelId] = e.target.value.split("::");
              void update({ defaultProviderId: providerId || undefined, defaultModelId: modelId || undefined });
            }}
          >
            <option value="">First available</option>
            {modelGroups}
          </Select>
        </Row>
        <Row
          label="Background tasks model"
          hint={
            utilityMissing
              ? "The chosen model is no longer available; the chat's own model is used."
              : "Writes chat titles and summaries of old messages. A small, fast model keeps your main model free."
          }
          htmlFor="utility-model"
        >
          <Select
            id="utility-model"
            value={utilityValue}
            onChange={(e) => {
              const [providerId, modelId] = e.target.value.split("::");
              void update({ utilityModel: providerId && modelId ? { providerId, modelId } : undefined });
            }}
          >
            <option value="">Same as chat</option>
            {utilityMissing && <option value={utilityValue}>{utility!.modelId} (unavailable)</option>}
            {modelGroups}
          </Select>
        </Row>
        <Row
          label="Preload model when selected"
          hint="Loads a local Ollama model as soon as you pick it, so the first reply doesn't wait for it to load."
          htmlFor="preload-model"
        >
          <Switch
            id="preload-model"
            label="Preload model when selected"
            checked={settings.preloadOnSelect !== false}
            onChange={(v) => void update({ preloadOnSelect: v })}
          />
        </Row>
        <Row label="Send with Enter" hint="Off: Enter inserts a newline and Ctrl+Enter sends." htmlFor="send-enter">
          <Switch id="send-enter" label="Send with Enter" checked={settings.sendWithEnter} onChange={(v) => void update({ sendWithEnter: v })} />
        </Row>
      </Section>

      <AppIconSection />

      <Section title="Custom instructions">
        <label htmlFor="custom-instructions" className="sr-only">
          Custom instructions
        </label>
        <textarea
          id="custom-instructions"
          value={instructions}
          onChange={(e) => setInstructions(e.target.value)}
          onBlur={() => {
            if (instructions !== settings.customInstructions) void update({ customInstructions: instructions });
          }}
          rows={5}
          placeholder="What would you like the model to know about you, and how should it respond? Sent as the system prompt in every chat."
          className="selectable w-full resize-y rounded-lg border border-line-strong bg-main px-3 py-2 text-sm text-primary outline-none focus:ring-2 focus:ring-line-strong placeholder:text-tertiary"
        />
      </Section>

      <Section title="Generation">
        <Row label="Temperature" hint={settings.generation.temperature === undefined ? "Provider default" : settings.generation.temperature.toFixed(1)} htmlFor="temperature">
          <div className="flex items-center gap-2">
            <input
              id="temperature"
              type="range"
              min={0}
              max={2}
              step={0.1}
              value={settings.generation.temperature ?? 1}
              onChange={(e) => void update({ generation: { temperature: Number(e.target.value) } })}
              className="w-40 accent-[#ff1744]"
            />
            <button
              type="button"
              className="text-xs text-secondary underline"
              onClick={() => void update({ generation: { temperature: undefined } })}
              disabled={settings.generation.temperature === undefined}
            >
              reset
            </button>
          </div>
        </Row>
        <Row label="Max output tokens" hint="Leave empty for the provider default." htmlFor="max-tokens">
          <Input
            id="max-tokens"
            type="number"
            min={1}
            className="w-32"
            value={settings.generation.maxTokens ?? ""}
            onChange={(e) => void update({ generation: { maxTokens: e.target.value ? Number(e.target.value) : undefined } })}
          />
        </Row>
        <Row
          label="Default context length"
          hint="Context window requested from Ollama when a model or chat doesn't set one (capped at the model's maximum). Larger windows use more memory."
          htmlFor="default-ctx"
        >
          <Select
            id="default-ctx"
            value={String(settings.generation.defaultNumCtx)}
            onChange={(e) => void update({ generation: { defaultNumCtx: Number(e.target.value) } })}
          >
            {[...new Set([...CONTEXT_CHOICES, settings.generation.defaultNumCtx])]
              .sort((a, b) => a - b)
              .map((n) => (
                <option key={n} value={n}>
                  {n.toLocaleString()} tokens
                </option>
              ))}
          </Select>
        </Row>
        <Row label="When the context is full" hint={`${OVERFLOW_HINT} Chats can override this.`} htmlFor="overflow-policy">
          <Select
            id="overflow-policy"
            value={settings.generation.overflow}
            onChange={(e) => void update({ generation: { overflow: e.target.value as OverflowPolicy } })}
          >
            {OVERFLOW_POLICIES.map((k) => (
              <option key={k} value={k}>
                {OVERFLOW_LABELS[k]}
              </option>
            ))}
          </Select>
        </Row>
        <Row
          label="Apply recommended presets"
          hint="Use the sampler settings from each model family's model card (Qwen3, Gemma, Llama…) wherever you haven't set a value."
          htmlFor="use-presets"
        >
          <Switch
            id="use-presets"
            label="Apply recommended presets"
            checked={settings.generation.usePresets}
            onChange={(v) => void update({ generation: { usePresets: v } })}
          />
        </Row>
        <Row label="Show reasoning" hint="Ask reasoning models to stream their thinking and show it in a collapsible block." htmlFor="stream-reasoning">
          <Switch
            id="stream-reasoning"
            label="Show reasoning"
            checked={settings.generation.streamReasoning}
            onChange={(v) => void update({ generation: { streamReasoning: v } })}
          />
        </Row>
        <Row
          label="Tool-call temperature"
          hint="Advanced. Local models only: the temperature used for the replies that follow a tool result (never higher than the usual one, and not in chats that set their own temperature). Steadier tool calls on small models."
          htmlFor="tool-temp"
        >
          <div className="flex items-center gap-2">
            {settings.generation.toolTemperature !== null && (
              <Input
                id="tool-temp"
                type="number"
                min={0}
                max={2}
                step={0.05}
                className="w-20"
                aria-label="Tool-call temperature value"
                value={settings.generation.toolTemperature ?? DEFAULT_TOOL_TEMPERATURE}
                onChange={(e) => {
                  const v = Number(e.target.value);
                  if (e.target.value !== "" && Number.isFinite(v) && v >= 0) void update({ generation: { toolTemperature: v } });
                }}
              />
            )}
            <Switch
              id={settings.generation.toolTemperature === null ? "tool-temp" : undefined}
              label="Lower temperature for tool rounds"
              checked={settings.generation.toolTemperature !== null}
              onChange={(v) => void update({ generation: { toolTemperature: v ? undefined : null } })}
            />
          </div>
        </Row>
      </Section>
    </div>
  );
}
