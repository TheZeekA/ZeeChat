# ZeeChat in the terminal, round 2 phase 3: Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Sub-agents (`task` tool, built-in `explore` and `general`, `@agent` mentions), code intelligence through installed language servers (diagnostics after edits, definition/references/hover/symbols tools, `/lsp`), and formatters after edits.

**Architecture:** All in `cli/`. A sub-agent is a child `AgentSession` that borrows its parent's gate, recorder and abort signal for the length of one `task` call (tool calls run one at a time, so the parent is paused). The LSP client is a small JSON-RPC-over-stdio client in `cli/src/lsp/`; a server manager starts servers lazily per language and root. Edit/write get one post-write hook that runs the matching formatter, then waits for diagnostics, and appends notes to the tool result.

**Tech Stack:** TypeScript, Ink 6 / React, Vitest, zod, Node 22 SEA. No new runtime dependencies (JSON-RPC framing written here).

**Spec:** `docs/superpowers/specs/2026-11-11-zeechat-terminal-round2-design.md` — sections "Sub-agents (`task` tool)", "Code intelligence (language servers)", "Formatters", "The screen" (tool lines `✓ tsc` / `2 errors`, the `◆ explore …` block), "Testing", "Build order" item 3. Phases 1–2 and the 2.2.x work are merged (`feat/app` f61437e).

## Global Constraints

