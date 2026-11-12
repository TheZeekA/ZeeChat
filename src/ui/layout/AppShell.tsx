import { useEffect, type ReactNode } from "react";
import { useConversations } from "../../stores/conversations";
import { useProjects } from "../../stores/projects";
import { useProviders } from "../../stores/providers";
import { useMcp } from "../../stores/mcp";
import { useSettings } from "../../stores/settings";
import { useUi } from "../../stores/ui";
import { useViewSync } from "../useViewSync";
import { useAutoRead, useStopSpeechOnChatChange } from "../voice/useAutoRead";
import { SpeechIndicator } from "../voice/SpeechIndicator";
import { useTheme } from "../useTheme";
import { Header } from "./Header";
import { Sidebar } from "./Sidebar";
import type { Conversation } from "../../engine/types";

export interface AppShellProps {
  children: ReactNode;
  onExport?(conversation: Conversation, format: "md" | "json"): void;
}

export function AppShell({ children, onExport }: AppShellProps) {
  useTheme();
  useViewSync();
  useAutoRead();
  useStopSpeechOnChatChange();
  const view = useUi((s) => s.view);
  const notice = useUi((s) => s.notice);
  const setNotice = useUi((s) => s.setNotice);
  useEffect(() => {
    void useSettings
      .getState()
      .load()
      .then(() => useMcp.getState().startEnabled());
    void useProviders.getState().load();
    void useConversations.getState().load();
    void useProjects.getState().load();
  }, []);

  return (
    <div className="flex h-full w-full bg-main text-primary">
      <Sidebar onExport={onExport} />
      <main className="relative flex min-w-0 flex-1 flex-col">
        {view === "chat" && <Header />}
        <SpeechIndicator />
        {notice && (
          <div role="status" className="fixed bottom-4 left-1/2 z-50 flex max-w-md -translate-x-1/2 items-start gap-2 rounded-xl border border-line bg-elevated px-3 py-2 text-xs text-secondary shadow">
            <span className="min-w-0 flex-1 selectable break-words">{notice}</span>
            <button type="button" className="shrink-0 underline" onClick={() => setNotice(undefined)}>
              dismiss
            </button>
          </div>
        )}
        <div className="min-h-0 flex-1">{children}</div>
      </main>
    </div>
  );
}
