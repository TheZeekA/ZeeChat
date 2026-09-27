# ZeeChat — Design Spec

Date: 2026-09-27
Status: Draft, written unattended. Assumptions are marked **[assumed]** so the owner can correct them.

## 1. Intent

ZeeChat is a native Windows desktop application whose look, feel and interaction model match ChatGPT's desktop client, but which is a front end for the user's own models and API keys. It is for people who run local models (Ollama, llama.cpp) and/or hold API keys for Claude, ChatGPT, Gemini and other hosted providers, and who want one polished chat client for all of them.

Success looks like:

- A user launching the app for the first time sees a ChatGPT-style empty chat, adds a provider in Settings in under a minute, picks a model from the top-left picker, and chats with streamed Markdown replies.
- Switching between an Ollama model, a Claude model and a GPT model requires only changing the picker; conversations, attachments and tools work the same way.
- Web search and tool calling work with every provider that supports function calling. Attached images reach vision models; attached documents reach every model as text.
- Chats persist across restarts, are searchable, and can be renamed, pinned, archived, deleted and exported.
- API keys never sit in plain text on disk.

What the user said: "identical to ChatGPT", native Windows, connect Ollama / llama.cpp / Claude / ChatGPT / Gemini / other common APIs, polished, web search, tool calling, attach files and images.

What is assumed: **[assumed]** single-user, no accounts or sync; **[assumed]** English UI; **[assumed]** Windows 10/11 x64 only for the first release; **[assumed]** no voice or image generation in v1.

## 2. Technology choice

Options considered:

1. **Tauri 2 (Rust core + WebView2 UI).** Small installer (~10 MB), real Win32 window, low memory, WebView2 is already installed on the machine. UI can be a faithful ChatGPT clone because it is web tech. Rust side handles HTTP streaming, SQLite, credential storage, file parsing and child processes.
2. **Electron.** Same UI fidelity, more mature ecosystem, but ~150 MB install and a bundled Chromium. Less "native".
3. **WinUI 3 / WPF (.NET 10).** Truly native controls, but reproducing ChatGPT's Markdown rendering, code blocks and layout is far more work and will never look identical.

Chosen: **Tauri 2**. This is what "native Windows app that looks identical to ChatGPT" is best served by, and the toolchain (Rust 1.98, Node 26, WebView2 runtime) is already present.

Frontend: React 19, TypeScript, Vite, Tailwind CSS 4, Zustand (state), react-markdown + remark-gfm + remark-math + rehype-katex + Shiki (code highlighting), lucide-react icons.
Backend (Rust): tauri 2, reqwest (streaming HTTP), rusqlite (bundled SQLite), keyring (Windows Credential Manager), pdf-extract, zip (DOCX), scraper (HTML text extraction), tokio.

Testing: Vitest for TypeScript units; `cargo test` for Rust units. Test-driven throughout.

## 3. Architecture

```
┌───────────────────────────── WebView2 (React/TS) ─────────────────────────────┐
│  UI components   ◄──►  Zustand stores  ◄──►  Chat engine (TS)                 │
│  (Sidebar, Chat,        (chats, settings,    - builds provider requests        │
│   Composer, Settings)    models, ui)          - runs tool-call loop            │
│                                              - normalises stream events        │
│                                     ▲                                          │
│                     Provider adapters (TS): openai-compat | ollama | anthropic │
│                                              | gemini                          │
└──────────────────────────────┬────────────────────────────────────────────────┘
                               │ Tauri invoke / Channel
┌──────────────────────────────▼──────────────── Rust core ─────────────────────┐
│ http::stream_request   db::{chats,messages,settings}   secrets::{get,set,del} │
│ files::extract_text    search::{brave,tavily,searxng,ddg}  fetch::readable    │
│ mcp::stdio_client (phase 2)                                                    │
└───────────────────────────────────────────────────────────────────────────────┘
```

Principles:

- **All network I/O goes through Rust.** The webview never calls a provider directly. This sidesteps CORS (Ollama and llama.cpp reject browser origins by default) and lets the app set any header. One generic command, `stream_request`, streams raw response bytes to the front end over a Tauri `Channel`.
- **Provider logic lives in TypeScript.** Each adapter turns a normalised `ChatRequest` into an HTTP request and turns the provider's stream into normalised `StreamEvent`s. This keeps the Rust surface tiny and makes adapters unit-testable with recorded fixtures.
- **Persistence is owned by Rust.** SQLite through `rusqlite`; the front end calls typed commands, never SQL.
- **Secrets are owned by Rust.** API keys go to Windows Credential Manager via `keyring`. The settings table stores only a reference (`keyring:<providerId>`).

