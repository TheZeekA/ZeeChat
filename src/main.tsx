import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import { logs } from "./engine/ipc";
import { ErrorBoundary } from "./ui/ErrorBoundary";
import "./index.css";

// Unhandled errors go to %APPDATA%/com.zeechat.app/logs/frontend.log (spec §6).
window.addEventListener("error", (e) => {
  void logs.write(`[error] ${e.message} @ ${e.filename}:${e.lineno}:${e.colno}\n${e.error?.stack ?? ""}`);
});
window.addEventListener("unhandledrejection", (e) => {
  const r = e.reason as { message?: string; stack?: string } | undefined;
  void logs.write(`[unhandledrejection] ${r?.message ?? String(e.reason)}\n${r?.stack ?? ""}`);
});

if (import.meta.env.DEV) {
  // Debug hook for driving the app from DevTools / automation during development only.
  void Promise.all([
    import("./stores/chat"),
    import("./stores/settings"),
    import("./stores/providers"),
    import("./stores/conversations"),
    import("./stores/ui"),
    import("./stores/mcp"),
  ]).then(([chat, settings, providers, conversations, ui, mcp]) => {
    Object.assign(window, {
      __zee: { ...chat, ...settings, ...providers, ...conversations, ...ui, ...mcp },
    });
  });
}

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </React.StrictMode>,
);
