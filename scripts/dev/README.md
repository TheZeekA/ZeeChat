# Dev automation scripts

Used for smoke-testing the running app without a real model or API key.

| Script | Purpose |
|---|---|
| `mock-openai.mjs` | Tiny OpenAI-compatible server on `http://127.0.0.1:8089/v1`. Streams canned replies; "search" triggers a `web_search` tool call, "think" adds reasoning, "code" adds a code block/table/math; with the terminal agent's `read`/`edit`/`shell` tools, "agent-smoke" plays out read → edit → shell → "Done." on `hello.txt`. Add it in Settings as a *Custom OpenAI-compatible* provider. |
| `cli-smoke.ps1` | Terminal agent smoke setup: a scratch data dir seeded (via the `seed_provider` cargo example) with a provider pointing at `mock-openai.mjs`, and a scratch folder with `hello.txt`. Prints the `npm --prefix <repo> run cli` command to run there; type `agent-smoke`. `-Root <dir>` picks the scratch location. |
| `mock-local.mjs` | Mock **Ollama** (`http://127.0.0.1:11435`), **llama.cpp** `llama-server` (`http://127.0.0.1:8091/v1`) and **llama-swap** (`http://127.0.0.1:8092/v1`: listing with status, `/running` with launch commands, load on demand via `/upstream/<model>/…` or a model-routed request, `POST /api/models/unload[/<id>]`; upstream requests are answered by the llama.cpp mock) for the local-model features: model listing with capabilities/thinking levels, `/api/ps`, pull progress, delete/copy, NDJSON/SSE chat with thinking, logprobs, prompt progress and timings, raw completion, embeddings, rerank, `/tokenize`, `/slots`. Every request body is appended to `MOCK_LOG` (default `mock-local.jsonl`) so you can assert what the app sent. "slow" in a message slows prompt processing/reasoning, "long" makes a long reply, "stop" ends with `length`. |
| `cdp.mjs` | Evaluate JS inside the app's WebView2 via the Chrome DevTools Protocol. Launch the app with `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=9222`. In dev builds `window.__zee` exposes the Zustand stores. |
| `shot.ps1` | Screenshot the ZeeChat window to a PNG (DPI aware). |
| `ui.ps1` | Click / type / scroll at window-relative coordinates (`-Action click -X 100 -Y 1197`, `-Action keys -Keys "{ENTER}"`). |

Debug builds read `ZEECHAT_DATA_DIR` (if set) instead of the real app data folder, so smoke tests can use a throwaway database.

Example:

```
node scripts/dev/mock-openai.mjs &
node scripts/dev/mock-local.mjs &
$env:ZEECHAT_DATA_DIR="$env:TEMP\zeechat-smoke"
$env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS="--remote-debugging-port=9222"; npm run tauri dev
node scripts/dev/cdp.mjs "window.__zee.useChat.getState().send('hello', [])"
powershell -File scripts/dev/shot.ps1 -Out shot.png
```