- Desktop app unchanged: no change under `src/` (engine) or `src-tauri/` except opt-in exports the CLI needs.
- Windows only. No new runtime dependencies; everything bundles into the SEA.
- Every child process is started by an absolute path (ruling R19). Programs found as `.cmd`/`.bat` (npm shims) run through `%SystemRoot%\System32\cmd.exe /d /s /c` with each argument double-quoted; refuse an argument containing `"`, `%`, `!` or a control character.
- **Trust:** language servers and formatters run only in a folder the user trusted (first-visit or full trust) and not under "safe settings" — servers execute project code (tsconfig plugins, build scripts, proc macros). Project-local programs (`node_modules\.bin`) are used only then too. Project `lsp`/`formatter` entries with a `command` are already risky trust parts.
- Never open the real `%APPDATA%\com.zeechat.app` in tests; never contact the network; tests use fake servers/spawners.
- Secrets: nothing from settings `{env:}`/`{file:}` or provider keys reaches a notice, tool result, session file or log unmasked.
- Sub-agents: depth 1 (sub-agents never get `task`); their final reply is returned capped at **8 KB**; `explore` is read-only and uses `small_model` when set; `general` has build's tools (minus `task`).
- Transcript block text: `◆ <agent>  <description>  · <n> tools · <s>s`, collapsed by default.
- Diagnostics: after `edit`/`write`, wait up to **3 s**; append errors and warnings, **max 20, errors first**, as `Diagnostics: src/a.ts:12:5 error TS2322: <message>`; relative paths, 1-based lines.
- LSP restart limit: **3** restarts after a crash, then failed with one notice. Servers stopped on exit.
- The tool list is fixed when a session starts: LSP tools are offered when at least one language server is found at session start; `/config reload` applies from the next `/new`.
- Formatters: `$FILE` → absolute path, cwd = folder, **10 s** timeout, note `Formatted with <name>`; failure is a note, not an error; none on by default.
- Edit with the Edit tool (mixed LF/CRLF); `npm test`, `npm run typecheck`, `npm run build:cli` before each commit; commit trailer `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review Focus

1. A sub-agent asks for permission while the parent's agent is plan or a custom agent with rules: the prompt is labelled with the sub-agent, the sub-agent's own rules apply (deny still wins everywhere), and the parent's rules come back intact afterwards — even if the sub-agent throws or is stopped. (Task 1 test.)
2. Esc during a sub-agent: the child request, its running tool and any open prompt stop, the parent turn ends as stopped, and nothing keeps running. (Task 3 test.)
3. A language server that isn't installed, hangs on `initialize`, crashes repeatedly, or writes garbage to stdout: edits still succeed, the tool result notes nothing or a short failure note, the screen doesn't break, and after 3 restarts `/lsp` shows "failed". (Task 6/8 tests.)
4. A formatter that hangs, fails, rewrites the file to something else or is a `.cmd` shim, in a path with spaces or `&`: the edit stays successful, undo still restores the original, and the hand-edit check doesn't misfire on the formatted file. (Task 10 test.)
5. An untrusted folder (or safe settings) that ships a `node_modules\.bin\typescript-language-server.cmd` or a formatter: nothing is started, LSP tools aren't offered, and `/lsp` says why. (Task 7/10 tests.)

---

### Task 1: Gate scoping for sub-agents

**Files:** Modify `cli/src/permissions/gate.ts`, `cli/src/permissions/types.ts`, `cli/src/ui/PermissionPrompt.tsx` (+ tests).

**Interfaces — Produces:**
- `Gate.scoped<T>(scope: { layer?: RuleLayer; label: string }, fn: () => Promise<T>): Promise<T>` — while `fn` runs, the agent layer is `scope.layer` and every prompt carries `from: scope.label`; restores the previous agent layer and label in `finally` (throw, stop). Not re-entrant: a nested call throws `Error("sub-agents can't start sub-agents")`.
- `PromptRequest.from?: string`; the prompt shows `explore wants to: <title>` (the `from` part in the accent role).
- Session approvals given in a scoped prompt are shared with the parent session (same gate) — state this in a comment.

- [ ] **Step 1: Failing tests:** `"scoped applies the sub-agent's layer and restores the parent's"`; `"a deny in the parent's global rules still wins inside the scope"`; `"restores after the inner function throws or is aborted"`; `"prompts inside carry from and the prompt renders the label"`; `"nested scoped throws"`.
- [ ] **Step 2:** Run — FAIL. **Step 3: Implement.** **Step 4:** Run — PASS. **Step 5: Commit** `feat(cli): gate scope for sub-agents`.

### Task 2: Child sessions and the built-in sub-agents

**Files:** Modify `cli/src/agent/session.ts`, `cli/src/agents/registry.ts`, `cli/src/agents/prompts.ts` (+ tests).

**Interfaces:**
- Consumes: Task 1 `Gate.scoped`.
- Produces:
  - `AgentSessionOptions.child?: { label: string; signal: AbortSignal; recorder?: SnapshotRecorder; onEvent?(e: ChildEvent): void }` — a child session: does not take gate ownership or reset session approvals, never saves its own file, no title, no snapshot pruning, no `beginTurn` (it writes into the parent's current turn through the shared recorder), no `task` tool, stops when `signal` aborts.
  - `type ChildEvent = { kind: "assistant"; message: Message } | { kind: "tool"; message: Message }` (forwarded from the child's SessionUi).
  - `AgentSession.runOnce(prompt: string): Promise<{ text: string; messages: Message[]; tools: number }>` for children: one turn, returns the final assistant text.
  - Built-ins `explore` (mode `subagent`, `readOnly: true`, `smallModel: true` = use `small_model` when set, prompt `EXPLORE_PROMPT`: find things fast, cite paths and lines, don't change anything) and `general` (mode `subagent`, build's tools, prompt `GENERAL_PROMPT`: do the delegated job completely, then report what was done and what's left). `AgentDef.smallModel?: boolean`.
- [ ] **Step 1: Failing tests:** child doesn't reset the parent's session approvals; child has no `task` tool and `explore` has no edit/write and only plan's read-only shell; `explore` uses `small_model`; child writes are recorded in the parent's current turn (undo of that turn restores them); child abort stops its request; child never writes a session file.
- [ ] **Step 2:** FAIL. **Step 3: Implement.** **Step 4:** PASS. **Step 5: Commit** `feat(cli): child sessions and the explore and general sub-agents`.

### Task 3: The `task` tool

**Files:** Create `cli/src/agents/task.ts` (+ test); modify `cli/src/agent/session.ts`, `cli/src/sessions/store.ts`.

**Interfaces:**
- Consumes: Tasks 1–2.
- Produces:
  - Tool `task` with parameters `{ agent: string (enum of sub-agent names: mode subagent|all, excluding build/plan), description: string (≤ 80 chars, shown in the block), prompt: string }`; description lists each sub-agent's name and description. Offered to primary agents only (not to children, not to plan — plan may use `explore` only: offer `task` to plan with the enum limited to read-only sub-agents).
  - Runs a child session inside `gate.scoped({ layer: agentLayer(sub), label: sub.name }, …)` with the parent's abort signal; returns the child's final text capped at 8 KB (`…[truncated]`), or `Error: <masked message>`.
  - `StoredSession.subagents?: Record<string /* tool call id */, { agent: string; description: string; messages: Message[]; tools: number; ms: number }>`; saved with the parent; restored on resume.
- [ ] **Step 1: Failing tests:** the tool returns the child's final text; 8 KB cap; unknown agent → error text listing the names; Esc during the child (parent `stop()`) ends both and the parent turn is stopped (Review Focus 2); two `task` calls in one round run one after the other; the record is saved and restored on resume; plan's `task` enum only has read-only sub-agents.
- [ ] **Step 2:** FAIL. **Step 3: Implement.** **Step 4:** PASS. **Step 5: Commit** `feat(cli): the task tool runs sub-agents`.

### Task 4: Sub-agent block on screen

**Files:** Modify `cli/src/ui/ToolLine.tsx`, `cli/src/ui/Transcript.tsx`, `cli/src/ui/App.tsx` (+ tests).

**Interfaces:** Consumes Task 3 (`ChildEvent` stream via the session's SessionUi `onSubagent?(callId, e: ChildEvent)`, and `subagents` on resume).
- A `task` tool call renders as `◆ <agent>  <description>  · <n> tools · <s>s` (◆ in the accent role; ASCII `*`), live while running (tool count and seconds update), collapsed by default; Tab (the details key) on it expands to show the child's tool lines and final text indented under it.
- [ ] **Step 1: Failing tests:** collapsed line text exactly as above; live count; expand/collapse; resumed session shows the block from `subagents`; narrow width truncates the description first.
- [ ] **Step 2:** FAIL. **Step 3: Implement.** **Step 4:** PASS. **Step 5: Commit** `feat(cli): sub-agent blocks in the transcript`.

### Task 5: `@agent` in the message box

**Files:** Modify `cli/src/ui/App.tsx`, `cli/src/mentions/resolve.ts` or the input parser (+ tests).

- A message starting with `@<name> ` where `<name>` is a sub-agent (mode subagent|all, not build/plan) runs that sub-agent directly with the rest of the message as its prompt (no model call by the main agent first): the transcript shows the block; the main conversation gets the exchange appended (user line, then an assistant message holding the `task` call and its result) so the main agent sees it next turn. `@name` not matching a sub-agent keeps today's `@file` meaning. The `@` picker lists sub-agents first under a "Sub-agents" heading.
- Ruling (record in the ledger): `@agent` is only recognised at the very start of a message.
- [ ] **Step 1: Failing tests:** `@explore where is auth handled` runs explore with that prompt and appends the exchange; `@src/a.ts` still attaches the file; `@unknown hi` is sent as text; the picker shows sub-agents first.
- [ ] **Step 2:** FAIL. **Step 3: Implement.** **Step 4:** PASS. **Step 5: Commit** `feat(cli): @agent runs a sub-agent directly`.

### Task 6: LSP client and server process

**Files:** Create `cli/src/lsp/jsonrpc.ts`, `cli/src/lsp/server.ts` (+ tests), `cli/src/lsp/fake-server.mjs` (test fixture: a tiny LSP server that answers initialize/definition/hover/references/symbols and publishes scripted diagnostics; flags to hang, crash, or write garbage).

**Interfaces — Produces:**
- `class JsonRpc { constructor(stdin: Writable, stdout: Readable); request<T>(method: string, params: unknown, timeoutMs: number, signal?: AbortSignal): Promise<T>; notify(method: string, params: unknown): void; onNotification(method: string, fn: (params: any) => void): void; close(): void }` — `Content-Length` framing, UTF-8 bodies, tolerant of partial/garbage frames (drop and resync, never throw out of a data handler), server→client requests (`workspace/configuration`, `client/registerCapability`, `window/workDoneProgress/create`) answered with `null`/empty.
- `class LspServer { constructor(def: ServerDef, root: string, opts: { spawn?: typeof spawn; onNotice(text: string): void }); start(): Promise<void> /* initialize (10 s) + initialized */; open(abs: string, text: string, languageId: string): void; change(abs: string, text: string): void; diagnostics(abs: string, waitMs: number): Promise<Diagnostic[]>; request<T>(method: string, params: unknown): Promise<T> /* 5 s */; stop(): Promise<void> /* shutdown+exit, then tree kill after 2 s */; readonly state: "idle" | "starting" | "running" | "failed" }` — restarts on crash at most 3 times (then `failed` + one notice `<name> stopped working (crashed 3 times); code intelligence for <language> is off this session.`), stderr discarded except the last 2 KB for the failure notice (masked).
- `interface ServerDef { id: string; language: string; command: string[]; extensions: string[]; rootMarkers: string[] }`.
- [ ] **Step 1: Failing tests (with fake-server.mjs run by `process.execPath`):** framing across chunk boundaries; garbage frames ignored; initialize → running; diagnostics arrive for an opened file and `diagnostics()` resolves within the wait; `diagnostics()` resolves `[]` after `waitMs` when none come; hang on initialize → failed after 10 s (fake timers) without blocking; crash 4 times → failed with the notice; `stop()` ends the process (tree kill on timeout).
- [ ] **Step 2:** FAIL. **Step 3: Implement.** **Step 4:** PASS. **Step 5: Commit** `feat(cli): a small LSP client`.

### Task 7: Server registry, trust and `/lsp`

**Files:** Create `cli/src/lsp/registry.ts`, `cli/src/ui/LspView.tsx` (+ tests); modify `cli/src/commands/registry.ts`, `cli/src/main.tsx`, `cli/src/settings/load.ts` (remove `lsp`/`formatter` from `NOT_YET_SUBSTITUTED`), schema descriptions.

**Interfaces:**
- Consumes: Task 6.
- Produces:
  - `BUILTIN_SERVERS: ServerDef[]` — the spec's table verbatim: typescript (`typescript-language-server --stdio`, `.ts .tsx .js .jsx .mjs .cjs`, markers `tsconfig.json`, `jsconfig.json`, `package.json`), python (`pyright-langserver --stdio`, `.py`, `pyproject.toml`, `setup.py`, `requirements.txt`), rust (`rust-analyzer`, `.rs`, `Cargo.toml`), go (`gopls`, `.go`, `go.mod`), csharp (`csharp-ls`, `.cs`, `*.csproj`, `*.sln`), c/cpp (`clangd`, `.c .h .cpp .hpp .cc`, `compile_commands.json`, `CMakeLists.txt`), java (`jdtls`, `.java`, `pom.xml`, `build.gradle`).
  - `class LspManager { constructor(opts: { folder: string; settings: ZSettings; trusted: boolean; spawn?; findProgram? ; onNotice }); available(): Array<{ def: ServerDef; program?: string; reason?: string }> /* computed once at session start */; serverFor(abs: string): Promise<LspServer | undefined> /* lazy: root = nearest marker up to the folder, else the folder */; stopAll(): Promise<void>; status(): LspStatus[] }`.
  - Settings `lsp`: `{ "<id>": { enabled: false } }` switches a built-in off; a new id with `command`/`extensions`/`root_markers` adds a server; a built-in id with `command` replaces its command.
  - Program lookup: absolute PATH folders (R19), then — only when trusted — `<root>\node_modules\.bin\<name>.cmd` for typescript/pyright; `.cmd` runs through cmd.exe per Global Constraints.
  - Untrusted / safe settings: nothing starts; `available()` reasons `the folder isn't trusted` / `safe settings`.
  - main.tsx creates one `LspManager` per session start (and on `/new`), passes it to the session, and awaits `stopAll()` in every exit path (exit, Ctrl+C, `/new` disposing the old one). The welcome view adds a line `Language servers: typescript, python` (installed ones found at start; omitted when none).
  - `/lsp` overlay: one row per server — `typescript  running  C:\…\typescript-language-server.cmd --stdio` / `idle` / `not installed` / `failed (crashed 3 times)` / `off (settings)` / `not started: the folder isn't trusted`.
