import { AudioLines, BookOpen, Boxes, Database, Info, Plug, Settings as SettingsIcon, Server, Wrench, X } from "lucide-react";
import { useSettings } from "../../stores/settings";
import { useUi, type SettingsTab } from "../../stores/ui";
import { cn } from "../../lib/cn";
import { BrandMark } from "../common/Brand";
import { Button } from "../common/Button";
import { Modal } from "../common/Modal";
import { AboutTab } from "./AboutTab";
import { DataTab } from "./DataTab";
import { GeneralTab } from "./GeneralTab";
import { KnowledgeTab } from "./KnowledgeTab";
import { McpTab } from "./McpTab";
import { ModelsTab } from "./ModelsTab";
import { ProvidersTab } from "./ProvidersTab";
import { ToolsTab } from "./ToolsTab";
import { VoiceTab } from "./VoiceTab";

const TABS: Array<{ id: SettingsTab; label: string; icon: React.ReactNode }> = [
  { id: "general", label: "General", icon: <SettingsIcon /> },
  { id: "providers", label: "Providers", icon: <Server /> },
  { id: "models", label: "Models", icon: <Boxes /> },
  { id: "tools", label: "Tools", icon: <Wrench /> },
  { id: "mcp", label: "MCP servers", icon: <Plug /> },
  { id: "knowledge", label: "Knowledge", icon: <BookOpen /> },
  { id: "voice", label: "Voice", icon: <AudioLines /> },
  { id: "data", label: "Data", icon: <Database /> },
  { id: "about", label: "About", icon: <Info /> },
];

export function SettingsModal() {
  const open = useUi((s) => s.settingsOpen);
  const tab = useUi((s) => s.settingsTab);
  const close = useUi((s) => s.closeSettings);
  const openSettings = useUi((s) => s.openSettings);
  const error = useSettings((s) => s.error);
  const clearError = useSettings((s) => s.clearError);

  return (
    <Modal open={open} onClose={close} bare className="h-[600px] max-w-[760px]">
      <div className="flex h-full">
        <nav className="flex w-[180px] shrink-0 flex-col gap-0.5 border-r border-line bg-sidebar p-2 pt-4" aria-label="Settings sections">
          <div className="mb-3 flex items-center gap-2 px-2.5">
            <BrandMark size={20} />
            <h2 className="text-lg font-semibold">Settings</h2>
          </div>
          {TABS.map((t) => (
            <button
              key={t.id}
              type="button"
              aria-current={tab === t.id ? "page" : undefined}
              onClick={() => openSettings(t.id)}
              className={cn(
                "flex items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-sm text-primary [&>svg]:h-4 [&>svg]:w-4",
                tab === t.id ? "bg-active" : "hover:bg-hover",
              )}
            >
              {t.icon}
              {t.label}
            </button>
          ))}
        </nav>
        <div className="flex min-w-0 flex-1 flex-col">
          <div className="flex h-11 shrink-0 items-center justify-end px-3 pt-2">
            <Button variant="icon" size="sm" aria-label="Close settings" onClick={close}>
              <X className="h-4 w-4" />
            </Button>
          </div>
          <div className="min-h-0 flex-1 overflow-auto px-6 pb-5 pt-1">
          {error && (
            <div role="alert" className="mb-3 flex items-start justify-between gap-2 rounded-lg border border-red-400/40 bg-red-500/10 px-3 py-2 text-xs text-danger">
              <span className="selectable min-w-0 break-words">{error}</span>
              <button type="button" className="shrink-0 underline" onClick={clearError}>
                dismiss
              </button>
            </div>
          )}
          {tab === "general" && <GeneralTab />}
          {tab === "providers" && <ProvidersTab />}
          {tab === "models" && <ModelsTab />}
          {tab === "tools" && <ToolsTab />}
          {tab === "mcp" && <McpTab />}
          {tab === "knowledge" && <KnowledgeTab />}
          {tab === "voice" && <VoiceTab />}
          {tab === "data" && <DataTab />}
          {tab === "about" && <AboutTab />}
          </div>
        </div>
      </div>
    </Modal>
  );
}