## 4. Domain model

```ts
type ProviderKind = 'openai' | 'ollama' | 'anthropic' | 'gemini';
// 'openai' covers OpenAI, llama.cpp server, LM Studio, OpenRouter, Groq, Mistral,
// DeepSeek, xAI, Together, and any other OpenAI-compatible endpoint.

interface ProviderConfig {
  id: string;            // uuid
  kind: ProviderKind;
  name: string;          // "Ollama (local)", "OpenAI", "My llama.cpp"
  baseUrl: string;       // default per kind, editable
  hasApiKey: boolean;    // key itself lives in the credential manager
  enabled: boolean;
  models: ModelInfo[];   // last fetched list, plus user-added ids
  headers?: Record<string,string>; // extra headers (OpenRouter etc.)
}

interface ModelInfo {
  id: string;
  label?: string;
  vision?: boolean;      // accepts image parts
  tools?: boolean;       // supports function calling
  contextLength?: number;
}

interface Conversation {
  id: string; title: string; createdAt: number; updatedAt: number;
  providerId: string; modelId: string;
  systemPrompt?: string; pinned: boolean; archived: boolean;
}

type Role = 'system' | 'user' | 'assistant' | 'tool';

interface Message {
  id: string; conversationId: string; role: Role;
  parts: Part[];            // ordered content
  createdAt: number;
  parentId?: string;        // for edit/regenerate branching (v1: linear, field reserved)
  meta?: { model?: string; provider?: string; tokensIn?: number; tokensOut?: number;
           finishReason?: string; durationMs?: number; error?: string };
}

type Part =
  | { type: 'text'; text: string }
  | { type: 'reasoning'; text: string }                   // thinking / <think> blocks
  | { type: 'image'; mime: string; data: string; name?: string }  // base64
  | { type: 'file'; name: string; mime: string; text: string; size: number } // extracted
  | { type: 'tool_call'; id: string; name: string; args: Record<string,unknown>;
      status: 'pending'|'running'|'done'|'error'; result?: string }
  | { type: 'tool_result'; toolCallId: string; name: string; content: string; isError?: boolean };
```

Settings (single JSON blob in SQLite `settings` table, typed in TS):

- `theme: 'system'|'light'|'dark'`
- `defaultProviderId`, `defaultModelId`
- `customInstructions` (global system prompt), `sendWithEnter: boolean`
- `tools: { webSearch: { enabled, engine: 'ddg'|'brave'|'tavily'|'searxng', searxngUrl }, fetchUrl: { enabled }, datetime: { enabled }, calculator: { enabled } }`
- `generation: { temperature?, maxTokens?, streamReasoning: boolean }`
- `mcpServers: McpServerConfig[]` (phase 2)

## 5. Components

### 5.1 Rust core (`src-tauri/src/`)

| Module | Commands | Notes |
|---|---|---|
| `http.rs` | `stream_request(req, on_event: Channel<HttpEvent>) -> RequestHandle`, `cancel_request(id)` | `HttpEvent = Status{code,headers} \| Chunk{bytes: Vec<u8>} \| Done \| Error{message}`. Uses reqwest with no timeout on body, 30 s connect timeout. Cancellation via `CancellationToken` map. |
| `db.rs` | `list_conversations`, `get_conversation`, `create_conversation`, `update_conversation`, `delete_conversation`, `list_messages`, `append_message`, `update_message`, `delete_messages_from`, `search_conversations(q)`, `get_settings`, `set_settings`, `list_providers`, `upsert_provider`, `delete_provider`, `export_conversation(id) -> Markdown/JSON` | Schema versioned with `PRAGMA user_version`; migrations in code. DB at `%APPDATA%/com.zeechat.app/zeechat.db`. `messages.parts` stored as JSON text. FTS5 virtual table over message text for search. |
| `secrets.rs` | `set_secret(key, value)`, `get_secret(key)`, `delete_secret(key)` | `keyring` service `ZeeChat`. `get_secret` is only called by the TS engine right before a request; the value never touches the settings store. |
| `files.rs` | `extract_file(path) -> FilePart \| ImagePart` | Images (png/jpg/gif/webp) → base64 + mime. PDF → `pdf-extract`. DOCX → unzip `word/document.xml`, strip tags. Everything else with a text-like mime or ≤ 2 MB and valid UTF-8 → text. Truncation at 200 k chars with a notice. |
| `search.rs` | `web_search(query, engine, maxResults) -> SearchResult[]` | Brave (`X-Subscription-Token`), Tavily (POST), SearXNG (`/search?format=json`), DuckDuckGo (`html.duckduckgo.com/html/` parsed with `scraper`). Keys come from `secrets`. |
| `fetch.rs` | `fetch_readable(url) -> { title, text, url }` | GET with browser UA, strip script/style/nav, collapse whitespace, cap 30 k chars. |
| `mcp.rs` (phase 2) | `mcp_start(config)`, `mcp_list_tools(id)`, `mcp_call_tool(id, name, args)`, `mcp_stop(id)` | JSON-RPC over stdio child process. |

