import { Calculator, Clock, FolderOpen, Globe, Plug, Search, Settings2 } from "lucide-react";
import { cleanParams } from "../../engine/params";
import { isLocalProvider } from "../../engine/providers";
import { enabledTools, isToolOn, type BuiltinToolKey } from "../../engine/tools/registry";
import type { ConversationParams, ToolSelection } from "../../engine/types";
import { useChat } from "../../stores/chat";
import { useConversations } from "../../stores/conversations";
import { useMcp } from "../../stores/mcp";
import { useProviders } from "../../stores/providers";
import { useSettings } from "../../stores/settings";
import { useUi } from "../../stores/ui";
import { useState } from "react";
import { McpToolList, ToolCountToggle, toolCountLabel } from "../common/McpToolList";
import { Popover } from "../common/Popover";
import { Switch } from "../common/Switch";
import { useCurrentModel } from "../layout/ModelPicker";

export interface ToolsPopoverProps {
  open: boolean;
  onClose(): void;
  anchor: HTMLElement | null;
}

const ENGINE_LABEL: Record<string, string> = { ddg: "DuckDuckGo", brave: "Brave", tavily: "Tavily", searxng: "SearXNG" };

/** Above this many tools, small local models start picking the wrong one (or none). */
export const LOCAL_TOOL_BUDGET = 12;

/** Drops overrides equal to the default and empty maps; undefined when nothing is overridden. */
function normalizeSelection(sel: ToolSelection): ToolSelection | undefined {
  const out: ToolSelection = { ...sel };
  if (out.mcp && !Object.keys(out.mcp).length) delete out.mcp;
  return Object.keys(out).length ? out : undefined;
}

/**
 * Tool switches for the current chat (or the new-chat draft). They override the global defaults
 * (Settings → Tools) for this chat only; "Save as default" makes them the defaults for new chats.
 */
