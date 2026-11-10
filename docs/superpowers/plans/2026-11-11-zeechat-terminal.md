# ZeeChat Terminal (Round 1: Core Agent) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Typing `zeechat` in any Windows terminal opens a full-screen coding agent in the current folder that reads, searches, edits and runs commands using the providers already set up in the ZeeChat desktop app.

**Architecture:** A windowless Rust binary (`zeechat-host.exe`, same crate as the desktop app) serves the desktop's backend functions over newline-delimited JSON on stdin/stdout. A Node + Ink terminal program (`cli/`) imports the existing TypeScript engine unchanged except for opt-in runner parameters, with `@tauri-apps/api/*` aliased at bundle time to a shim that forwards to the host. The installer puts `<install dir>\cli` (holding both executables) on the machine PATH.

**Tech Stack:** Rust (existing `src-tauri` crate; `ignore`, `globset`, `grep-regex`, `grep-searcher`, `winreg`), TypeScript, React 19, Ink 6, esbuild, Vitest, NSIS hooks, WiX fragment.

**Spec:** `docs/superpowers/specs/2026-11-11-zeechat-terminal-design.md` (approved 2026-11-11). Read it before any task; this plan argues from it.

## Global Constraints

- The desktop app's behaviour must not change. Every engine change is opt-in; its default reproduces today's behaviour. `npm test` and `cargo test --manifest-path src-tauri/Cargo.toml` stay green after every task.
- The terminal is read-only towards desktop data. The host never exposes `upsert_provider`, `delete_provider`, `set_settings`, `set_secret`, `delete_secret`, or any conversation, message, KB or notebook command.
- Never print, log or write an API key, header value or MCP env value.
- Never call `127.0.0.1:9931` (the user's llama-swap) from tests, smoke runs or development scripts.
- Tests and smoke runs use `ZEECHAT_DATA_DIR` (debug builds only) pointing at a scratch folder; the real `%APPDATA%\com.zeechat.app` database is never opened by tests.
- Terminal state lives only under `<data dir>\cli\` (`state.json`, `permissions.json`, `sessions\<folder-hash>\<session-id>.json`).
- Windows only. Shell is `pwsh.exe` when on PATH, else `powershell.exe` (5.1).
- Accent colour `#FF1744`; all other colours are the terminal's own. Must render legibly in legacy conhost.
- Line endings: many repo files mix LF/CRLF within a file. Git Bash `sed -i` and Python text-mode writes change endings; check `git diff --stat` after editing existing files and restore endings if they changed.
- Commit after each task with a message ending in `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review Focus

1. **A file with mixed LF/CRLF endings gets edited** (this repo has many): only the replaced region changes; every other line keeps its ending byte-for-byte. Test: Task 8, `edit preserves untouched line endings in a mixed file`.
2. **A compound or disguised command starts with an always-allowed prefix** (`npm test; Remove-Item -Recurse x`, `git status | Out-File a.txt`, `npm test $(rm x)`, `` npm test `rm x` ``, `npm test > out.txt`): it must ask. Test: Task 10, `compound and disguised commands are never auto-allowed`.
3. **A path escapes the folder** by `..`, an absolute path, a different drive-letter case, or a junction pointing outside: it is treated as outside and asks, even for reads. Test: Task 8, `path guard catches escapes`.
4. **Esc during a command that spawned children** (`npm test` starting node workers): the whole process tree dies within 2 s, the turn ends, the screen stays usable. Test: Task 9, `abort kills the process tree`.
5. **The desktop app is open and writing the database while the terminal runs:** the host reads without "database is locked" errors. Test: Task 2, `reads succeed while another connection writes`.

---

### Task 0: Toolchain and baseline

Node and Rust are not installed on this machine at the time of writing (`node`, `npm`, `cargo` are not on PATH; `node_modules\.bin` is missing). Get the user's OK before installing anything.

- [ ] **Step 1:** With the user's approval, install Node 22 LTS and Rust stable (`x86_64-pc-windows-msvc`, with the MSVC build tools if missing). Chocolatey is present (`C:\ProgramData\chocolatey\bin`).
- [ ] **Step 2:** `npm ci` in `G:\ZeeChat`.
- [ ] **Step 3:** Run `npm test` and `cargo test --manifest-path src-tauri/Cargo.toml`. Expected: both pass (194 Vitest / 44 cargo per project memory, possibly more now). Record the counts in the task log; they are the regression baseline.
- [ ] **Step 4:** Create the feature branch `feat/terminal` from `v2.0.0`. No commit needed.

### Task 1: Packaging spike (throwaway)

Decides how the terminal program ships as one executable. Code lives outside the repo (the session scratchpad) and is deleted afterwards; only the decision is kept.

**Files:**
- Create (throwaway, outside the repo): `cli-spike/hello.tsx`
- Modify: this plan, "Packaging decision" line below

- [ ] **Step 1:** Write an Ink 6 app that renders a bordered box with a text input in the alternate screen, echoes Enter, exits on Ctrl+C, and spawns a child process (`cmd /c echo hi`) and shows its output.
- [ ] **Step 2:** Try, in order, stopping at the first that passes Step 3: (a) esbuild bundle → Node SEA (`node --experimental-sea-config`, `postject`); (b) `bun build --compile --target=bun-windows-x64`; (c) `node.exe` + bundle next to a tiny Rust launcher exe named `zeechat.exe` that execs node with the bundle and forwards exit code and Ctrl+C.
- [ ] **Step 3:** Pass criteria, checked by hand in **both** Windows PowerShell 5.1 (conhost) and Windows Terminal: renders correctly; typing works; Ctrl+C restores the normal screen and prompt; starts in under 1 s (measure with `Measure-Command`); the exe can be Authenticode-signed with the self-signed cert (`signtool sign` then `signtool verify /pa`) and still runs after signing.
- [ ] **Step 4:** Write the result here and commit the plan change:

  **Packaging decision:** option (a), esbuild → Node 22 SEA, passed first time; Bun and the Rust launcher were not tried. `zeechat.exe` is 87.8 MB (87.0 MB of it is node.exe v22.23.4; the SEA blob holding a 366 KB minified bundle with code cache is 0.6 MB). Startup, as `Measure-Command`, 5 runs each: `--version` (no render) 76–91 ms, `--once` (time to first frame: one Ink render, then exit) 103–110 ms, the same in PowerShell 5.1 under conhost and under Windows Terminal. Rendering, typing, Enter echo, the child process (`cmd /c echo hi`), and Ctrl+C restoring the normal screen and prompt all work in both terminals. esbuild: `bundle, platform=node, target=node22, format=cjs, jsx=automatic, minify, define process.env.NODE_ENV="production" and import.meta.url=undefined, external react-devtools-core`. SEA config: `{"main":"dist/bundle.cjs","output":"dist/sea-prep.blob","disableExperimentalSEAWarning":true,"useCodeCache":true}`. Then copy node.exe, `signtool remove /s`, `npx postject` (postject 1.0.0-alpha.6 as a devDependency: `npx postject zeechat.exe NODE_SEA_BLOB sea-prep.blob --sentinel-fuse NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2`), and sign. Signing works with `signtool sign /fd SHA256 /sha1 90B5A30DD690CB9EA272644B548290D8F39ADDEF` (the thumbprint in `tauri.signed-release.conf.json`). `/n "Zeeka Limited"` fails because the store holds two certificates with that subject. `verify /pa` finds the signature but stops at the untrusted self-signed root, as expected, and the signed exe still runs. Caveats for `cli/scripts/build.mjs`: (1) a Node 22 SEA main must be CommonJS, and esbuild cannot output top-level await in CJS, so an esbuild `onLoad` plugin must patch two places: replace `yoga-layout/dist/src/index.js` with a shim that exports `ready = loadYoga().then(m => { Yoga = wrapAssembly(m) })` and `export { Yoga as default }` (a live binding), and have the entry `await ready` before calling `render()`; in `ink/build/reconciler.js`, take out the dev-only `await import('./devtools.js')` and `await loadPackageJson()`. Make the plugin throw if a patch does not apply, so a later Ink upgrade fails loudly. (2) Yoga's WASM is base64 inside its JS, so it bundles in and no asset files ship. (3) Ink's `useInput` does not split a chunk of several keys, so text followed by `\r` in one chunk (a paste, or fast automated keys) is taken as text, not Enter. The real input component must split chunks on `\r`. (4) Everything must be in the bundle: a runtime `require` in a SEA main resolves only Node built-ins (use `node:` specifiers), so no native modules and no files required lazily at run time (verified: `require('./nope.js')` inside the SEA throws `ERR_UNKNOWN_BUILTIN_MODULE`). (5) `child_process.spawn` works from the SEA. In a SEA, `process.execPath` is `zeechat.exe` itself, so sibling exes (for example `zeechat-host.exe`) are found with `path.dirname(process.execPath)`. Verified with a `--whereami` spike build run from another working directory: it printed `execPath` = the exe's own path, then spawned `<dir>\sibling.exe --version`, which printed its version and exited with 0. (6) Ink 6 has no alternate-screen option: the app writes `\x1b[?1049h` and `\x1b[?1049l` itself. It must also leave the alternate screen and show the cursor (`\x1b[?25h`) on process `exit`, SIGINT, SIGBREAK and `uncaughtException`; the spike covered only the Ctrl+C path through Ink. Not verified: window resize, paste, and the first launch while SmartScreen, Defender or Mark-of-the-Web checks are pending.

### Task 2: Host core: protocol, data dir, read-only commands

**Files:**
- Modify: `src-tauri/Cargo.toml` (add `default-run = "zeechat"` under `[package]`; add `[[bin]] name = "zeechat-host" path = "src/bin/zeechat-host.rs"`)
- Modify: `src-tauri/src/lib.rs` (add `pub mod host;`, add `pub fn default_data_dir() -> PathBuf`)
- Modify: `src-tauri/src/db.rs` (`Db::open` sets `PRAGMA busy_timeout = 5000` if not already set)
- Create: `src-tauri/src/host/mod.rs`, `src-tauri/src/host/protocol.rs`, `src-tauri/src/host/dispatch.rs`
- Create: `src-tauri/src/bin/zeechat-host.rs`
- Test: `src-tauri/tests/host_protocol.rs`, `src-tauri/tests/host_db_concurrency.rs`

**Interfaces:**
- Produces (wire protocol, one JSON object per line, UTF-8):
  - client → host: `{"id": <u64>, "cmd": "<name>", "args": {…}}`
  - host → client reply: `{"id": <u64>, "ok": <value>}` or `{"id": <u64>, "error": {"kind": "...", "message": "..."}}` (the existing `AppError` serialisation)
  - host → client channel event: `{"channel": <u64>, "event": <HttpEvent>}`; a channel arg is sent as `{"__channel": <u64>}` in `args`
  - host → client app event: `{"event": "<name>", "payload": <value>}` (used for `mcp-exited`)
  - Unknown `cmd` → error kind `parse`, message `unknown command: <cmd>`.
- Produces (commands, same names and camelCase args as the Tauri commands): `list_providers`, `get_settings`, `get_secret`, `stream_request` (args `req`, `onEvent` channel), `cancel_request`, `mcp_start`, `mcp_list_tools`, `mcp_call_tool`, `mcp_stop`, `web_search`, `fetch_readable`, `log_line` (appends to `<data dir>\logs\cli.log` via `logs::append`), `app_data_dir`.
- Produces: `pub fn default_data_dir() -> PathBuf` = `ZEECHAT_DATA_DIR` (debug builds only, non-empty) else `%APPDATA%\com.zeechat.app`. The desktop's `data_dir(app)` is unchanged.
- Produces: `pub async fn host::serve<R: AsyncBufRead + Unpin, W: AsyncWrite + Unpin + Send>(input: R, output: W, data_dir: PathBuf) -> AppResult<()>`: runs until input EOF, then calls `McpState::stop_all()`.

- [ ] **Step 1: Write failing tests** in `host_protocol.rs`, driving `host::serve` over in-memory pipes with a temp data dir:
  - `unknown_command_errors`: `{"id":1,"cmd":"nope","args":{}}` → `{"id":1,"error":{"kind":"parse","message":"unknown command: nope"}}`
  - `write_commands_are_not_exposed`: each of `upsert_provider`, `set_settings`, `set_secret`, `delete_secret`, `create_conversation`, `append_message` → `unknown command`
  - `list_providers_reads_db`: seed a provider row through `Db` directly, then `list_providers` returns it
  - `stream_request_emits_channel_events`: start a local `tokio` TCP server returning `HTTP/1.1 200` with body `abc`; `stream_request` with `onEvent: {"__channel": 7}` yields `{"channel":7,"event":{"type":"status",…}}`, at least one `chunk`, then `done`, then the reply `{"id":…,"ok":null}`
  - `cancel_request_stops_stream`: server that never finishes; `cancel_request` → channel `error` with message `cancelled`
  - `eof_shuts_down`: closing input makes `serve` return `Ok(())`
- [ ] **Step 2:** In `host_db_concurrency.rs`, write `reads_succeed_while_another_connection_writes`: open `Db` twice on one temp file; one thread upserts providers in a 2 s loop inside transactions while the other calls `list_providers` 200 times; no error.
- [ ] **Step 3:** Run `cargo test --manifest-path src-tauri/Cargo.toml --test host_protocol --test host_db_concurrency`. Expected: compile failure (no `host` module).
- [ ] **Step 4:** Implement. `dispatch.rs` calls the existing plain functions (`Db` methods, `secrets::get`, `http::run_stream`, `McpState::start_with` with an exit callback that writes an app event, `search::search`, `fetch::fetch_page`). Requests are handled concurrently (spawn per request); output writes go through one `mpsc` writer task so lines never interleave. The binary (`zeechat-host.rs`) wires stdin/stdout to `serve`, opens the DB with plain `Db::open` (no message box, no `kb_cleanup_ephemeral`), and on a DB open failure writes `{"event":"fatal","payload":{"message":…}}` and exits 1. It must not log anything to stdout except protocol lines.
- [ ] **Step 5:** Run the two test files, then the full `cargo test`. Expected: all pass.
- [ ] **Step 6:** `cargo build --manifest-path src-tauri/Cargo.toml --bin zeechat-host` and pipe `{"id":1,"cmd":"app_data_dir","args":{}}` into it with `ZEECHAT_DATA_DIR` set to a scratch folder. Expected: `{"id":1,"ok":"<scratch folder>"}`.
- [ ] **Step 7:** Commit `feat(host): windowless backend over stdio`.

### Task 3: Host file search

**Files:**
- Modify: `src-tauri/Cargo.toml` (add `ignore`, `globset`, `grep-regex`, `grep-searcher`)
- Create: `src-tauri/src/host/search_fs.rs`; register in `dispatch.rs`
- Test: `src-tauri/tests/host_fs_search.rs`

**Interfaces:**
- Produces `fs_glob` args `{dir: string, pattern: string, limit: number}` → `{files: string[], truncated: bool}`: paths relative to `dir` with `/` separators, newest mtime first, respects `.gitignore`/`.ignore`, skips `.git`.
- Produces `fs_grep` args `{dir: string, pattern: string, include?: string, caseInsensitive?: bool, limit: number}` → `{matches: {file: string, line: number, text: string}[], truncated: bool}`: same walking rules, `text` capped at 500 chars, binary files skipped, invalid regex → error kind `parse`.

- [ ] **Step 1:** Write failing tests over a temp tree containing `.gitignore` (`dist/`), `dist/a.ts`, `src/a.ts`, `src/b.md`, a binary file, and a `.git/` dir: `glob_respects_gitignore` (`**/*.ts` → only `src/a.ts`), `glob_orders_newest_first`, `glob_truncates_at_limit`, `grep_finds_line_numbers`, `grep_include_filter`, `grep_case_insensitive`, `grep_skips_binary`, `grep_bad_regex_is_parse_error`.
- [ ] **Step 2:** Run; expected FAIL.
- [ ] **Step 3:** Implement with `ignore::WalkBuilder` (`hidden(false)`, `git_ignore(true)`, `require_git(false)`), `globset` for patterns, `grep-searcher` with `BinaryDetection::quit(0)`.
- [ ] **Step 4:** Run; expected PASS.
- [ ] **Step 5:** Commit `feat(host): gitignore-aware glob and grep`.

### Task 4: Host PATH editing

**Files:**
- Modify: `src-tauri/Cargo.toml` (add `winreg` under the windows target deps)
- Create: `src-tauri/src/host/path_env.rs`
- Modify: `src-tauri/src/bin/zeechat-host.rs` (handle `--add-to-path <dir>` / `--remove-from-path <dir>` before starting the protocol; exit 0 on success, 1 with a message on stderr otherwise)
- Test: `src-tauri/tests/host_path_env.rs`

**Interfaces:**
- Produces `pub fn add_to_path(key: &RegKey, dir: &str) -> io::Result<bool>` and `pub fn remove_from_path(key: &RegKey, dir: &str) -> io::Result<bool>` (true = changed). The binary passes `HKLM\SYSTEM\CurrentControlSet\Control\Session Manager\Environment` and then broadcasts `WM_SETTINGCHANGE` with `"Environment"` (`SendMessageTimeoutW`, `SMTO_ABORTIFHUNG`, 5000 ms).

- [ ] **Step 1:** Write failing tests against a scratch key `HKCU\Software\ZeeChatTest\<random>` (deleted in teardown; never the real PATH): `adds_once` (second add returns false, one entry), `case_insensitive_and_trailing_slash_match` (`C:\X\cli\` and `c:\x\CLI` are the same entry), `keeps_expand_sz` (value seeded as `REG_EXPAND_SZ` with `%SystemRoot%\x` stays `REG_EXPAND_SZ` and unexpanded), `preserves_long_path` (seed 4000 chars of entries; add + remove restores the exact original string), `remove_absent_is_noop`, `no_empty_segments` (no `;;` left after remove).
- [ ] **Step 2:** Run; expected FAIL.
- [ ] **Step 3:** Implement with `winreg` raw value read/write so the value type is preserved.
- [ ] **Step 4:** Run; expected PASS.
- [ ] **Step 5:** Commit `feat(host): safe machine PATH add/remove for the installer`.

### Task 5: Engine opt-ins for agent turns

**Files:**
- Modify: `src/engine/runner.ts` (RunnerDeps, `runCalls`, round loop, `prepare`)
- Modify: `src/engine/tools/types.ts` (`ToolContext`)
- Test: `src/engine/runner.agent.test.ts`

**Interfaces:**
- Produces on `RunnerDeps` (all optional; absent = current behaviour):
  - `maxToolRounds?: number` (replaces `MAX_TOOL_ROUNDS` in the loop, the final `finalize("budget", …)` and the limit notice text)
  - `maxToolRepairs?: number`
  - `maxStalledRounds?: number` (`0` disables the stalled finalization)
  - `serialToolCalls?: boolean` (run a round's calls one at a time in the model's order; the batch-duplicate and repeat-guard logic still applies)
  - `systemPrompt?: string` (when set, used instead of `buildSystemPrompt(...)`; `customInstructions`, `conv.systemPrompt` and `TOOL_GUIDANCE` are not added)
- Produces on `ToolContext`: `signal?: AbortSignal` and `callId?: string`. `runCalls` passes `{ settings, signal: deps.signal, callId: c.id }`.

- [ ] **Step 1:** Write failing tests with a scripted fake adapter (follow the patterns in `runner.test.ts` / `runner.failures.test.ts`):
  - `maxToolRounds allows more than 8 rounds` (model calls a tool 12 times then answers; with `maxToolRounds: 20` all 12 run and the answer is the final text)
  - `default still finalizes after 8 rounds` (same script, no option → today's behaviour)
  - `maxStalledRounds 0 never finalizes on empty results` (tool returns `""` five times, then the model answers)
  - `maxToolRepairs raises the repair cap`
  - `serialToolCalls runs calls in order without overlap` (two calls whose `run` records start/end timestamps around an awaited timer; with the option, the second starts after the first ends; without it they overlap)
  - `systemPrompt replaces the built prompt` (request `system` equals the given string exactly; with `settings.customInstructions` set it does not appear)
  - `tools receive the turn signal and call id`
- [ ] **Step 2:** Run `npx vitest run src/engine/runner.agent.test.ts`; expected FAIL.
- [ ] **Step 3:** Implement the options.
- [ ] **Step 4:** Run the new file, then `npm test`. Expected: all pass, baseline count + new tests.
- [ ] **Step 5:** Commit `feat(engine): opt-in agent parameters for runTurn`.

### Task 6: Engine: in-turn pruning and context-overflow retry

**Files:**
- Modify: `src/engine/context.ts` (new exported function)
- Modify: `src/engine/runner.ts` (`prepare`, request error handling)
- Test: `src/engine/context.prune.test.ts`, additions to `src/engine/runner.agent.test.ts`

**Interfaces:**
- Produces `export const PRUNED_TOOL_RESULT = "[output removed to save space; call the tool again if needed]"`.
- Produces `export function pruneTurnToolResults(history: Message[], opts: { budget: number; fixed: number; count?: TokenCounter }): { messages: Message[]; pruned: number; fits: boolean }`: only touches `tool` messages after the last user message, oldest first, replacing their text content with `PRUNED_TOOL_RESULT` until the total fits; never removes a message (pairing stays intact); never mutates the input.
- Produces `export const CONTEXT_OVERFLOW_RE = /context length|context window|maximum context|too many tokens|prompt is too long|reduce the length|input is too long/i`.
- Produces on `RunnerDeps`: `pruneToolResults?: boolean`. When set: (a) in `prepare`, after `fitToContext`, if `!fit.fits` call `pruneTurnToolResults`; if still not fitting, the turn ends with text `CONTEXT_FULL_MESSAGE`; (b) when a request fails with an error whose message matches `CONTEXT_OVERFLOW_RE`, prune the older half of the current turn's not-yet-pruned tool results and retry that request once; a second overflow ends the turn with `CONTEXT_FULL_MESSAGE`.
- Produces `export const CONTEXT_FULL_MESSAGE = "The context window is full. Type /new to continue in a fresh session."` (in `runner.ts`).

- [ ] **Step 1:** Write failing tests: `prunes oldest tool results first`, `never touches earlier turns`, `keeps every tool message (pairing intact)`, `does not mutate input`, `reports fits false when pruning everything is not enough`; runner: `pruneToolResults keeps a long turn going` (budget small enough that round 6 only fits after pruning; the request at round 6 contains `PRUNED_TOOL_RESULT`), `overflow error triggers one pruned retry`, `second overflow ends the turn with CONTEXT_FULL_MESSAGE`, `without the option the overflow error surfaces as today`.
- [ ] **Step 2:** Run; expected FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run the new tests, then `npm test`. Expected: all pass.
- [ ] **Step 5:** Commit `feat(engine): prune tool output inside a turn when the context is full`.

### Task 7: CLI scaffold, host client and Tauri shim

**Files:**
- Modify: `package.json` (deps: `ink`, `ink-text-input` or equivalent, `diff`; devDeps: `esbuild`, `ink-testing-library`; scripts: `"cli": "node cli/scripts/dev.mjs"`, `"build:cli": "node cli/scripts/build.mjs"`, `"test:cli": "vitest run --config cli/vitest.config.ts"`; add the cli tests to `npm test` via `vitest.config.ts` projects or the new script — `npm test` must run them)
- Create: `cli/tsconfig.json`, `cli/vitest.config.ts`, `cli/scripts/build.mjs` (esbuild; alias `@tauri-apps/api/core` → `cli/src/shim/core.ts`, `@tauri-apps/api/event` → `cli/src/shim/event.ts`; define `__ZEECHAT_VERSION__` from `package.json`; then the packaging step chosen in Task 1, output `cli/dist/zeechat.exe`), `cli/scripts/dev.mjs` (bundle then run with Node; uses `ZEECHAT_HOST` or `src-tauri/target/debug/zeechat-host.exe`)
- Create: `cli/src/host/client.ts`, `cli/src/shim/core.ts`, `cli/src/shim/event.ts`
- Modify: `tsconfig.json` if needed so `npm run typecheck` covers `cli/`
- Test: `cli/src/host/client.test.ts`, `cli/src/shim/core.test.ts` (with `cli/src/host/fakeHost.ts`)

**Interfaces:**
- Produces `class HostClient { static start(exePath: string, env?: NodeJS.ProcessEnv): HostClient; invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T>; openChannel(onEvent: (e: unknown) => void): number; closeChannel(id: number): void; on(event: string, fn: (payload: unknown) => void): () => void; stop(): Promise<void> }`. Errors reject with the `{kind, message}` object (so `toAppError` in `ipc.ts` maps them). If the host process exits unexpectedly, every pending call rejects with `{kind: "io", message: "ZeeChat backend stopped: <reason>"}` and a `fatal` handler fires.
- Produces `export function setHost(client: HostClient): void` (in `shim/core.ts`) and shim exports matching what the engine imports: `invoke`, `Channel` (class with `onmessage`; serialised into args as `{"__channel": id}`), and `listen` in `shim/event.ts` (returns a `Promise<() => void>`).
- Produces `export function hostExePath(): string`: `ZEECHAT_HOST` env if set, else `zeechat-host.exe` beside `process.execPath`.

- [ ] **Step 1:** Write failing tests against `fakeHost.ts` (an in-process stream pair speaking the Task 2 protocol): `invoke resolves ok`, `invoke rejects with kind and message`, `Channel in args is replaced and receives events in order`, `listen receives app events and unlisten stops them`, `host exit rejects pending calls`, `engine streamRequest works through the shim` (import `streamRequest` from `src/engine/http.ts` with the alias in `cli/vitest.config.ts`; fake host emits status/chunk/done; body text equals the chunks).
- [ ] **Step 2:** Run `npm run test:cli`; expected FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run `npm run test:cli` and `npm run typecheck`; expected PASS.
- [ ] **Step 5:** Commit `feat(cli): host client and Tauri shim`.

### Task 8: File tools and path guard

**Files:**
- Create: `cli/src/tools/paths.ts`, `cli/src/tools/textfile.ts`, `cli/src/tools/read.ts`, `cli/src/tools/list.ts`, `cli/src/tools/glob.ts`, `cli/src/tools/grep.ts`, `cli/src/tools/edit.ts`, `cli/src/tools/write.ts`
- Test: `cli/src/tools/paths.test.ts`, `cli/src/tools/textfile.test.ts`, `cli/src/tools/files.test.ts`

**Interfaces:**
- Consumes: `HostClient.invoke("fs_glob" | "fs_grep", …)` (Task 3 shapes); `Tool`, `ToolContext` from `src/engine/tools/types.ts`; `Permissions` from Task 10 (inject an interface so this task tests with a fake).
- Produces `export async function resolvePath(root: string, p: string): Promise<{ abs: string; inside: boolean }>`: resolves relative to `root`, follows symlinks/junctions via `fs.realpath` of the nearest existing ancestor, compares case-insensitively.
- Produces `export interface TextFile { text: string; eol: "\n" | "\r\n"; bom: boolean }`, `readTextFile(abs: string): Promise<TextFile>` (throws `Error("binary file")` if a NUL byte is in the first 8 KB, `Error("unsupported encoding (UTF-16)")` on a UTF-16 BOM), `writeTextFile(abs: string, text: string, opts: { bom: boolean }): Promise<void>` (creates parent dirs).
- Produces `export function createFileTools(deps: { root: string; host: HostClient; permissions: PermissionGate }): Tool[]` with tool names `read`, `list`, `glob`, `grep`, `edit`, `write`.
  - `read {path, offset?, limit?}`: 1-based line numbers as `<n>\t<line>`, default 2000 lines, lines over 2000 chars cut, output capped at 256 KB, footer `(showing lines a–b of N)` when partial.
  - `edit {path, old_string, new_string, replace_all?}`: exact match first; if none, retry with `old_string`'s `\n` turned into `\r\n`; replacement uses the EOL style of the matched text; error if 0 matches (`Error: old_string not found`) or more than one without `replace_all` (`Error: old_string matches N places; add context or set replace_all`). Asks permission with a unified diff before writing. Returns a short summary `+a −b lines`.
  - `write {path, content}`: existing file keeps its dominant EOL and BOM; new files use LF without BOM. Asks permission with the diff (or full content for a new file).
  - All six return `Error: …` strings rather than throwing for user-facing failures. Outside-the-folder paths call `permissions.ask` even for `read`/`list`/`glob`/`grep`.

- [ ] **Step 1:** Write failing tests in temp folders:
  - `path guard catches escapes`: `..\x`, `C:\Windows\win.ini`, root with different drive-letter case (inside), a junction (`mklink /J`, via `fs.symlink(target, link, "junction")`) inside root pointing outside → `inside: false`
  - `edit preserves untouched line endings in a mixed file`: file bytes `a\r\nb\nc\r\nd\n`, edit `b`→`B`; result bytes exactly `a\r\nB\nc\r\nd\n`
  - `edit matches LF old_string against a CRLF file`
  - `edit rejects ambiguous match`, `edit replace_all`, `edit missing string`
  - `write keeps BOM and CRLF of an existing file`, `write new file uses LF`
  - `read refuses binary`, `read refuses UTF-16`, `read offset/limit and footer`
  - `denied edit leaves the file untouched and returns the denial text`
- [ ] **Step 2:** Run; expected FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run; expected PASS.
- [ ] **Step 5:** Commit `feat(cli): file tools with path guard and line-ending preservation`.

### Task 9: Shell tool

**Files:**
- Create: `cli/src/tools/shell.ts`
- Test: `cli/src/tools/shell.test.ts`

**Interfaces:**
- Produces `export async function detectShell(): Promise<{ exe: string; name: "PowerShell 7" | "Windows PowerShell 5.1" }>`.
- Produces `export function createShellTool(deps: { root: string; shell: { exe: string }; permissions: PermissionGate }): Tool` named `shell`, args `{command: string, timeout_ms?: number, description?: string}`.
  - Runs `<exe> -NoLogo -NoProfile -NonInteractive -Command "[Console]::OutputEncoding=[Text.Encoding]::UTF8; <command>"` with `cwd = root`, stdin closed.
  - Timeout default 120000 ms, max 600000; on timeout or `ctx.signal` abort: `taskkill /PID <pid> /T /F`.
  - Result always non-empty: first line `Exit code: <n>` (or `Timed out after <s> s` / `Stopped by the user`), then combined stdout+stderr; over 30000 chars keeps the first and last 15000 with `\n[… <n> characters omitted …]\n` between.
  - Asks `permissions.askShell(command)` before running; denial returns the denial text without running.

- [ ] **Step 1:** Write failing tests (real `powershell.exe`): `returns exit code and output`, `nonzero exit code`, `silent success is non-empty`, `elides long output keeping head and tail`, `timeout kills`, `abort kills the process tree` (command starts `powershell -Command Start-Sleep 60` as a child; after abort, neither pid is alive within 2 s; check with `process.kill(pid, 0)`), `denied command does not run` (command would create a file; file absent).
- [ ] **Step 2:** Run; expected FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run; expected PASS.
- [ ] **Step 5:** Commit `feat(cli): PowerShell tool with timeout and tree kill`.

### Task 10: Permissions

**Files:**
- Create: `cli/src/permissions/match.ts`, `cli/src/permissions/store.ts`, `cli/src/permissions/gate.ts`
- Test: `cli/src/permissions/match.test.ts`, `cli/src/permissions/store.test.ts`, `cli/src/permissions/gate.test.ts`

**Interfaces:**
- Produces `export function splitCommand(cmd: string): string[] | null`: splits on `;`, `&&`, `||`, `|` and newlines outside quotes; returns `null` (cannot be auto-allowed) when the command contains a backtick, `$(`, `@(`, `{`/`}` script blocks, `>`/`>>`/`<` redirection, `&` call operator at the start of a part, or unbalanced quotes.
- Produces `export function suggestRule(part: string): string`: first word, plus the second word when it matches `/^[a-z][\w-]*$/i` (`npm test`, `git status`, `ls`).
- Produces `export function isAllowed(cmd: string, rules: string[]): boolean`: true only if `splitCommand` returns parts and every part equals a rule or starts with rule + space (case-insensitive on the first word).
- Produces `class PermissionStore { constructor(file: string); load(): Promise<void>; rules(folder: string): string[]; addRules(folder: string, rules: string[]): Promise<void> }` over `<data dir>\cli\permissions.json` shaped `{ "<lower-case abs folder>": { "shell": string[] } }`; a corrupt file is renamed to `permissions.json.bad` and treated as empty.
- Produces `export type Decision = { kind: "allow" } | { kind: "deny"; reason?: string }` and `interface PermissionGate { askEdit(path: string, diff: string): Promise<Decision>; askShell(command: string): Promise<Decision>; askOutside(tool: string, path: string): Promise<Decision>; askMcp(tool: string, args: unknown): Promise<Decision> }`.
- Produces `class Gate implements PermissionGate { constructor(folder: string, store: PermissionStore, prompt: (req: PromptRequest) => Promise<PromptAnswer>) }` where `PromptRequest = { kind: "edit" | "shell" | "outside" | "mcp"; title: string; detail: string; options: PromptOption[] }` and `PromptAnswer = { option: "once" | "session" | "always" | "deny"; reason?: string }`. Edit options: once / session (all edits this session) / deny. Shell: once / always (stores `suggestRule` of each part; only offered when `splitCommand` is not null) / deny. MCP: once / session (that tool) / deny. Outside: once / deny. Prompts are serialised (a second ask waits for the first). Denial text returned to the model: `The user declined this action.` plus ` Reason: <reason>` when given.

- [ ] **Step 1:** Write failing tests:
  - `compound and disguised commands are never auto-allowed` with rules `["npm test", "git status"]`: `npm test; Remove-Item -Recurse x`, `git status | Out-File a.txt`, `npm test $(rm x)`, `` npm test `rm x` ``, `npm test > out.txt`, `& rm x` → all false
  - `allowed compound`: `git status && npm test` → true; `npm test -- --watch=false` → true; `npm testing` → false
  - `quotes protect separators`: `git commit -m "a; b"` splits into one part
  - `suggestRule`: `npm test -- x` → `npm test`; `ls -la` → `ls`; `.\build.ps1 -x` → `.\build.ps1`
  - store: `persists per folder`, `corrupt file is moved aside`
  - gate: `session edit approval skips later edit prompts`, `always shell rule is stored and reused`, `outside always prompts`, `prompts are serialised`, `deny reason reaches the model text`
- [ ] **Step 2:** Run; expected FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run; expected PASS.
- [ ] **Step 5:** Commit `feat(cli): permission gate, command matcher and per-folder rules`.

### Task 11: Read-only config, model choice and the agent session

**Files:**
- Create: `cli/src/config/load.ts`, `cli/src/config/state.ts`, `cli/src/config/model.ts`
- Create: `cli/src/agent/systemPrompt.ts`, `cli/src/agent/session.ts`, `cli/src/agent/mcp.ts`
- Test: `cli/src/config/load.test.ts`, `cli/src/config/model.test.ts`, `cli/src/agent/session.test.ts`, `cli/src/agent/systemPrompt.test.ts`

**Interfaces:**
- Consumes: `db.listProviders`, `db.getSettings`, `secrets.get` from `src/engine/ipc.ts` (through the shim); `normalizeSettings` (`settingsDefaults.ts`); `getAdapter` (`providers/index.ts`); `runTurn` + Task 5/6 options; `startMcpServer`/`stopMcpServer` (`tools/mcp.ts`); `isOllamaCloud`, `isLocalProvider`; `contextLimitFor`; `BUILTIN_TOOLS` filtered by `settings.tools`.
- Produces `export interface LoadedConfig { settings: Settings; providers: Array<{ cfg: ProviderConfig; apiKey?: string }> }` and `loadConfig(): Promise<LoadedConfig>`: enabled providers only; key from `provider:<id>`; header values from `provider-headers:<id>` (JSON) merged into `cfg.headers`; **no writes of any kind**. Must not import from `src/stores/` or `src/ui/`.
- Produces `class CliState` over `<data dir>\cli\state.json` with `lastModel?: { providerId: string; modelId: string }`.
- Produces `export function pickModel(cfg: LoadedConfig, state: CliState, flag?: string): { providerId: string; modelId: string } | undefined`: order `--model <provider name or id>/<model id>` → `state.lastModel` (if still present) → `settings.defaultProviderId/defaultModelId` → first enabled model. Provider names match case-insensitively.
- Produces `export function agentConvParams(p: ProviderConfig, modelId: string, settings: Settings): GenParams | undefined`: for Ollama Cloud with a known `contextLength`, `{ numCtx: contextLength }`; otherwise `undefined` (desktop window kept).
- Produces `export function smallContextWarning(limit: number | undefined, local: boolean): string | undefined`: when `local && limit !== undefined && limit < 16384`: `"This model's context window is <n> tokens, which is small for agent work. Raise it in ZeeChat → Settings → Models."` (builder: confirm the exact desktop menu path and use it).
- Produces `export function buildAgentSystemPrompt(env: { folder: string; shellName: string; isGitRepo: boolean; date: string; os: string }): string`: coding-agent instructions (be concise; read before editing; use `edit` for changes; run tests after changes; never invent file contents; explain what you changed), plus the environment lines. Written once per session so it stays byte-stable.
- Produces `class AgentSession { constructor(opts: { folder: string; config: LoadedConfig; host: HostClient; gate: PermissionGate; shell: { exe: string; name: string }; model: { providerId: string; modelId: string }; dataDir: string }); readonly id: string; messages: Message[]; send(text: string, ui: SessionUi): Promise<void>; stop(): void; setModel(m: { providerId: string; modelId: string }): void; dispose(): Promise<void> }` where `SessionUi = { onAssistant(m: Message): void; onToolMessage(m: Message): void; onLive?(l: LiveState): void; onNotice(text: string): void }`. `send` calls `runTurn` with `systemPrompt`, `maxToolRounds: 200`, `maxToolRepairs: 5`, `maxStalledRounds: 0`, `serialToolCalls: true`, `pruneToolResults: true`, `conv.params` from `agentConvParams`, tools = file tools + shell + enabled built-ins (`web_search`, `fetch_url`, `calculator`, `get_current_datetime` per settings) + MCP tools wrapped so `run` first calls `gate.askMcp`. `persist` writes the whole session to `<data dir>\cli\sessions\<sha1(lower-case folder) first 12 hex>\<id>.json` (`{ id, folder, createdAt, updatedAt, providerId, modelId, messages }`), atomically (write temp, rename). Summarisation of earlier turns uses `summarizeMessages` with the same provider. If the model has `tools: false`, `send` emits a notice: `"<model> can't use tools, so it can chat but not read or change files. Pick another model with /model."`
- Produces `startMcp(config: LoadedConfig): Promise<{ tools: Tool[]; errors: string[] }>`: starts the desktop's enabled MCP servers with env from `mcp-env:<id>` (mirror the read path in `src/stores/mcp.ts` lines 30–60, without its migration write); a server that fails is reported, not fatal.

- [ ] **Step 1:** Write failing tests using the fake host from Task 7 and a scripted adapter:
  - load: `reads providers, keys and header values without writing` (fake host records every command; none outside the read list), `skips disabled providers`
  - model: each step of the preference order; `--model` with an unknown name returns undefined
  - `agentConvParams` for an Ollama Cloud cfg vs local Ollama
  - `smallContextWarning` at 8192 local, 8192 hosted, 32768 local
  - session: `send runs a turn with agent options` (capture `RunnerDeps` via an injectable `runTurn`), `session file written atomically and readable`, `mcp tool asks before running`, `tools:false model emits notice`
  - system prompt: contains folder, shell name, and is identical across two calls with the same env
- [ ] **Step 2:** Run; expected FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run `npm run test:cli` and `npm test`; expected PASS.
- [ ] **Step 5:** Commit `feat(cli): read-only config, model choice and agent session`.

### Task 12: Terminal UI

**Files:**
- Create: `cli/src/main.tsx` (entry: args, TTY check, alt screen, host start, render, cleanup)
- Create: `cli/src/ui/App.tsx`, `cli/src/ui/Transcript.tsx`, `cli/src/ui/ToolLine.tsx`, `cli/src/ui/Diff.tsx`, `cli/src/ui/Markdown.tsx`, `cli/src/ui/Input.tsx`, `cli/src/ui/PermissionPrompt.tsx`, `cli/src/ui/ModelPicker.tsx`, `cli/src/ui/Footer.tsx`, `cli/src/ui/theme.ts`
- Create: `cli/src/args.ts`
- Test: `cli/src/args.test.ts`, `cli/src/ui/*.test.tsx` (with `ink-testing-library`)

**Interfaces:**
- Consumes: `AgentSession`, `Gate` (its `prompt` callback is implemented by `PermissionPrompt`), `pickModel`, `loadConfig`, `startMcp`, `detectShell`, `HostClient`.
- Produces `export function parseArgs(argv: string[]): { kind: "run"; model?: string } | { kind: "version" } | { kind: "help" } | { kind: "error"; message: string }`.
- Screen per the spec's sketch: header (`ZeeChat`, folder, model), transcript, input box, footer (`Enter send · Esc stop · /help` left; context usage right: `<p>% context used` when the limit is known, else `<n>k tokens`). Accent `#FF1744` only on the brand word, the prompt marker and permission prompt border (`theme.ts`).
- Behaviour fixed by the spec: Enter sends; Ctrl+J or a trailing `\` adds a newline; pasted multi-line text never sends early; Esc stops the turn; Ctrl+C twice within 2 s quits (first press shows `Press Ctrl+C again to exit`); PgUp/PgDn and mouse wheel scroll; transcript follows the bottom while streaming unless the user scrolled up; thinking shown as one collapsed `Thinking…` line (expand with Tab while focused); tool calls one line each (`● <tool> <target> <short result>`), edits expandable to a coloured diff; `/model`, `/new`, `/help`, `/exit`; permission prompts replace the input until answered.
- Startup order: parse args → if `!process.stdin.isTTY || !process.stdout.isTTY` print `zeechat needs an interactive terminal.` to stderr, exit 2 → start host (failure: print the reason and `Reinstall ZeeChat if this keeps happening.`, exit 1) → `loadConfig` → no usable model: print `No models found. Open the ZeeChat app and add a provider first.`, exit 1 → enter alt screen and render. Exit (any path, including uncaught errors and SIGINT/SIGBREAK): leave alt screen, show cursor, stop MCP servers, stop host.

- [ ] **Step 1:** Write failing tests: `parseArgs` cases (`--model a/b`, `--version`, `-v`, `--help`, unknown flag → error); `ToolLine` renders `● edit src/a.ts +3 −1`; `Diff` colours added/removed lines; `Input`: Enter sends, Ctrl+J adds newline, multi-line paste does not send; `Footer` shows percent vs tokens; `PermissionPrompt` lists the right options for shell with/without `always`; `App`: Esc calls `session.stop()`, `/new` resets the transcript, Ctrl+C twice exits.
- [ ] **Step 2:** Run; expected FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run `npm run test:cli`; expected PASS.
- [ ] **Step 5:** Manual check with `npm run cli` against the mock server (see Task 14 setup) in PowerShell 5.1 and Windows Terminal: layout, scrolling, a permission prompt, Esc, Ctrl+C restores the terminal. Note anything off in the task log and fix it.
- [ ] **Step 6:** Commit `feat(cli): full-screen terminal UI`.

### Task 13: Packaging, installer and release

**Files:**
- Modify: `cli/scripts/build.mjs` (final packaging per Task 1 decision)
- Modify: `src-tauri/tauri.conf.json` (`build.beforeBuildCommand` → `npm run build && npm run build:cli && cargo build --release --manifest-path src-tauri/Cargo.toml --bin zeechat-host`; `bundle.resources` maps `../cli/dist/zeechat.exe` → `cli/zeechat.exe` and the host release exe → `cli/zeechat-host.exe`; plus any runtime files the Task 1 option needs)
- Modify: `src-tauri/tauri.signed-release.conf.json` (`build.beforeBundleCommand` signs both new executables with the same signtool settings the bundler uses)
- Modify: `src-tauri/installer/hooks.nsh` (new `NSIS_HOOK_POSTINSTALL`: `ExecWait '"$INSTDIR\cli\zeechat-host.exe" --add-to-path "$INSTDIR\cli"'`; existing `NSIS_HOOK_POSTUNINSTALL` gains the matching `--remove-from-path` call, run **before** files are removed, so use `NSIS_HOOK_PREUNINSTALL` for it, and skip it when `$UpdateMode = 1`)
- Create: `src-tauri/installer/path.wxs` (WiX fragment: `Environment` element `Name="PATH" Action="set" Part="last" System="yes" Permanent="no" Value="[INSTALLDIR]cli"`) and reference it from `bundle.windows.wix.fragmentPaths` + `componentRefs`
- Modify: `scripts/release/build-signed-windows.ps1`, `scripts/release/verify-windows-signatures.ps1` (verify `cli\zeechat.exe` and `cli\zeechat-host.exe` loose and inside both installers)
- Modify: `cli/src/main.tsx` / `args.ts` (`--version` prints the `package.json` version)

- [ ] **Step 1:** `npm run build:cli` and run `cli\dist\zeechat.exe --version`. Expected: `2.0.17` (or the current version).
- [ ] **Step 2:** Build the NSIS installer unsigned (`npx tauri build --bundles nsis`). Install into a VM or this machine only with the user's OK; otherwise test the hooks with a minimal harness `.nsi` per project memory (RequestExecutionLevel user, against a scratch registry key via a debug-only `--path-key` flag on the host).
- [ ] **Step 3:** Verify after install: a **new** PowerShell window resolves `Get-Command zeechat` to `<install dir>\cli\zeechat.exe`; machine PATH has exactly one new entry; the Start-menu shortcut still opens the desktop app. After uninstall: the entry is gone and the rest of PATH is byte-identical to before (save it with `reg query` first).
- [ ] **Step 4:** Build the MSI and repeat Step 3. If the WiX fragment cannot be made to work, remove it and add the release-notes line from the spec instead.
- [ ] **Step 5:** `npm run release:windows` then `npm run release:windows:verify` with the user present (signing uses their certificate). Expected: all signatures verify, including both new executables.
- [ ] **Step 6:** Commit `build: ship zeechat terminal command with the installers`.

### Task 14: End-to-end smoke and docs

**Files:**
- Modify: `scripts/dev/mock-openai.mjs` (when tools named `read`/`edit`/`shell` are offered and the last user message contains `agent-smoke`: round 1 calls `read {path:"hello.txt"}`, round 2 calls `edit` replacing `world` with `ZeeChat`, round 3 calls `shell {command:"Get-Content hello.txt"}`, round 4 answers `Done.`)
- Create: `scripts/dev/cli-smoke.ps1` (creates scratch data dir + scratch folder with `hello.txt` = `hello world`; seeds a provider row pointing at `http://127.0.0.1:8089/v1` through a debug host; prints the command to run)
- Modify: `README.md` (short "Use ZeeChat in the terminal" section: `zeechat` in any folder, permissions, `/model`, `/new`, needs a provider set up in the app)

- [ ] **Step 1:** Run the mock server and `scripts/dev/cli-smoke.ps1`, then `npm run cli` in the scratch folder with `ZEECHAT_DATA_DIR` set. Type `agent-smoke`, approve the edit and the command. Expected: `hello.txt` contains `hello ZeeChat`; the transcript shows read, edit (with diff), shell (`Exit code: 0`, `hello ZeeChat`) and `Done.`; a session file exists under `<scratch data>\cli\sessions\`.
- [ ] **Step 2:** Repeat and deny the edit. Expected: file unchanged; model receives the denial text.
- [ ] **Step 3:** Run the full suites: `npm test`, `npm run typecheck`, `cargo test --manifest-path src-tauri/Cargo.toml`. Expected: all pass; counts ≥ Task 0 baseline plus new tests.
- [ ] **Step 4:** Launch the desktop app (`npm run tauri dev` with the same `ZEECHAT_DATA_DIR`) and confirm it still opens, lists the seeded provider and chats normally against the mock. Kill the Vite dev server on port 1420 afterwards.
- [ ] **Step 5:** Commit `test: terminal agent smoke script; docs: terminal usage`.
- [ ] **Step 6:** Hand over to the user for a real-model test with a hosted provider (their keys); llama-swap testing only by the user.