Error handling: every command returns `Result<T, AppError>` where `AppError { kind: 'network'|'auth'|'db'|'io'|'parse'|'cancelled', message }` serialised as a tagged JSON object so the UI can show meaningful messages (e.g. "Ollama is not running at http://localhost:11434").

### 5.2 TypeScript engine (`src/engine/`)

- `types.ts` — the domain model above plus `ChatRequest`, `StreamEvent`, `ToolDefinition`.
- `http.ts` — wraps `stream_request` into an async iterator of `Uint8Array` with `AbortSignal` support; `sse.ts` parses SSE lines; `ndjson.ts` parses newline-delimited JSON (Ollama).
- `providers/` — one adapter per kind implementing:
  ```ts
  interface ProviderAdapter {
    kind: ProviderKind;
    listModels(cfg): Promise<ModelInfo[]>;
    chat(cfg, req: ChatRequest, signal): AsyncIterable<StreamEvent>;
  }
  type StreamEvent =
    | { type: 'text'; delta: string }
    | { type: 'reasoning'; delta: string }
    | { type: 'tool_call'; id: string; name: string; argsDelta: string }  // accumulate
    | { type: 'usage'; tokensIn?: number; tokensOut?: number }
    | { type: 'done'; finishReason: string }
    | { type: 'error'; message: string };
  ```
  - `openai.ts` — `/v1/chat/completions` with `stream: true`, `stream_options.include_usage`, image parts as `image_url` data URLs, tools as `functions`; also parses `reasoning_content` (DeepSeek) and `<think>` tags (llama.cpp with Qwen/DeepSeek). `listModels` via `/v1/models`.
  - `ollama.ts` — `/api/chat` NDJSON stream, `images` array on messages, `tools` field, `think` field for reasoning models; `listModels` via `/api/tags` and `/api/show` for capabilities (vision/tools).
  - `anthropic.ts` — `/v1/messages` SSE with `content_block_start/delta/stop`, image blocks, `tools` + `tool_use`/`tool_result`, extended thinking deltas; `listModels` via `/v1/models`.
  - `gemini.ts` — `:streamGenerateContent?alt=sse`, `inlineData` images, `functionDeclarations` and `functionCall`/`functionResponse` parts; `listModels` via `/v1beta/models`.
- `tools/` — `registry.ts` (built-in tool definitions with JSON Schema), `webSearch.ts`, `fetchUrl.ts`, `datetime.ts`, `calculator.ts` (safe arithmetic evaluator, no `eval`). Each tool: `{ definition, run(args): Promise<string> }`.
- `runner.ts` — the agent loop. Given a conversation: assemble messages (system prompt = custom instructions + conversation prompt + attachment guidance), pick tools, call adapter, append assistant message incrementally to the store, on `tool_call` events execute tools (parallel where the provider returned several), append `tool` messages, and loop (max 8 rounds). Handles abort, errors, and title generation for new chats (a short second request, non-streaming, to the same model).

### 5.3 UI (`src/ui/`)

Layout copied from ChatGPT desktop:

