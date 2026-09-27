import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import "./index.css";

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
    <App />
  </React.StrictMode>,
);
