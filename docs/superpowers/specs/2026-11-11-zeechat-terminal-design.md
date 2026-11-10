# ZeeChat in the terminal: design

Date: 2026-11-11. Status: awaiting approval.

## Intent

A user opens PowerShell (or any terminal) in a folder, types `zeechat`, and gets a
full-screen coding agent working in that folder: it reads and searches files, edits
them, and runs commands, the way OpenCode does. It uses whatever the user already
connected in the ZeeChat desktop app (Ollama Cloud, Claude, ChatGPT, Gemini, local
servers), with no second setup.

Why: ZeeChat already talks to every API the user cares about. The user wants the
OpenCode experience on top of those same connections instead of sending people to a
second product with its own configuration.

"Everything OpenCode does" is the long-term target. It is built in three rounds, and
**this document covers round 1 only**:

1. **Core agent (this document).**
2. Session features: resume, undo, plan mode, custom commands, project instructions
   file, `@file` mentions.
3. Long tail: code intelligence (LSP), sub-agents, non-interactive `zeechat run "..."`,
   themes, editor integration.

Rounds 2 and 3 each get their own design later. Round 1 should not make them harder
(see "Leave room for").

## What the user decided

- Typing `zeechat` in a terminal starts the agent in the current folder.
- It does what OpenCode does in a folder: read, search, edit, run commands.
- It uses the providers the desktop app is connected to.
- One install for both: the desktop installer puts `zeechat` on the PATH.
- It shares providers, API keys and MCP servers with the desktop app. Terminal
  sessions keep their own history and do not appear in the desktop chat list.
- It asks before editing files or running commands, with an "always allow" option
  per command.
- It is a separate console program that shares the engine code; the desktop app stays
  as it is.
- Round 1 is the core agent only.

