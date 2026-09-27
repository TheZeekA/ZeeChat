import { useState } from "react";
import { ChatView } from "./ui/chat/ChatView";
import { Composer } from "./ui/composer/Composer";
import { AppShell } from "./ui/layout/AppShell";
import { SettingsModal } from "./ui/settings/SettingsModal";

export default function App() {
  const [prefill, setPrefill] = useState<{ text: string; nonce: number }>();
  const composer = <Composer prefill={prefill} />;
  return (
    <AppShell>
      <ChatView composer={composer} onSuggestion={(text) => setPrefill({ text, nonce: Date.now() })} />
      <SettingsModal />
    </AppShell>
  );
}
