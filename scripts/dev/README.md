# Dev automation scripts

Used for smoke-testing the running app without a real model or API key.

| Script | Purpose |
|---|---|
| `mock-openai.mjs` | Tiny OpenAI-compatible server on `http://127.0.0.1:8089/v1`. Streams canned replies; "search" triggers a `web_search` tool call, "think" adds reasoning, "code" adds a code block/table/math. Add it in Settings as a *Custom OpenAI-compatible* provider. |
| `cdp.mjs` | Evaluate JS inside the app's WebView2 via the Chrome DevTools Protocol. Launch the app with `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=9222`. In dev builds `window.__zee` exposes the Zustand stores. |
| `shot.ps1` | Screenshot the ZeeChat window to a PNG (DPI aware). |
| `ui.ps1` | Click / type / scroll at window-relative coordinates (`-Action click -X 100 -Y 1197`, `-Action keys -Keys "{ENTER}"`). |

Example:

```
node scripts/dev/mock-openai.mjs &
$env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS="--remote-debugging-port=9222"; npm run tauri dev
node scripts/dev/cdp.mjs "window.__zee.useChat.getState().send('hello', [])"
powershell -File scripts/dev/shot.ps1 -Out shot.png
```