Everything below this line that is not in that list is **my call** (Claude's), made
so a builder can plan without coming back. Each is open to being overruled.

## Goals

- `zeechat` works from PowerShell 5.1, PowerShell 7, cmd and Windows Terminal right
  after installing or updating ZeeChat (new terminal window required for PATH).
- A capable hosted model (Claude, GPT, a large Ollama Cloud model) can complete a real
  multi-step coding task in a real repo: explore, edit several files, run the tests,
  fix what failed.
- Zero configuration when the desktop app already has a working provider.
- The desktop app behaves exactly as before.

## Non-goals (round 1)

- Anything listed under rounds 2 and 3.
- Adding or editing providers, keys or MCP servers from the terminal. That stays in
  the desktop app; the terminal tells the user to go there.
- Image input, voice, knowledge bases, notebooks, compare mode.
- macOS and Linux.
- Making small local models good at agentic coding. They are allowed, and the UI warns
  when the selected model does not report tool support.

## Anti-goals (failure even if it "works")

- A file is written, or a command run, without the user having agreed to it.
- The installer or uninstaller damages the machine PATH (truncates it, duplicates
  entries, leaves a dead entry behind).
- An API key or header value is printed, logged, or written to disk.
- The user's real desktop chats are modified or shown in the terminal, or the desktop
  app's database is left in a state the desktop app cannot open.
- Any existing desktop test fails, or desktop behaviour changes.
- Development or test runs send load/unload-triggering calls to the user's llama-swap
  at `127.0.0.1:9931` (see project memory: read-only `/v1/models`, `/running`,
  `/health` only).

## Shape: one backend, two front ends

Today the TypeScript engine (`src/engine/`, about 11,000 lines: providers, tool loop,
model handling) reaches Rust through exactly two modules, `src/engine/ipc.ts` and
`src/engine/http.ts`, both via `@tauri-apps/api/core` (`invoke`, `Channel`).
`src/stores/mcp.ts` also uses `listen` from `@tauri-apps/api/event`. The Rust commands
are thin wrappers over plain functions (`Db` methods, `secrets::get`,
`http::run_stream`, `McpState`, `search::search`, `fetch::fetch_page`).

Round 1 adds three pieces and leaves the desktop app alone.

### 1. `zeechat-host.exe`: the Rust backend without a window

A second binary in the existing `src-tauri` crate, console subsystem, no Tauri window
or webview. It speaks newline-delimited JSON on stdin/stdout: requests
`{id, cmd, args}`, replies `{id, ok}` or `{id, error: {kind, message}}`, and
out-of-band events `{id, event}` for streams (HTTP chunks, MCP server exit).

It serves the same command names and argument shapes the desktop app uses, by calling
the same functions, so behaviour is identical: SQLite via `Db` (including migrations),
Credential Manager via `secrets`, streaming HTTP with cancel, MCP stdio servers,
`web_search`, `fetch_readable` with its SSRF guard, `log_line`.

Round 1 needs only: `list_providers`, `get_settings`, `get_secret`,
`stream_request`, `cancel_request`, `mcp_*`, `web_search`, `fetch_readable`,
`log_line`, `app_data_dir`.

**The terminal is read-only towards everything the desktop app owns.** The host does
not expose `upsert_provider`, `delete_provider`, `set_settings`, `set_secret`,
`delete_secret`, or any conversation, message, knowledge-base or notebook command.
The desktop app keeps providers in memory and writes whole rows, so a write from the
terminal could be overwritten or could overwrite the user's edits. Consequences:

- The terminal shows the model lists the desktop app last saved. It never refreshes
  them; a new model appears after the desktop app has listed it.
- `useProviders.load()` in `src/stores/providers.ts` cannot be reused as is, because
  it writes (key reconciliation, header migration, flavor detection). The terminal
  loads providers with its own read-only code: rows from `list_providers`, key from
  `get_secret("provider:<id>")`, header values from
  `get_secret("provider-headers:<id>")`, MCP env from `get_secret("mcp-env:<id>")`.
- The terminal's own state (last model, permissions, sessions) lives in files under
  `%APPDATA%\com.zeechat.app\cli\`, written by the terminal program directly.

A few desktop functions take a `tauri::AppHandle` and need a host-side equivalent
rather than a direct call: `data_dir`, `logs::log_line`, and the `mcp_start` exit
callback (which becomes a host event). The host opens the database with plain
`Db::open`, not `open_with_recovery` (that one shows a Win32 message box), and does
not run the desktop's startup cleanup (`kb_cleanup_ephemeral`).

New commands that exist only in the host:

- `fs_glob` and `fs_grep`: file search that respects `.gitignore`, built on the
  ripgrep library crates (`ignore`, `globset`, `grep-searcher`/`grep-regex`). This
  avoids shipping a separate `rg.exe`.
- `--add-to-path <dir>` / `--remove-from-path <dir>` command-line modes for the
  installer (see Install).

Data directory: the same one the desktop app uses (`%APPDATA%\com.zeechat.app`), with
the existing debug-only `ZEECHAT_DATA_DIR` override honoured the same way. The desktop
app and the host may have the database open at the same time; it is already in WAL
mode. The host never shows a message box; a database it cannot open is reported as an
error for the terminal UI to print.

### 2. The terminal program (`cli/`, TypeScript)

A new top-level `cli/` folder. Node, React 19 and Ink for the UI (the team already
writes React). It imports the engine from `../src/engine` rather than copying it.

The seam: at bundle time, `@tauri-apps/api/core` and `@tauri-apps/api/event` are
aliased to a small shim in `cli/` whose `invoke`, `Channel` and `listen` forward to
the host process over its stdin/stdout. With that, `ipc.ts`, `http.ts`, the provider
adapters and the MCP tool bridge run unmodified, and `runner.ts` needs only the
opt-in parameters listed in the next section. `src/engine/attachments.ts` and
`src/engine/export.ts` import `@tauri-apps/plugin-dialog`; they are outside the
runner's import graph and the terminal must not import them.

The terminal program starts the host as a child on launch and stops it (and any MCP
servers) on exit, including on Ctrl+C and on crash.

### 3. Engine changes (small, and desktop-neutral)

The engine was tuned for chat. These need to change for agent work, each as an
opt-in parameter (on `RunnerDeps`, `Tool` or `ToolContext`) whose default keeps
today's desktop behaviour, each with a test:

- **Round limit.** `MAX_TOOL_ROUNDS` is 8. The terminal passes a high ceiling (200)
  and relies on the user's Esc to stop.
- **Stalled rounds.** `MAX_STALLED_ROUNDS = 3` ends the turn after three rounds where
  every call errored or returned nothing, and an empty string counts as nothing. A
  shell command that succeeds silently must not count: `shell` always returns
  non-empty text (exit code line), and the terminal raises or disables this limit.
- **Repairs.** `MAX_TOOL_REPAIRS = 2` ends the turn on the third round of malformed
  calls. The terminal raises it (5); weaker models fumble `edit` arguments.
- **Serial execution.** Calls in one round run concurrently (`Promise.all` in
  `runCalls`). An `edit` and a `shell` in the same round would race and their
  permission prompts would overlap. The terminal needs calls run one at a time, in
  the order the model gave them.
- **System prompt.** The runner assembles the system prompt itself from
  `settings.customInstructions` + `conv.systemPrompt` + `TOOL_GUIDANCE` (`prompt.ts`),
  and that guidance is web-search wording. The terminal needs to supply the whole
  system prompt and suppress the desktop parts.
- **Cancellation.** `Tool.run(args, ctx)` receives no `AbortSignal`. The turn's
  signal must reach tools so Esc can kill a running command.
- **Models marked `tools: false`.** The runner drops all tools for them. The terminal
  keeps that behaviour and says so plainly: the model can chat but cannot act, and
  the UI tells the user to pick another model.

The repeat guard in `toolLoop.ts` applies only to `web_search` and `fetch_url`, so the
new tools are unaffected and need no opt-out.

## The agent

### Tools (round 1)

| Tool | Does | Permission |
|------|------|------------|
| `read` | File contents with line numbers, offset/limit, size cap, refuses binary | none inside the folder |
| `list` | Directory listing | none inside the folder |
| `glob` | Find files by pattern (host `fs_glob`) | none inside the folder |
| `grep` | Search contents by regex (host `fs_grep`) | none inside the folder |
| `edit` | Replace an exact string in a file (must be unique unless `replace_all`) | ask |
| `write` | Create or overwrite a file | ask |
| `shell` | Run a command in the project folder | ask |
| `fetch_url`, `web_search` | The existing engine tools, when enabled in desktop settings | none |
| MCP tools | From the desktop app's MCP servers, when enabled there | ask (once per tool, "always allow" available) |

Details that matter:

- `edit` and `write` preserve the file's existing line endings and encoding. (This
  repo itself has mixed LF/CRLF files; clobbering endings is a real failure.)
- `shell` runs PowerShell: `pwsh.exe` when it is on the PATH, otherwise Windows
  PowerShell 5.1. The system prompt tells the model which one it has. Each command
  runs fresh in the project folder (no state carried between commands, and the tool
  description says so). Default timeout 2 minutes, model may ask for up to 10. Output
  is capped with the middle elided. Esc kills the whole process tree.
- Calculator and date tools from the desktop set stay available; they are harmless.
- "Inside the folder" means the folder `zeechat` was started in and everything below
  it, after resolving `..` and symlinks.

### Permissions

- Reading, listing and searching inside the folder never asks.
- Anything touching a path **outside** the folder asks every time, including reads.
- `edit` / `write`: the prompt shows the diff. Choices: allow once, allow all edits
  for this session, deny.
- `shell`: the prompt shows the full command. Choices: allow once, always allow this
  command in this folder, deny. "Always allow" stores a command prefix (`git status`,
  `npm test`). A command made of several parts (`;`, `&&`, `||`, pipes) runs without
  asking only if every part matches a stored rule; anything the matcher cannot
  confidently split asks.
- Deny returns a tool result telling the model the user declined, so it can adjust.
  There is an optional "deny and tell it why" free-text reply.
- "Always allow" rules persist per folder in
  `%APPDATA%\com.zeechat.app\cli\permissions.json`. Session-wide edit approval is
  not persisted.
- There is no skip-all-permissions flag in round 1.

### System prompt and context

- The terminal has its own coding-agent system prompt. It does not use the desktop
  app's system prompt or presets. It includes the folder path, OS, shell, date, and
  whether the folder is a git repository.
- Thinking/effort follows the model's desktop settings.

**Running out of context.** Three layers, cheapest first:

1. *Earlier turns* are summarised automatically by the engine's existing path
   (`context.ts`, `summarize.ts`). The UI says when that happened.
2. *Inside the current turn*, the existing path cannot help: `fitToContext` never
   drops the last user message or anything after it, and every tool round of a turn
   sits after it. Round 1 adds pruning there: when the request would not fit, the
   oldest tool results of the current turn are replaced with a one-line placeholder
   ("output removed to save space; call the tool again if needed"), keeping every
   tool call paired with a result. This is a new opt-in step; desktop is unaffected.
3. If it still does not fit, the turn stops cleanly with a message telling the user
   to continue in a fresh session with `/new`. Summarising inside a turn is round 2.

**Which context window.** `contextLimitFor` (`params.ts`) is not agent-friendly as is:

- *Anthropic, Gemini*: the provider reports a limit. Use it.
- *Ollama* (`kind: "ollama"`): today the window is `min(model max,
  settings.generation.defaultNumCtx)`, default 8192. For Ollama **Cloud** the
  terminal uses the model's maximum instead, since there is no local memory to
  protect. For **local** Ollama and other local servers the terminal keeps the
  desktop's window, because sending a different one forces a model reload and more
  VRAM and fights the desktop app's setting. When that window is under 16k the
  terminal warns once that it is too small for agent work and says where to raise it
  in the desktop app.
- *OpenAI and OpenAI-compatible hosted providers with no reported limit*: no limit
  is assumed. The footer shows tokens used with no percentage. If the provider
  rejects a request as too long, the terminal prunes as in step 2 and retries once,
  then stops as in step 3. No built-in table of model sizes (it would go stale).

### Model choice

Order of preference at launch: `--model <provider>/<model>` if given; else the model
last used in the terminal; else the desktop app's default model; else the first
enabled model. `/model` opens a picker over all enabled providers' models. If there
are no usable providers, the program prints one clear line telling the user to open
the ZeeChat desktop app and add one, and exits.

### Sessions

Each session is written as it goes to
`%APPDATA%\com.zeechat.app\cli\sessions\<folder-hash>\<session-id>.json` (messages in
the engine's own `Message` shape). Round 1 has no UI to reopen them; they are saved so
round 2's resume has something to read. Nothing is written to the desktop app's
conversation tables.

## The screen

Full-screen in the terminal's alternate screen, so the user's scrollback is restored
on exit.

```
 ZeeChat  G:\projects\shop-api                          claude-opus-5-5
─────────────────────────────────────────────────────────────────────────
 > add a /health endpoint and a test for it

 I'll look at how routes are registered first.

 ● read   src/server.ts                                       142 lines
 ● grep   "router\." in src/                                   9 matches
 ● edit   src/routes/health.ts                                 +18 −0
 ● shell  npm test                                        ✓ 41 passed

 Added `GET /health` in src/routes/health.ts and registered it in
 src/server.ts. All 41 tests pass.

─────────────────────────────────────────────────────────────────────────
 > _
─────────────────────────────────────────────────────────────────────────
 Enter send · Esc stop · /help                          18% context used
```

- Transcript: user messages, assistant text rendered from Markdown (bold, lists,
  fenced code), thinking shown collapsed, each tool call as one line with a short
  result, edits expandable to a red/green diff. Scrolls with PgUp/PgDn and the mouse
  wheel; follows the bottom while streaming.
- Input: multi-line. Enter sends; Ctrl+J or a trailing backslash adds a line. Paste
  of multi-line text does not send early.
- Keys: Esc stops the current turn (cancels the request, kills a running command);
  Ctrl+C twice quits.
- Commands: `/model`, `/new` (fresh session, same folder), `/help`, `/exit`.
- Permission prompts take over the input area until answered.
- Accent colour is the brand Electric Scarlet `#FF1744`; everything else uses the
  terminal's own colours so light and dark themes both work. Must be legible in
  legacy conhost (PowerShell 5.1 window), not only Windows Terminal.
- Command line: `zeechat`, `zeechat --model <provider>/<model>`, `zeechat --version`,
  `zeechat --help`. When stdin or stdout is not a terminal, print a one-line
  explanation and exit non-zero.

## Install and release

Layout after install:

```
<install dir>\zeechat.exe            desktop app (unchanged)
<install dir>\cli\zeechat.exe        terminal program  <- this folder goes on PATH
<install dir>\cli\zeechat-host.exe   Rust backend
```

Only `<install dir>\cli` is added to the PATH, so `zeechat` in a terminal resolves to
the console program and never to the windowed one. The Start menu shortcut still
opens the desktop app.

- The terminal program ships as a **single executable** with its runtime inside, so
  users do not need Node. First choice: Node's single-executable feature over an
  esbuild bundle. If that cannot carry Ink cleanly, fall back to Bun's compile, then
  to shipping `node.exe` plus the bundle behind a tiny Rust launcher. **The first
  build task is a spike that proves this**: a signed single exe that opens an Ink
  screen in PowerShell 5.1 and Windows Terminal, starts in well under a second, and
  restores the terminal on Ctrl+C. Do not use a `.cmd` shim (it produces the
  "Terminate batch job (Y/N)?" prompt).
- PATH editing is done by `zeechat-host.exe --add-to-path` / `--remove-from-path`,
  called from the NSIS hooks (`src-tauri/installer/hooks.nsh`), not by NSIS string
  operations, because NSIS's string length limit is a known way to wipe a long PATH.
  The install is per-machine, so it edits the machine PATH, is idempotent, compares
  entries case-insensitively, preserves `REG_EXPAND_SZ`, and broadcasts the
  environment-change message. Uninstall removes the entry; an update leaves it.
- `hooks.nsh` has only `NSIS_HOOK_POSTUNINSTALL` today; the install-side hook is new.
- Releases also ship an MSI (`src-tauri/tauri.signed-release.conf.json` targets
  `nsis` and `msi`). The MSI adds the same PATH entry with a WiX `Environment`
  element (which appends and removes one entry safely) through a Tauri WiX fragment.
  If that proves impractical, the MSI ships without the PATH entry and the release
  notes say the terminal command needs the `.exe` installer.
- Both new executables are built and Authenticode-signed before bundling, are
  included in the bundle as resources, and are added to
  `scripts/release/verify-windows-signatures.ps1`. The terminal program reports the
  same version as the desktop app.

## Development and testing

- `npm run cli` runs the terminal program from source against a locally built host.
- Tests: Vitest for the tools (against temp folders: line endings, uniqueness, path
  escape, binary refusal), the permission matcher (compound commands especially), the
  host client and Tauri shim (against a fake host), and the round/repeat-guard
  parameters. Cargo tests for the host protocol, `fs_glob`/`fs_grep`, and PATH
  editing (against a scratch registry key, never the real PATH).
- End-to-end smoke: `ZEECHAT_DATA_DIR` pointing at a scratch database with a provider
  aimed at `scripts/dev/mock-openai.mjs` (extended to script tool calls), in a scratch
  folder. `ZEECHAT_DATA_DIR` is honoured only in debug builds, so the smoke runs
  against a debug host. The user's real database and real model servers are never
  touched by tests.
- Existing suites (`npm test`, `cargo test --manifest-path src-tauri/Cargo.toml`) stay
  green.

## Leave room for (not built now)

- Resume: session files already contain everything needed.
- Undo: `edit`/`write` should go through one function so a later snapshot step has a
  single place to hook.
- Plan mode: tools already carry a "needs permission" class; a read-only mode is a
  filter over it.
- `zeechat run`: keep the agent loop usable without the Ink UI.
- Project instructions file: the system prompt is assembled in one place.

## Left to the builder

Folder layout inside `cli/`, the bundler configuration, the exact JSON protocol
framing, how the transcript is virtualised for long sessions, Markdown and diff
rendering libraries, tool names and schemas beyond the table above, the wording of
the system prompt, and the order of work after the packaging spike.
