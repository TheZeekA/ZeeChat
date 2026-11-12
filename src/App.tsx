import { useState } from "react";
import { exportConversation } from "./engine/export";
import type { Conversation } from "./engine/types";
import { ChatSettingsDialog } from "./ui/chat/ChatSettingsDialog";
import { ChatView } from "./ui/chat/ChatView";
import { ModelSettingsHost } from "./ui/params/ModelSettingsDialog";
import { Composer } from "./ui/composer/Composer";
import { AppShell } from "./ui/layout/AppShell";
import { SearchPalette } from "./ui/search/SearchPalette";
import { SettingsModal } from "./ui/settings/SettingsModal";
import { useShortcuts } from "./ui/useShortcuts";
import { WorkspaceView } from "./ui/workspace/WorkspaceView";
import { ProjectView } from "./ui/projects/ProjectView";
import { useUi } from "./stores/ui";

export default function App() {
  useShortcuts();
  const view = useUi((s) => s.view);
  const [prefill, setPrefill] = useState<{ text: string; nonce: number }>();
  const composer = <Composer prefill={prefill} />;
  const onExport = (conv: Conversation, format: "md" | "json") => {
    void exportConversation(conv, format).catch((e) => {
      console.error("export failed", e);
      useUi.getState().setNotice(`Export failed: ${e instanceof Error ? e.message : String(e)}`);
    });
  };
  return (
    <AppShell onExport={onExport}>
      {/* Kept mounted (hidden) so the composer draft and scroll position survive a visit to the Workspace or a project. */}
      <div className={view === "chat" ? "h-full" : "hidden"}>
        <ChatView composer={composer} onSuggestion={(text) => setPrefill({ text, nonce: Date.now() })} />
      </div>
      {view === "workspace" && <WorkspaceView />}
      {view === "project" && <ProjectView onExport={onExport} />}
      <SettingsModal />
      <ModelSettingsHost />
      <ChatSettingsDialog />
      <SearchPalette />
    </AppShell>
  );
}
