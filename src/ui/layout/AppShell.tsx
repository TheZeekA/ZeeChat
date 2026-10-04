import { useEffect, type ReactNode } from "react";
import { useConversations } from "../../stores/conversations";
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
  useEffect(() => {
    void useSettings
      .getState()
      .load()
      .then(() => useMcp.getState().startEnabled());
    void useProviders.getState().load();
    void useConversations.getState().load();
  }, []);

  return (
    <div className="flex h-full w-full bg-main text-primary">
      <Sidebar onExport={onExport} />
      <main className="relative flex min-w-0 flex-1 flex-col">
        {view === "chat" && <Header />}
        <SpeechIndicator />
        <div className="min-h-0 flex-1">{children}</div>
      </main>
    </div>
  );
}