- [ ] **Step 1: Failing tests:** built-in table; settings off/add/replace; PATH lookup by absolute folders only; node_modules shim used only when trusted (Review Focus 5); root marker search incl. `*.csproj` globs; `/lsp` rows; `{env:}` in an lsp entry is substituted under trust rules.
- [ ] **Step 2:** FAIL. **Step 3: Implement.** **Step 4:** PASS. **Step 5: Commit** `feat(cli): language server registry and /lsp`.

### Task 8: Diagnostics after edits

**Files:** Modify `cli/src/tools/common.ts`, `cli/src/tools/edit.ts`, `cli/src/tools/write.ts`, `cli/src/agent/session.ts`, `cli/src/ui/ToolLine.tsx` (+ tests); create `cli/src/lsp/diagnostics.ts`.

**Interfaces:**
- Consumes: Task 7 `LspManager`.
- Produces: `FileToolDeps.afterWrite?(abs: string): Promise<string[]>` — lines appended to a successful edit/write result (one blank line, then the lines); the session supplies it (formatter first — Task 10 — then diagnostics). `formatDiagnostics(diags: Diagnostic[], rel: string, max = 20): string[]` → errors first, then warnings, `Diagnostics: <rel>:<line>:<col> <severity> <code>: <message>` (1-based; message first line only, ≤ 200 chars, masked); `No problems found.` is NOT added (silence = fine). ToolLine right side: `✓ tsc` (server id short name) when the server answered with no errors, `2 errors` / `1 error, 3 warnings` otherwise; nothing when no server.
- A failing/slow server never fails the edit (3 s cap, then silence).
- [ ] **Step 1: Failing tests:** edit of a `.ts` file with the fake server publishing 2 errors and 1 warning → result ends with the three lines, errors first; 25 problems → 20; no server → result unchanged; server hangs → result unchanged after 3 s (fake timers); ToolLine labels.
- [ ] **Step 2:** FAIL. **Step 3: Implement.** **Step 4:** PASS. **Step 5: Commit** `feat(cli): diagnostics after edits`.

