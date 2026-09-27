import { Calculator, Clock, Globe, Search, Settings2 } from "lucide-react";
import { useSettings } from "../../stores/settings";
import { useUi } from "../../stores/ui";
import { Popover } from "../common/Popover";
import { Switch } from "../common/Switch";
import { useCurrentModel } from "../layout/ModelPicker";

export interface ToolsPopoverProps {
  open: boolean;
  onClose(): void;
  anchor: HTMLElement | null;
}

const ENGINE_LABEL: Record<string, string> = { ddg: "DuckDuckGo", brave: "Brave", tavily: "Tavily", searxng: "SearXNG" };

export function ToolsPopover({ open, onClose, anchor }: ToolsPopoverProps) {
  const tools = useSettings((s) => s.settings.tools);
  const update = useSettings((s) => s.update);
  const current = useCurrentModel();
  const unsupported = current?.model.tools === false;

  const rows: Array<{ key: keyof typeof tools; label: string; hint?: string; icon: React.ReactNode }> = [
    { key: "webSearch", label: "Web search", hint: ENGINE_LABEL[tools.webSearch.engine], icon: <Search /> },
    { key: "fetchUrl", label: "Read web pages", icon: <Globe /> },
    { key: "datetime", label: "Date & time", icon: <Clock /> },
    { key: "calculator", label: "Calculator", icon: <Calculator /> },
  ];

  return (
    <Popover open={open} onClose={onClose} anchor={anchor} side="top" ariaLabel="Tools" className="w-[280px] p-2">
      <div className="px-2 pb-1.5 pt-1 text-xs font-semibold text-tertiary">Tools</div>
      {unsupported && (
        <p className="mx-2 mb-2 rounded-lg bg-hover px-2.5 py-2 text-xs text-secondary">
          Tool calling is not supported by this model. Tools will be skipped.
        </p>
      )}
      {rows.map((r) => (
        <div key={r.key} className="flex items-center gap-3 rounded-lg px-2 py-2 hover:bg-hover">
          <span className="flex h-4 w-4 items-center justify-center text-secondary [&>svg]:h-4 [&>svg]:w-4">{r.icon}</span>
          <span className="min-w-0 flex-1">
            <span className="block text-sm text-primary">{r.label}</span>
            {r.hint && <span className="block text-xs text-tertiary">{r.hint}</span>}
          </span>
          <Switch
            label={r.label}
            checked={tools[r.key].enabled}
            onChange={(v) => void update({ tools: { [r.key]: { enabled: v } } })}
          />
        </div>
      ))}
      <div className="mt-1 border-t border-line pt-1">
        <button
          type="button"
          onClick={() => {
            onClose();
            useUi.getState().openSettings("tools");
          }}
          className="flex w-full items-center gap-2 rounded-lg px-2 py-2 text-left text-sm text-secondary hover:bg-hover"
        >
          <Settings2 className="h-4 w-4" /> Configure search engine…
        </button>
      </div>
    </Popover>
  );
}
