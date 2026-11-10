// Composer control for the think level (off / on / effort) of models that can reason. Writes the per-chat
// params, or the new-chat draft before the first message.

import { useMemo, useRef, useState } from "react";
import { AlertTriangle, Brain, Check } from "lucide-react";
import { canThink, resolveParams, thinkLevelsFor } from "../../engine/params";
import type { ThinkSetting } from "../../engine/types";
import { cn } from "../../lib/cn";
import { useChat } from "../../stores/chat";
import { useConversations } from "../../stores/conversations";
import { useProviders } from "../../stores/providers";
import { useSettings } from "../../stores/settings";
import { MenuItem, Popover } from "../common/Popover";
import { useCurrentModel } from "../layout/ModelPicker";
import { thinkLabel } from "../params/ParamsEditor";

export function ThinkPicker() {
  const [open, setOpen] = useState(false);
  const btn = useRef<HTMLButtonElement>(null);
  const current = useCurrentModel();
  const activeId = useChat((s) => s.activeId);
  const draft = useChat((s) => s.draft);
  const conv = useConversations((s) => (activeId ? s.items.find((c) => c.id === activeId) : undefined));
  const provider = useProviders((s) => (current ? s.providers.find((p) => p.id === current.providerId) : undefined));
  const settings = useSettings((s) => s.settings);

  const info = useMemo(() => {
    if (!current || !provider) return undefined;
    const model = current.model;
    if (!canThink(provider.kind, provider.flavor, model, model.id)) return undefined;
    const params = (activeId ? conv?.params : draft.params) ?? {};
    const { think: _own, ...rest } = params;
    // What applies without the chat's own choice (global → model → preset).
    const inherited = resolveParams({ modelId: model.id, model, settings, chat: rest }).think;
    return {
      levels: thinkLevelsFor(provider.kind, provider.flavor, model, model.id),
      value: params.think,
      inherited,
      ignoresOff: model.ignoresThinkOff === true,
    };
  }, [current, provider, activeId, conv, draft, settings]);

  if (!info) return null;

  const choose = (think: ThinkSetting | undefined) => {
    setOpen(false);
    if (activeId) {
      const params = { ...(conv?.params ?? {}), think };
      void useConversations.getState().setParams(activeId, params);
    } else {
      useChat.getState().setDraft({ ...draft, params: { ...(draft.params ?? {}), think } });
    }
  };

  // A level this model doesn't declare (picked for another model) is sent as plain "on": show that.
  const sent = (t: ThinkSetting | undefined) => (typeof t === "string" && !info.levels.includes(t) ? true : t);
  const effective = sent(info.value ?? info.inherited);
  /** Off is chosen but this model was seen thinking anyway. */
  const offIgnored = effective === false && info.ignoresOff;
  const options: Array<{ key: string; label: string; value: ThinkSetting | undefined }> = [
    { key: "default", label: `Default (${thinkLabel(sent(info.inherited))})`, value: undefined },
    { key: "off", label: "Off", value: false },
    { key: "on", label: "On", value: true },
    ...info.levels.map((l) => ({ key: `level:${l}`, label: thinkLabel(l), value: l })),
  ];

  return (
    <>
      <button
        ref={btn}
        type="button"
        aria-label="Thinking"
        aria-haspopup="menu"
        title={offIgnored ? "This model keeps thinking even when thinking is Off" : undefined}
        onClick={() => setOpen(true)}
        className={cn(
          "flex h-9 items-center gap-1.5 rounded-full px-3 text-sm hover:bg-hover",
          effective === false ? "text-secondary" : "text-primary",
        )}
      >
        <Brain className="h-4 w-4" /> {effective === undefined ? "Think" : effective === false ? "Think: Off" : `Think: ${thinkLabel(effective)}`}
        {offIgnored && <AlertTriangle className="h-3.5 w-3.5 text-amber-500" aria-label="Not followed by this model" />}
      </button>
      <Popover open={open} onClose={() => setOpen(false)} anchor={btn.current} side="top" role="menu" ariaLabel="Thinking">
        <div className="px-2.5 pb-1 pt-1 text-xs font-semibold text-tertiary">Thinking</div>
        {options.map((o) => (
          <MenuItem key={o.key} onSelect={() => choose(o.value)} icon={info.value === o.value ? <Check /> : <span />}>
            {o.label}
          </MenuItem>
        ))}
        {info.ignoresOff && (
          <div className="flex max-w-64 gap-1.5 px-2.5 pb-1.5 pt-1 text-xs text-secondary">
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-500" />
            <span>This model kept thinking in an earlier reply with thinking Off: it doesn't follow the setting.</span>
          </div>
        )}
      </Popover>
    </>
  );
}