### Task 9: LSP tools

**Files:** Create `cli/src/lsp/tools.ts` (+ test); modify `cli/src/agent/session.ts` (`PLAN_LSP_TOOLS`).

**Interfaces:**
- Consumes: Task 7.
- Produces: tools `lsp_definition {path, line, column}`, `lsp_references {path, line, column}`, `lsp_hover {path, line, column}`, `lsp_symbols {path} | {query}`, `lsp_diagnostics {path?}` — offered only when `available()` has at least one installed server at session start; paths relative to the folder, lines/columns 1-based in and out; results capped by `tool_output`; paths outside the folder go through the read rules (`askRead`/hidden files skipped). Results: `src/auth.ts:42:10` lines (definition/references, max 100), hover markdown text, symbols `kind name — rel:line`. `PLAN_LSP_TOOLS` = these five names. Calling a tool starts the server if needed; no server for the file → `No language server for .xyz files (see /lsp).`
- [ ] **Step 1: Failing tests (fake server):** each tool's output format; 1-based conversion both ways; outside path asks/denies per read rules; plan agent has the five tools; tool list unchanged mid-session after `/config reload`.
- [ ] **Step 2:** FAIL. **Step 3: Implement.** **Step 4:** PASS. **Step 5: Commit** `feat(cli): code intelligence tools`.

