// Per-chat settings: system prompt, think level, JSON output and generation overrides
// (Conversation.systemPrompt / Conversation.params). Before the first message they are kept as a
// draft in the chat store and applied when the conversation is created.

import { useEffect, useMemo, useState } from "react";
import { supportsLogprobs } from "../../engine/logprobs";
import { canThink, cleanParams, contextWindowFor, resolveParams, supportedParams, thinkLevelsFor } from "../../engine/params";
import type { ConversationParams, GenParams, OverflowPolicy, ResponseFormat } from "../../engine/types";
import { cn } from "../../lib/cn";
import { useChat } from "../../stores/chat";
import { useConversations } from "../../stores/conversations";
import { useProviders } from "../../stores/providers";
import { useSettings } from "../../stores/settings";
import { useUi } from "../../stores/ui";
import { Button } from "../common/Button";
import { Modal } from "../common/Modal";
import { Switch } from "../common/Switch";
import { useCurrentModel } from "../layout/ModelPicker";
import { ParamRow, ParamsEditor, ResetButton, ThinkSelect } from "../params/ParamsEditor";
import { OVERFLOW_HINT, OVERFLOW_LABELS, OVERFLOW_POLICIES } from "../params/overflow";
import { PresetNote } from "../params/PresetNote";
import { Select, inputClass } from "../settings/Field";

type FormatMode = "text" | "json" | "json_schema";

const SCHEMA_PLACEHOLDER = '{\n  "type": "object",\n  "properties": { "answer": { "type": "string" } },\n  "required": ["answer"]\n}';

/** Parses the schema textarea; returns an error message instead when it is not a JSON object. */
export function parseSchema(text: string): { schema: Record<string, unknown> } | { error: string } {
  if (!text.trim()) return { error: "Enter a JSON schema." };
  try {
    const v = JSON.parse(text) as unknown;
    if (!v || typeof v !== "object" || Array.isArray(v)) return { error: "The schema must be a JSON object." };
    return { schema: v as Record<string, unknown> };
  } catch (e) {
    return { error: `Invalid JSON: ${e instanceof Error ? e.message : String(e)}` };
  }
}

/** True when the chat has anything set (drives the header button's dot). The stored summary is not a setting. */
export const hasChatSettings = (c: { systemPrompt?: string; params?: ConversationParams } | undefined) => {
  if (!c) return false;
  const { contextSummary: _s, ...rest } = c.params ?? {};
  return !!c.systemPrompt?.trim() || !!cleanParams(rest);
};

