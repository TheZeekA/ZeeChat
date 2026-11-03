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
import { NotebookView } from "./ui/notebook/NotebookView";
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
      {view === "notebook" ? (
        <NotebookView />
      ) : (
        <ChatView composer={composer} onSuggestion={(text) => setPrefill({ text, nonce: Date.now() })} />
      )}
      <SettingsModal />
      <ModelSettingsHost />
      <ChatSettingsDialog />
      <SearchPalette />
    </AppShell>
  );
}
