// Compare mode: the extra models (1–2) that also answer every message of this chat (or the new-chat
// draft). Stored in the chat's params (`compare`), so the choice sticks with the chat.

import { useMemo, useRef, useState } from "react";
import { Check, Columns2, X } from "lucide-react";
import { MAX_COMPARE_MODELS, type ModelRef } from "../../engine/compare";
import { cleanParams } from "../../engine/params";
import type { ConversationParams } from "../../engine/types";
import { cn } from "../../lib/cn";
import { useChat } from "../../stores/chat";
import { useConversations } from "../../stores/conversations";
import { useProviders } from "../../stores/providers";
import { Popover } from "../common/Popover";
import { Tooltip } from "../common/Tooltip";
import { ModelOptionContent, useCurrentModel, useModelGroups } from "../layout/ModelPicker";

/** The chat's (or draft's) compared models, minus the chat's own, and a setter. */
function useCompare() {
  const activeId = useChat((s) => s.activeId);
  const draft = useChat((s) => s.draft);
  const conv = useConversations((s) => (activeId ? s.items.find((c) => c.id === activeId) : undefined));
  const current = useCurrentModel();
  const stored = (activeId ? conv?.params?.compare : draft.params?.compare) ?? [];
  const selected = stored.filter((r) => !(current && r.providerId === current.providerId && r.modelId === current.model.id));
  const setSelected = (next: ModelRef[]) => {
    const compare = next.length ? next : undefined;
    if (activeId && conv) {
      void useConversations.getState().setParams(conv.id, { ...conv.params, compare });
    } else if (!activeId) {
      useChat.getState().setDraft({ ...draft, params: cleanParams<ConversationParams>({ ...draft.params, compare }) });
    }
  };
  return { selected, setSelected, current };
}

const same = (a: ModelRef, b: ModelRef) => a.providerId === b.providerId && a.modelId === b.modelId;

/** "Compare" button: a model multi-select (up to MAX_COMPARE_MODELS besides the chat's own model). */
export function CompareButton() {
  const [open, setOpen] = useState(false);
  const btn = useRef<HTMLButtonElement>(null);
  const groups = useModelGroups();
  const streaming = useChat((s) => s.streaming);
  const { selected, setSelected, current } = useCompare();
  const full = selected.length >= MAX_COMPARE_MODELS;

  const toggle = (ref: ModelRef) => {
    if (selected.some((r) => same(r, ref))) setSelected(selected.filter((r) => !same(r, ref)));
    else if (!full) setSelected([...selected, ref]);
  };

  return (
    <>
      <Tooltip label="Compare: other models answer too, side by side">
        <button
          ref={btn}
          type="button"
          aria-label="Compare models"
          aria-haspopup="listbox"
          aria-expanded={open}
          disabled={streaming}
          onClick={() => setOpen((o) => !o)}
          className={cn(
            "flex h-9 items-center gap-1.5 rounded-full px-3 text-sm text-primary hover:bg-hover disabled:opacity-60",
            selected.length > 0 && "bg-hover",
          )}
        >
          <Columns2 className="h-4 w-4" /> Compare{selected.length > 0 ? ` · ${selected.length + 1}` : ""}
        </button>
      </Tooltip>
      <Popover
        open={open}
        onClose={() => setOpen(false)}
        anchor={btn.current}
        side="top"
        role="listbox"
        ariaLabel="Models to compare"
        className="w-[340px]"
      >
        <p className="px-2.5 pb-1 pt-1.5 text-xs text-secondary">
          Pick up to {MAX_COMPARE_MODELS} more models. Each message is answered by {current ? current.model.label ?? current.model.id : "the chat's model"}{" "}
          and these, side by side.
        </p>
        {groups.map((g) => {
          const models = g.models.filter((m) => !(current && current.providerId === g.provider.id && current.model.id === m.id));
          if (!models.length) return null;
          return (
            <div key={g.provider.id} className="py-1">
              <div className="px-2.5 pb-1 pt-1.5 text-xs font-semibold text-tertiary">{g.provider.name}</div>
              {models.map((m) => {
                const ref = { providerId: g.provider.id, modelId: m.id };
                const on = selected.some((r) => same(r, ref));
                return (
                  <button
                    key={m.id}
                    type="button"
                    role="option"
                    aria-selected={on}
                    disabled={!on && full}
                    onClick={() => toggle(ref)}
                    className={cn("flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left hover:bg-hover disabled:opacity-40", on && "bg-active")}
                  >
                    <ModelOptionContent model={m} />
                    <Check className={cn("h-4 w-4 shrink-0 text-primary", !on && "invisible")} />
                  </button>
                );
              })}
            </div>
          );
        })}
        {selected.length > 0 && (
          <div className="mt-1 border-t border-line pt-1">
            <button
              type="button"
              onClick={() => {
                setSelected([]);
                setOpen(false);
              }}
              className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-sm text-secondary hover:bg-hover"
            >
              <X className="h-4 w-4" /> Stop comparing
            </button>
          </div>
        )}
      </Popover>
    </>
  );
}

/** Chips for the compared models (above the message box), each removable. */
export function CompareChips() {
  const { selected, setSelected, current } = useCompare();
  const providers = useProviders((s) => s.providers);
  const streaming = useChat((s) => s.streaming);
  const chips = useMemo(
    () =>
      selected.map((r) => {
        const p = providers.find((x) => x.id === r.providerId);
        const m = p?.models.find((x) => x.id === r.modelId);
        return { ref: r, label: m?.label ?? r.modelId, provider: p?.name, missing: !p?.enabled || !m };
      }),
    [selected, providers],
  );
  if (!chips.length) return null;
  return (
    <div className="flex flex-wrap items-center gap-1.5 px-4 pt-3 text-xs" aria-label="Compared models">
      <span className="text-tertiary">Comparing {current ? current.model.label ?? current.model.id : ""} with</span>
      {chips.map((c) => (
        <span
          key={`${c.ref.providerId}::${c.ref.modelId}`}
          title={c.missing ? "This model is not available any more" : c.provider}
          className={cn("flex items-center gap-1 rounded-full border border-line py-0.5 pl-2.5 pr-1 text-secondary", c.missing && "line-through opacity-60")}
        >
          <Columns2 className="h-3 w-3 text-tertiary" />
          <span className="max-w-[180px] truncate">{c.label}</span>
          <button
            type="button"
            aria-label={`Stop comparing with ${c.label}`}
            disabled={streaming}
            onClick={() => setSelected(selected.filter((r) => !same(r, c.ref)))}
            className="flex h-4 w-4 items-center justify-center rounded-full text-tertiary hover:bg-hover hover:text-primary"
          >
            <X className="h-3 w-3" />
          </button>
        </span>
      ))}
    </div>
  );
}