export function ChatSettingsDialog() {
  const open = useUi((s) => s.chatSettingsOpen);
  const setOpen = useUi((s) => s.setChatSettingsOpen);
  const activeId = useChat((s) => s.activeId);
  const chatDraft = useChat((s) => s.draft);
  const conv = useConversations((s) => (activeId ? s.items.find((c) => c.id === activeId) : undefined));
  const current = useCurrentModel();
  const provider = useProviders((s) => (current ? s.providers.find((p) => p.id === current.providerId) : undefined));
  const settings = useSettings((s) => s.settings);

  const source = conv ?? chatDraft;
  const [systemPrompt, setSystemPrompt] = useState("");
  const [params, setParams] = useState<ConversationParams>({});
  const [mode, setMode] = useState<FormatMode>("text");
  const [schemaText, setSchemaText] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();

  // (Re)load the form whenever the dialog opens.
  useEffect(() => {
    if (!open) return;
    const { responseFormat, ...rest } = source.params ?? {};
    setSystemPrompt(source.systemPrompt ?? "");
    setParams(rest);
    setMode(responseFormat?.type ?? "text");
    setSchemaText(responseFormat?.type === "json_schema" ? JSON.stringify(responseFormat.schema, null, 2) : "");
    setError(undefined);
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps -- only on open, not while editing

  const model = current?.model;
  const inherited = useMemo((): GenParams => {
    if (!model) return {};
    const base = resolveParams({ modelId: model.id, model, settings });
    return { ...base, numCtx: contextWindowFor(base, model, settings) };
  }, [model, settings]);

  const close = () => setOpen(false);
  const schema = mode === "json_schema" ? parseSchema(schemaText) : undefined;
  const schemaError = schema && "error" in schema ? schema.error : undefined;

  const save = async () => {
    let responseFormat: ResponseFormat | undefined;
    if (mode === "json") responseFormat = { type: "json" };
    else if (schema && "schema" in schema) responseFormat = { type: "json_schema", schema: schema.schema };
    // The summary is engine state, not a form field: keep whatever is stored now (it may have changed while open).
    const { contextSummary: _stale, ...edited } = params;
    const storedSummary = conv ? useConversations.getState().find(conv.id)?.params?.contextSummary : undefined;
    const next = cleanParams<ConversationParams>({ ...edited, responseFormat, contextSummary: storedSummary });
    setSaving(true);
    setError(undefined);
    try {
      if (conv) {
        const store = useConversations.getState();
        if ((conv.systemPrompt ?? "") !== systemPrompt.trim()) await store.setSystemPrompt(conv.id, systemPrompt);
        await store.setParams(conv.id, next);
      } else {
        // keep the draft's project (a new chat started from a project page)
        useChat.getState().setDraft({ ...useChat.getState().draft, systemPrompt: systemPrompt.trim() || undefined, params: next });
      }
      close();
    } catch (e) {
      setError(`Couldn't save these settings: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setSaving(false);
    }
  };

  const resetAll = () => {
    setSystemPrompt("");
    setParams({});
    setMode("text");
    setSchemaText("");
  };

  const fields = provider ? supportedParams(provider.kind, provider.flavor) : new Set<never>();
  const thinking = !!provider && !!model && canThink(provider.kind, provider.flavor, model, model.id);
  const levels = provider && model ? thinkLevelsFor(provider.kind, provider.flavor, model, model.id) : [];
  const jsonSupported = fields.has("responseFormat");
  const logprobsSupported = !!provider && supportsLogprobs(provider);

  return (
    <Modal open={open} onClose={close} title={conv ? "Chat settings" : "Settings for the new chat"} className="max-w-xl">
      <div className="flex flex-col gap-4 px-5 py-4">
        <div className="flex flex-col gap-1.5">
          <label htmlFor="cs-system" className="text-sm font-medium text-primary">
            System prompt
          </label>
          <textarea
            id="cs-system"
            rows={4}
            value={systemPrompt}
            onChange={(e) => setSystemPrompt(e.target.value)}
            placeholder="Instructions for this chat only. Sent after your custom instructions."
            className={cn(inputClass, "h-auto w-full resize-y py-2")}
          />
        </div>

        {model && provider ? (
          <>
            <PresetNote modelId={model.id} enabled={settings.generation.usePresets} />
            <div className="flex flex-col">
              {thinking && (
                <ParamRow
                  label="Thinking"
                  hint="Overrides the model setting for this chat."
                  htmlFor="cs-think"
                  reset={params.think !== undefined ? <ResetButton label="Reset Thinking" onClick={() => setParams(({ think: _t, ...rest }) => rest)} /> : null}
                >
                  <ThinkSelect id="cs-think" value={params.think} inherited={inherited.think} levels={levels} onChange={(think) => setParams((p) => ({ ...p, think }))} />
                </ParamRow>
              )}
              <ParamRow
                label="When the context is full"
                hint={OVERFLOW_HINT}
                htmlFor="cs-overflow"
                reset={params.overflow !== undefined ? <ResetButton label="Reset overflow policy" onClick={() => setParams(({ overflow: _o, ...rest }) => rest)} /> : null}
              >
                <Select
                  id="cs-overflow"
                  value={params.overflow ?? ""}
                  onChange={(e) => {
                    const v = e.target.value as OverflowPolicy | "";
                    setParams(({ overflow: _o, ...rest }) => (v ? { ...rest, overflow: v } : rest));
                  }}
                >
                  <option value="">Default ({OVERFLOW_LABELS[settings.generation.overflow]})</option>
                  {OVERFLOW_POLICIES.map((k) => (
                    <option key={k} value={k}>
                      {OVERFLOW_LABELS[k]}
                    </option>
                  ))}
                </Select>
              </ParamRow>
              {logprobsSupported && (
                <ParamRow label="Show token confidence" hint="Record how sure the model was of each word (Token confidence on replies)." htmlFor="cs-logprobs">
                  <Switch
                    id="cs-logprobs"
                    label="Show token confidence"
                    checked={!!params.logprobs}
                    onChange={(on) => setParams(({ logprobs: _l, ...rest }) => (on ? { ...rest, logprobs: true } : rest))}
                  />
                </ParamRow>
              )}
              {jsonSupported && (
                <ParamRow label="Response format" hint="Constrain replies to JSON (structured output)." htmlFor="cs-format">
                  <Select id="cs-format" value={mode} onChange={(e) => setMode(e.target.value as FormatMode)}>
                    <option value="text">Text</option>
                    <option value="json">JSON</option>
                    <option value="json_schema">JSON schema</option>
                  </Select>
                </ParamRow>
              )}
              {jsonSupported && mode === "json_schema" && (
                <div className="flex flex-col gap-1 pb-2">
                  <textarea
                    aria-label="JSON schema"
                    rows={6}
                    spellCheck={false}
                    value={schemaText}
                    onChange={(e) => setSchemaText(e.target.value)}
                    placeholder={SCHEMA_PLACEHOLDER}
                    className={cn(inputClass, "h-auto w-full resize-y py-2 font-mono text-xs")}
                  />
                  {schemaError && <p className="text-xs text-danger">{schemaError}</p>}
                </div>
              )}
            </div>
            <details className="rounded-lg border border-line px-3 py-2">
              <summary className="cursor-pointer text-sm text-secondary">Generation overrides for this chat</summary>
              <div className="pt-2">
                <ParamsEditor value={params} inherited={inherited} onChange={setParams} fields={fields} idPrefix="cs" maxContext={model.contextLength} />
              </div>
            </details>
          </>
        ) : (
          <p className="text-xs text-tertiary">Add a provider to change generation settings.</p>
        )}
      </div>
      {error && (
        <p role="alert" className="px-5 pb-2 text-xs text-danger">
          {error}
        </p>
      )}
      <div className="flex items-center justify-between gap-2 border-t border-line px-5 py-3">
        <Button variant="ghost" size="sm" onClick={resetAll}>
          Reset all
        </Button>
        <div className="flex gap-2">
          <Button variant="secondary" onClick={close}>
            Cancel
          </Button>
          <Button variant="primary" disabled={saving || !!schemaError} onClick={() => void save()}>
            Save
          </Button>
        </div>
      </div>
    </Modal>
  );
}