### Task 10: Formatters

**Files:** Create `cli/src/format/run.ts` (+ test); modify `cli/src/agent/session.ts`.

**Interfaces:**
- Consumes: Task 8 `afterWrite`, Task 5 of phase 2 `SnapshotRecorder`.
- Produces: `runFormatter(abs: string, s: ZSettings["formatter"], opts: { folder; trusted; spawn?; findProgram? }): Promise<string | undefined>` → note `Formatted with <name>.` / `<name> failed: <first line of stderr, masked>` / undefined (none matched). First enabled formatter whose `extensions` include the file's extension (case-insensitive); `command` array, `$FILE` replaced in each argument; program by absolute path (R19; `.cmd` via cmd.exe with quoting rules); cwd folder; 10 s timeout with tree kill; untrusted/safe → never runs. After a run that changed the file, the session calls `recorder.after(abs)` again so undo and the hand-edit check see the formatted bytes.
- [ ] **Step 1: Failing tests:** match by extension; `$FILE` substitution with spaces and `&` in the path (Review Focus 4); `.cmd` shim quoting and refusal of `%`/`"`; timeout → failure note and the edit result still success; formatter rewrites the file → undo restores the pre-edit original and doesn't flag a hand edit; untrusted → not run.
- [ ] **Step 2:** FAIL. **Step 3: Implement.** **Step 4:** PASS. **Step 5: Commit** `feat(cli): formatters after edits`.

### Task 11: Real-server test, smoke, guide

**Files:** Create `cli/src/lsp/real.test.ts`; modify `scripts/dev/cli-smoke.ps1`, `scripts/dev/mock-openai.mjs`, `docs/zeechat-terminal-guide.md`, `README.md`.

- [ ] **Step 1:** `real.test.ts`, skipped unless `typescript-language-server` is found on PATH: in a temp project with a `tsconfig.json`, an edit introducing a type error gets a `Diagnostics:` line with `TS2322` within 10 s; `lsp_definition` finds a function.
- [ ] **Step 2:** Smoke: a `-Phase3` setup with a mock script that calls `task` (explore) and edits a `.ts` file; document the manual checks (block appears and expands, prompt labelled, `/lsp`, diagnostics line, formatter note when prettier is configured).
- [ ] **Step 3:** Guide: sections "Sub-agents" (task, explore, general, `@agent`, custom sub-agents, permissions, Esc), "Code intelligence" (servers table, trust, `/lsp`, tools, diagnostics), "Formatters" (settings example with prettier via `npx` noting it needs trust and an installed prettier), commands/keys/settings tables; remove them from "Coming later" (plugins stay). README bullets.
- [ ] **Step 4:** `npm test`, `npm run typecheck`, `npm run build:cli`. **Commit** `docs(cli): sub-agents, code intelligence and formatters; smoke`.
