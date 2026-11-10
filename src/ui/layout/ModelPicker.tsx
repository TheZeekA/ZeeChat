import { useMemo, useRef, useState } from "react";
import { Check, ChevronDown, Eye, Wrench, Plus, SlidersHorizontal } from "lucide-react";
import { useChat } from "../../stores/chat";
import { useConversations } from "../../stores/conversations";
import { useProviders, type ModelOption } from "../../stores/providers";
import type { ModelInfo } from "../../engine/types";
import { useSettings } from "../../stores/settings";
import { useUi } from "../../stores/ui";
import { Popover } from "../common/Popover";
import { shouldPreload, warmUp } from "../../engine/models/warmup";
import { apiKeyFor } from "../models/hooks";
import { cn } from "../../lib/cn";

/** Opening the picker re-lists local providers listed longer ago than this. */
const PICKER_REFRESH_MS = 30_000;

/** The provider/model the next message will go to (active conversation, else default, else first). */
export function useCurrentModel(): ModelOption | undefined {
  const activeId = useChat((s) => s.activeId);
  const conv = useConversations((s) => (activeId ? s.items.find((c) => c.id === activeId) : undefined));
  const providers = useProviders((s) => s.providers);
  const settings = useSettings((s) => s.settings);
  return useMemo(() => {
    const options = providers.filter((p) => p.enabled).flatMap((p) => p.models.map((model) => ({ providerId: p.id, providerName: p.name, kind: p.kind, model })));
    const match = (pid?: string, mid?: string) => options.find((o) => o.providerId === pid && o.model.id === mid);
    return (
      (conv && match(conv.providerId, conv.modelId)) ||
      (conv && options.find((o) => o.providerId === conv.providerId)) ||
      match(settings.defaultProviderId, settings.defaultModelId) ||
      options[0]
    );
  }, [conv, providers, settings.defaultProviderId, settings.defaultModelId]);
}

/** Fire-and-forget Ollama warm-up with the chat's context window (Settings → General → Preload). */
function preload(providerId: string, modelId: string, conversationId: string | null | undefined) {
  const cfg = useProviders.getState().find(providerId);
  const settings = useSettings.getState().settings;
  if (!cfg || !shouldPreload(cfg, settings)) return;
  const conv = conversationId ? useConversations.getState().items.find((c) => c.id === conversationId) : undefined;
  void apiKeyFor(cfg).then((key) => warmUp(cfg, modelId, settings, key, conv));
}

/** Enabled providers that list models, grouped for a model menu (the picker, the Compare menu). */
export function useModelGroups() {
  const providers = useProviders((s) => s.providers);
  return useMemo(() => providers.filter((p) => p.enabled && p.models.length).map((p) => ({ provider: p, models: p.models })), [providers]);
}

/** A model menu row's content: label (and id), then its vision/tools badges. */
export function ModelOptionContent({ model }: { model: ModelInfo }) {
  return (
    <>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-sm text-primary">{model.label ?? model.id}</span>
        {model.label && <span className="block truncate text-xs text-tertiary">{model.id}</span>}
      </span>
      <span className="flex items-center gap-1 text-tertiary">
        {model.vision && (
          <span className="flex items-center gap-0.5 rounded-md border border-line px-1 py-0.5 text-[10px] uppercase tracking-wide" title="Accepts images">
            <Eye className="h-3 w-3" /> vision
          </span>
        )}
        {model.tools && (
          <span className="flex items-center gap-0.5 rounded-md border border-line px-1 py-0.5 text-[10px] uppercase tracking-wide" title="Supports tool calling">
            <Wrench className="h-3 w-3" /> tools
          </span>
        )}
      </span>
    </>
  );
}

export function ModelPicker() {
  const [open, setOpen] = useState(false);
  const btn = useRef<HTMLButtonElement>(null);
  const current = useCurrentModel();
  const activeId = useChat((s) => s.activeId);
  const streaming = useChat((s) => s.streaming);
  const groups = useModelGroups();

  const choose = async (providerId: string, modelId: string) => {
    setOpen(false);
    const changed = current?.providerId !== providerId || current?.model.id !== modelId;
    try {
      if (activeId) await useConversations.getState().setModel(activeId, providerId, modelId);
      else await useSettings.getState().update({ defaultProviderId: providerId, defaultModelId: modelId });
    } catch (e) {
      useUi.getState().setNotice(`Couldn't switch models: ${e instanceof Error ? e.message : String(e)}`);
      return;
    }
    if (changed) preload(providerId, modelId, activeId);
  };

  if (!current) {
    return (
      <button
        type="button"
        onClick={() => useUi.getState().openSettings("providers")}
        className="flex items-center gap-2 rounded-lg px-3 py-1.5 text-sm font-medium text-primary hover:bg-hover"
      >
        <Plus className="h-4 w-4" /> Add a provider
      </button>
    );
  }

  const label = current.model.label ?? current.model.id;

  return (
    <>
      <button
        ref={btn}
        type="button"
        aria-haspopup="listbox"
        aria-expanded={open}
        disabled={streaming}
        onClick={() => {
          // Local servers may have changed (llama-swap restarted with renamed models): list them again.
          if (!open) useProviders.getState().refreshLocal(PICKER_REFRESH_MS);
          setOpen(!open);
        }}
        className="flex max-w-[360px] items-center gap-1.5 rounded-lg px-3 py-1.5 text-base font-medium text-primary hover:bg-hover disabled:opacity-60"
        title={`${current.providerName} · ${current.model.id}`}
      >
        <span className="truncate">{label}</span>
        <ChevronDown className="h-4 w-4 shrink-0 text-secondary" />
      </button>
      <Popover open={open} onClose={() => setOpen(false)} anchor={btn.current} role="listbox" ariaLabel="Choose a model" className="w-[340px]">
        {groups.map((g) => (
          <div key={g.provider.id} className="py-1">
            <div className="px-2.5 pb-1 pt-1.5 text-xs font-semibold text-tertiary">{g.provider.name}</div>
            {g.models.map((m) => {
              const selected = current.providerId === g.provider.id && current.model.id === m.id;
              return (
                <button
                  key={m.id}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  onClick={() => void choose(g.provider.id, m.id)}
                  className={cn("flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left hover:bg-hover", selected && "bg-active")}
                >
                  <ModelOptionContent model={m} />
                  {selected && <Check className="h-4 w-4 shrink-0 text-primary" />}
                </button>
              );
            })}
          </div>
        ))}
        <div className="mt-1 border-t border-line pt-1">
          <button
            type="button"
            onClick={() => {
              setOpen(false);
              useUi.getState().openModelSettings(current.providerId, current.model.id);
            }}
            className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-sm text-secondary hover:bg-hover"
          >
            <SlidersHorizontal className="h-4 w-4" /> <span className="min-w-0 truncate">Settings for {label}…</span>
          </button>
          <button
            type="button"
            onClick={() => {
              setOpen(false);
              useUi.getState().openSettings("providers");
            }}
            className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-sm text-secondary hover:bg-hover"
          >
            <Plus className="h-4 w-4" /> Manage providers…
          </button>
        </div>
      </Popover>
    </>
  );
}