- **Sidebar** (260 px, collapsible with the ChatGPT "toggle sidebar" icon): New chat, Search chats (Ctrl+K palette), chat list grouped Pinned / Today / Yesterday / Previous 7 Days / Previous 30 Days / month names; hover shows a "…" menu (Rename, Pin, Archive, Delete). Bottom: Settings entry.
- **Header**: model picker dropdown at top-left (grouped by provider, shows capability badges for vision/tools), window uses native title bar with Tauri decorations **[assumed]**.
- **Chat view**: centred column max-width 48 rem. User messages right-aligned in a rounded grey bubble; assistant messages plain text with the provider icon. Markdown with GFM tables, KaTeX math, Shiki code blocks with language label and Copy button, "Thinking" collapsible for reasoning parts, tool-call cards ("Searching the web for …" with expandable results). Message actions on hover: Copy, Regenerate, Edit (user), Model name/tokens tooltip. "Scroll to bottom" pill.
- **Empty state**: "What can I help with?" heading with the composer centred, plus suggestion chips.
- **Composer**: auto-growing textarea; "+" attach button (file dialog and drag-and-drop and paste of images); attachment chips with thumbnails; "Tools" popover (toggle Web search, per-tool switches); Send / Stop button; Enter sends, Shift+Enter newline (configurable).
- **Settings modal** with tabs: General (theme, custom instructions, send key), Providers (list, add-provider sheet with kind, name, base URL, API key, Test connection, Refresh models, per-model vision/tools overrides), Tools (search engine and keys, enable toggles, MCP servers in phase 2), Data (export all, clear chats, open data folder).
- **Theme**: light and dark, matching ChatGPT's palette (dark `#212121` main, `#171717` sidebar; light `#ffffff` / `#f9f9f9`), Inter/Segoe UI system font stack.
- Keyboard: Ctrl+N new chat, Ctrl+K search, Ctrl+Shift+S toggle sidebar, Esc stop generation.

### 5.4 Data flow for one turn

1. User presses Send. Composer creates a `user` message with text + attachment parts, persists it (`append_message`), and calls `runner.run(conversationId)`.
2. Runner loads messages, builds `ChatRequest`, picks the adapter by the conversation's provider, resolves the API key via `get_secret`, opens `stream_request`.
3. Adapter yields `StreamEvent`s. Runner appends an `assistant` message on first event and updates its parts in the Zustand store on each delta (throttled to one persist per 250 ms and a final persist on done).
4. On `tool_call` events the runner marks the part `running`, executes the tool, appends a `tool` message with the result, and re-invokes the adapter with the extended history.
5. On `done`, meta (model, tokens, duration) is stored. If the conversation has the default title, a title request runs in the background.
6. On error, the assistant message keeps whatever text arrived, `meta.error` is set, and an inline error banner with a Retry button appears.

## 6. Error handling

- Provider unreachable → banner "Can't reach <provider name> at <baseUrl>" with a link to Settings.
- 401/403 → "API key rejected" with a link to the provider's settings.
- 429 / 5xx → message plus Retry; no automatic retries for streaming requests.
- Tool failure → the tool result content is `Error: …` and is sent back to the model so it can recover; the UI card shows the error.
- Model without tool support but tools enabled → tools are silently omitted; the Tools popover shows "not supported by this model".
- Image attached to a non-vision model → the image is dropped from the request and a notice is shown in the message.
- Unhandled promise rejections and Rust panics are logged to `%APPDATA%/com.zeechat.app/logs/`.

## 7. Testing

- **Rust:** `db` migrations and CRUD against an in-memory SQLite; `files::extract_text` on fixture PDF/DOCX/txt; `search` response parsers on recorded JSON/HTML fixtures; `fetch::readable` on fixture HTML.
- **TypeScript (Vitest):** SSE and NDJSON parsers; each adapter's request builder (snapshot of the JSON body for a mixed text/image/tool history) and stream parser (recorded fixture streams → expected `StreamEvent[]`); tool argument accumulation; runner tool loop with a fake adapter; calculator; conversation grouping by date; store reducers.
- **Manual smoke:** launch, add Ollama, stream a reply, attach an image, run a web search. Recorded in the plan as a checklist.

## 8. Phases

1. **Foundation** — Tauri scaffold, window, theme, layout shell, SQLite, settings.
2. **Chat core** — HTTP streaming, OpenAI-compatible and Ollama adapters, runner, Markdown rendering, sidebar CRUD.
3. **More providers** — Anthropic, Gemini; model listing; capability detection.
4. **Attachments** — file extraction, image parts, composer chips, drag-and-drop, paste.
5. **Tools** — registry, built-in tools, web search engines, tool-call UI, Tools popover.
6. **Polish** — search palette, export, keyboard shortcuts, empty state, animations, installer (NSIS via `tauri build`).
7. **MCP (stdio)** — optional; only after 1–6 are complete and verified.

## 9. Out of scope for v1

Accounts/sync, voice input/output, image generation, plugins marketplace, conversation branching UI (the data model reserves `parentId`), mobile/macOS/Linux builds, auto-update.