export function ToolsPopover({ open, onClose, anchor }: ToolsPopoverProps) {
  const settings = useSettings((s) => s.settings);
  const update = useSettings((s) => s.update);
  const activeId = useChat((s) => s.activeId);
  const draft = useChat((s) => s.draft);
  const conv = useConversations((s) => (activeId ? s.items.find((c) => c.id === activeId) : undefined));
  const mcpStatus = useMcp((s) => s.status);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const current = useCurrentModel();
  const provider = useProviders((s) => (current ? s.providers.find((p) => p.id === current.providerId) : undefined));
  const unsupported = current?.model.tools === false;
  const tools = settings.tools;

  const selection = conv ? conv.params?.tools : draft.params?.tools;
  const overridden = !!selection && Object.keys(normalizeSelection(selection) ?? {}).length > 0;

  const setSelection = (next: ToolSelection | undefined) => {
    const tools = next && normalizeSelection(next);
    if (conv) {
      const params: ConversationParams = { ...conv.params, tools };
      void useConversations.getState().setParams(conv.id, params);
    } else {
      useChat.getState().setDraft({ ...draft, params: cleanParams<ConversationParams>({ ...draft.params, tools }) });
    }
  };

  const setBuiltin = (key: BuiltinToolKey, on: boolean) => {
    const next: ToolSelection = { ...selection };
    if (on === isToolOn(settings, undefined, key)) delete next[key];
    else next[key] = on;
    setSelection(next);
  };

  const setServer = (id: string, on: boolean) => {
    const mcp = { ...selection?.mcp };
    if (on === isToolOn(settings, undefined, { mcp: id })) delete mcp[id];
    else mcp[id] = on;
    setSelection({ ...selection, mcp });
  };

  const servers = (settings.mcpServers ?? []).filter((s) => s.enabled || mcpStatus[s.id]?.state === "running");

  const saveAsDefault = () => {
    const mcp: Record<string, boolean> = { ...tools.mcp };
    for (const s of servers) mcp[s.id] = isToolOn(settings, selection, { mcp: s.id });
    void update({
      tools: {
        webSearch: { enabled: isToolOn(settings, selection, "webSearch") },
        fetchUrl: { enabled: isToolOn(settings, selection, "fetchUrl") },
        datetime: { enabled: isToolOn(settings, selection, "datetime") },
        calculator: { enabled: isToolOn(settings, selection, "calculator") },
        workspace: { enabled: isToolOn(settings, selection, "workspace") },
        mcp,
      },
    });
    setSelection(undefined);
  };

  const count = enabledTools(settings, selection).length;
  const tooMany = !unsupported && !!provider && isLocalProvider(provider) && count > LOCAL_TOOL_BUDGET;

  const rows: Array<{ key: BuiltinToolKey; label: string; hint?: string; icon: React.ReactNode }> = [
    { key: "webSearch", label: "Web search", hint: ENGINE_LABEL[tools.webSearch.engine], icon: <Search /> },
    { key: "fetchUrl", label: "Read web pages", icon: <Globe /> },
    { key: "datetime", label: "Date & time", icon: <Clock /> },
    { key: "calculator", label: "Calculator", icon: <Calculator /> },
    { key: "workspace", label: "Workspace files", hint: "Create and edit files", icon: <FolderOpen /> },
  ];

  const row = (key: string, label: string, hint: React.ReactNode | undefined, icon: React.ReactNode, checked: boolean, onChange: (v: boolean) => void) => (
    <div key={key} className="flex items-center gap-3 rounded-lg px-2 py-2 hover:bg-hover">
      <span className="flex h-4 w-4 items-center justify-center text-secondary [&>svg]:h-4 [&>svg]:w-4">{icon}</span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-sm text-primary">{label}</span>
        {hint && <span className="block text-xs text-tertiary">{hint}</span>}
      </span>
      <Switch label={label} checked={checked} onChange={onChange} />
    </div>
  );

  return (
    <Popover open={open} onClose={onClose} anchor={anchor} side="top" ariaLabel="Tools" className="w-[300px] p-2">
      <div className="flex items-baseline justify-between gap-2 px-2 pb-1.5 pt-1">
        <span className="text-xs font-semibold text-tertiary">Tools for this chat</span>
        {overridden && <span className="text-[11px] text-tertiary">Custom</span>}
      </div>
      {unsupported && (
        <p className="mx-2 mb-2 rounded-lg bg-hover px-2.5 py-2 text-xs text-secondary">
          Tool calling is not supported by this model. Tools will be skipped.
        </p>
      )}
      {tooMany && (
        <p role="note" className="mx-2 mb-2 rounded-lg bg-hover px-2.5 py-2 text-xs text-secondary">
          {count} tools are on. Small local models pick tools more reliably with fewer of them; consider switching off the ones this
          chat doesn't need.
        </p>
      )}
      {rows.map((r) => row(r.key, r.label, r.hint, r.icon, isToolOn(settings, selection, r.key), (v) => setBuiltin(r.key, v)))}
      {conv?.params?.fileAccess === "allow" && (
        <div className="mx-2 mb-1 flex items-center justify-between gap-2 text-xs text-tertiary">
          <span>Files: allowed for this chat</span>
          <button
            type="button"
            onClick={() => void useConversations.getState().setParams(conv.id, { ...conv.params, fileAccess: undefined })}
            className="rounded px-1.5 py-0.5 text-secondary hover:bg-hover hover:text-primary"
          >
            Reset
          </button>
        </div>
      )}
      {servers.length > 0 && <div className="px-2 pb-1 pt-2 text-xs font-semibold text-tertiary">MCP servers</div>}
      {servers.map((s) => {
        const st = mcpStatus[s.id];
        if (st?.state !== "running") {
          const hint = st?.state === "error" ? "Not running" : "Starting…";
          return row(`mcp:${s.id}`, s.name, hint, <Plug />, isToolOn(settings, selection, { mcp: s.id }), (v) => setServer(s.id, v));
        }
        const listId = `tools-popover-mcp-${s.id}`;
        const open = !!expanded[s.id];
        const hint = (
          <ToolCountToggle
            label={toolCountLabel(st.tools.length)}
            open={open}
            controls={listId}
            onToggle={() => setExpanded((e) => ({ ...e, [s.id]: !e[s.id] }))}
          />
        );
        return (
          <div key={`mcp:${s.id}`}>
            {row(`mcp-row:${s.id}`, s.name, hint, <Plug />, isToolOn(settings, selection, { mcp: s.id }), (v) => setServer(s.id, v))}
            {open && <McpToolList id={listId} tools={st.tools} className="mb-1 ml-9 mr-2 max-h-48" />}
          </div>
        );
      })}
      {overridden && (
        <div className="mt-1 flex gap-1 border-t border-line px-1 pt-1.5">
          <button type="button" onClick={() => setSelection(undefined)} className="flex-1 rounded-lg px-2 py-1.5 text-xs text-secondary hover:bg-hover">
            Reset to defaults
          </button>
          <button type="button" onClick={saveAsDefault} className="flex-1 rounded-lg px-2 py-1.5 text-xs text-secondary hover:bg-hover">
            Save as default
          </button>
        </div>
      )}
      <div className="mt-1 border-t border-line pt-1">
        <button
          type="button"
          onClick={() => {
            onClose();
            useUi.getState().openSettings("tools");
          }}
          className="flex w-full items-center gap-2 rounded-lg px-2 py-2 text-left text-sm text-secondary hover:bg-hover"
        >
          <Settings2 className="h-4 w-4" /> Configure tools…
        </button>
      </div>
    </Popover>
  );
}
