# ZeeChat in the terminal, round 2 phase 2: Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Sessions that can be resumed, titled, exported and pruned; undo/redo of the agent's file changes; compaction settings and `/compact`; build, plan and custom primary agents.

**Architecture:** Everything lives in `cli/` (no desktop or host change). Session files gain schema version 2 and an index read from disk; a snapshot recorder hooks the single file-write path (`tools/textfile.ts writeTextFile`); undo/redo and compaction are `AgentSession` methods; agents are a registry (built-ins + settings + Markdown files) whose active entry shapes the session's tools, prompt, model, temperature, tool rounds and permission layer.

**Tech Stack:** TypeScript, Ink 6 / React, Vitest, zod (settings schema), Node 22 SEA. Engine reused from `src/engine/` (`summarizeMessages`, `generateTitle`/`fallbackTitle`, `exportMarkdown`, `withSummary`, `estimateMessageTokens`, `endReasoning`).

**Spec:** `docs/superpowers/specs/2026-11-11-zeechat-terminal-round2-design.md` — sections "Sessions and resume", "Undo (snapshots)", "Agents: build, plan and custom", "Context and compaction", "Round-1 items folded in", "Build order" item 2. Phase 1 (merged, `feat/app` 231a293) is the base; its rulings R1–R20 still hold.

## Global Constraints

- The desktop app behaves exactly as before; no change under `src/` except an opt-in export the CLI needs (none expected). No change in `src-tauri/`.
- Windows only. Everything bundles into the SEA: no new native dependencies; any new library pure JS.
- Never open the real `%APPDATA%\com.zeechat.app` database or data folder in tests: use temp dirs / `ZEECHAT_DATA_DIR`. Never contact `127.0.0.1:9931`.
- Never write an API key, header value or MCP env value to a session file, snapshot index, export, notice or log (session text is already masked: keep every new write path going through `maskSecrets`).
- Session files: `<data dir>\cli\sessions\<folder hash>\<id>.json` (`sessionDir`, unchanged). Snapshots: `<data dir>\cli\snapshots\<folder hash>\<session id>\<turn>\` with an `index.json`.
- Every file write is atomic (`writeFileAtomic` from `config/state.ts`).
- `snapshots: false` turns undo off (no recording, `/undo` says so). Snapshot cap: 500 MB per folder, oldest sessions pruned first, one notice.
- Sessions older than `sessions.keep_days` (default **90**) are pruned at start.
- Title: ≤ 6 words, from `small_model` (else the session's model) after the first reply; falls back to the first user line.
- Plan agent read-only shell list: `git status`, `git diff`, `git log`, `dir`, `Get-ChildItem`, `Get-Content`; a command runs in plan only when every part starts with one of these **and** a settings allow rule or saved approval allows it (no prompt).
- Plan prompt ends by asking the model to say "Switch to build (Shift+Tab) when you're happy".
- Input border / header agent colour: build → theme role `agent_build`, plan → `agent_plan`, custom agents → `accent`.
- Repo has mixed LF/CRLF: edit with the Edit tool (no `sed -i`), check `git diff --stat`.
- Commit trailer: `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- Test commands (Git Bash): `export PATH="$(cygpath "$LOCALAPPDATA")/Programs/nodejs:$PATH"; cd /g/ZeeChat && npx vitest run cli/<path>`; full: `npm test`, `npm run typecheck`, `npm run build:cli`; schema changes: `npm run build:schema`.

## Review Focus

1. A session file written by round 1 / phase 1 (no `schemaVersion`), a half-written or corrupt file, or one from a newer version: the picker lists it with a fallback title or skips it with one notice; nothing throws. (Task 1 test.)
2. `/undo` when a changed file was edited by hand, deleted, replaced by a folder, or can't be written: asks (diff) or skips that file; the other files are still restored; nothing throws. (Task 6 tests.)
3. Resuming a session whose provider or model no longer exists: falls back to the start model with a notice, transcript still shown. (Task 3 test.)
4. Two `zeechat` windows in one folder: separate session ids, atomic writes; pruning and the snapshot cap never delete the session that is open in this window. (Task 1 and Task 5 tests.)
5. Switching agent (Shift+Tab, `/plan`) while a reply runs, or a custom command with `agent` while in plan: the switch applies from the next turn with a notice; a command's agent applies to its one turn only. (Task 10 test.)

---

### Task 1: Session store v2 (list, load, delete, prune)

**Files:**
- Create: `cli/src/sessions/store.ts`, `cli/src/sessions/store.test.ts`
- Modify: `cli/src/agent/session.ts` (save writes v2), `cli/src/settings/schema.ts` (+ `sessions`), `cli/schema/zeechat-terminal-settings.schema.json` (regenerated)

**Interfaces:**
- Produces:
  - `SESSION_SCHEMA_VERSION = 2`
  - `interface StoredSession { schemaVersion: number; id: string; folder: string; createdAt: number; updatedAt: number; providerId: string; modelId: string; agent?: string; title?: string; summary?: ContextSummary; compacted?: ContextSummary; tokens?: { input: number; output: number }; messages: Message[] }`
  - `interface SessionMeta { id: string; file: string; title: string; updatedAt: number; providerId: string; modelId: string; agent?: string; messageCount: number; preview: { user: string; assistant: string } }`
  - `listSessions(dataDir: string, folder: string): Promise<{ sessions: SessionMeta[]; warnings: string[] }>` (newest first)
  - `loadSession(file: string): Promise<StoredSession>` (v1 files: `schemaVersion` 1 assumed; throws a readable Error on bad JSON)
  - `deleteSession(dataDir: string, folder: string, id: string): Promise<void>` (session file and its snapshot folder)
  - `pruneSessions(dataDir: string, folder: string, keepDays: number, keep: Set<string>, now?: number): Promise<number>`
  - settings: `sessions: { keep_days?: number (int ≥ 1) }`

- [ ] **Step 1: Write the failing tests** in `store.test.ts`:
  - `"lists v1 and v2 files newest first with title fallback and preview"`: a v1 file (round-1 shape, no `schemaVersion`/`title`) and a v2 file with `title: "Fix login"`; expect order by `updatedAt`, v1 title = `fallbackTitle(<first user text>)`, `messageCount`, `preview.user`/`preview.assistant` = last user / last assistant text (first 120 chars).
  - `"a corrupt or unreadable file is skipped with one warning"`: `"{ not json"` → not listed, `warnings` has one line naming the file name only.
  - `"a newer schemaVersion is listed but marked"`: `schemaVersion: 3` → listed, title suffixed ` (newer version)`.
  - `"prune deletes sessions older than keep days except the kept ids, with their snapshots"`: files with `updatedAt` 100 and 10 days ago, keepDays 90, `keep` holds neither → the old one and `snapshots/<hash>/<id>` gone, returns 1; with `keep` holding the old id → returns 0.
  - `"deleteSession removes the file and its snapshots"`.
- [ ] **Step 2:** Run `npx vitest run cli/src/sessions/store.test.ts` — FAIL (module missing).
- [ ] **Step 3: Implement** `store.ts`. Folder hash: reuse `sessionDir` from `agent/session.ts`; snapshot dir: `path.join(dataDir, "cli", "snapshots", path.basename(sessionDir(dataDir, folder)), id)`. Read files with `fs.promises`, parse with `JSON.parse`, cap reads at 50 MB (bigger → skipped with a warning).
- [ ] **Step 4:** In `AgentSession.save()` write `schemaVersion: SESSION_SCHEMA_VERSION`, `agent`, `title`, `summary`, `compacted`, `tokens` (summed from assistant messages' usage in `meta`; read `MessageMeta` in `src/engine/types.ts` for the field names). Add `sessions` to `SettingsShape`; run `npm run build:schema`.
- [ ] **Step 5:** Run the store tests and `npx vitest run cli/src/agent cli/src/settings` — PASS.
- [ ] **Step 6: Commit** `feat(cli): session store v2 with list, delete and prune`.

### Task 2: Resumable AgentSession and titles

**Files:**
- Modify: `cli/src/agent/session.ts`, `cli/src/agent/session.test.ts`, `cli/src/config/model.ts`

**Interfaces:**
- Consumes: Task 1 `StoredSession`.
- Produces:
  - `AgentSessionOptions.resume?: StoredSession` — the session keeps `resume.id`, `createdAt`, `messages`, `title`, `summary`, `compacted`, `agent`; its file path is the stored one.
  - `AgentSessionOptions.smallModel?: ModelRef`
  - `AgentSession.title: string | undefined` (readonly getter); `onTitle?(title: string)` on `SessionUi` (called once when generated).
  - `config/model.ts`: export `resolveModelName(cfg: LoadedConfig, name: string): ModelRef | undefined` (today's private `fromFlag`, exported under this name) and `smallModelOf(cfg: LoadedConfig, settings: ZSettings): ModelRef | undefined`.

- [ ] **Step 1: Failing tests** in `session.test.ts`:
  - `"resume keeps the id, messages and summary and appends the next turn to the same file"`.
  - `"title comes from the small model after the first reply, once"`: fake `runTurn` + fake title function returns `"Add health endpoint"`; `onTitle` called once with it; saved file has it; a second turn doesn't call it again.
  - `"title falls back to the first user line when the model fails or returns nothing"` → `fallbackTitle("add a /health endpoint …")`.
  - `"title text is masked"`: title containing a secret value → saved masked.
- [ ] **Step 2:** Run — FAIL.
- [ ] **Step 3: Implement.** Title after the first turn that produced an assistant message, in the background (never delays `send`), with `generateTitle` from `src/engine/title.ts` (read its signature) on `smallModel ?? model`; add an `AgentSessionOptions.titleFn?` test seam with the same shape. Cut to 6 words.
- [ ] **Step 4:** Run — PASS. **Step 5: Commit** `feat(cli): sessions resume and get titles`.

### Task 3: `--continue`, `--session`, `/sessions` picker

**Files:**
- Create: `cli/src/ui/SessionPicker.tsx`, `cli/src/ui/SessionPicker.test.tsx`, `cli/src/ui/history.ts`, `cli/src/ui/history.test.ts`
- Modify: `cli/src/args.ts` (+ tests), `cli/src/main.tsx`, `cli/src/ui/App.tsx`, `cli/src/commands/registry.ts`, `cli/src/ui/keybinds.ts` (`sessions` leaves `NOT_YET`)

**Interfaces:**
- Consumes: Tasks 1–2.
- Produces:
  - args: `--continue` / `-c` (boolean), `--session <id>` (string; a unique id prefix of ≥ 6 chars is enough); both together → usage error exit 2.
  - `entriesFromMessages(messages: Message[]): Entry[]` in `ui/history.ts` (users → `{kind:"user"}` with their text part; assistants → `{kind:"assistant", msg}`; tool messages skipped: their results live in the assistant's tool_call parts).
  - `AppProps.sessions?: { list(): Promise<SessionMeta[]>; open(id: string): Promise<SessionLike & { messages: Message[]; currentModel: ModelRef }>; remove(id: string): Promise<void> }`; `AppProps.initialEntries?: Entry[]`.
  - Built-in command `sessions` ("list earlier sessions in this folder; Enter resumes").

- [ ] **Step 1: Failing tests:**
  - `args.test.ts`: `-c`, `--continue`, `--session abc123`, both → error.
  - `history.test.ts`: `"rebuilds user and assistant entries, skipping tool messages"`.
  - `SessionPicker.test.tsx`: rows show title, age (`2h ago`), `provider/model`, count; `/` filters by title; `d` asks `Delete "<title>"? y/n` and `y` calls `remove`; Enter calls `onPick(id)`; Esc closes.
  - `App.test.tsx`: `"Ctrl+R opens the sessions picker; picking one shows its transcript and a 'Resumed' notice"`; `"resuming a session whose model is gone keeps the current model with a notice"`.
- [ ] **Step 2:** Run — FAIL.
- [ ] **Step 3: Implement.** In `main.tsx` resolve `-c` (newest of `listSessions`) / `--session` before rendering; unknown id → `zeechat: no session "<id>" in this folder` exit 1; none for `-c` → start fresh with a notice. Resumed model missing → `pickModel`'s fallback with notice `The model <id> from that session isn't available; using <name>.`. `pruneSessions(dataDir, folder, settings.sessions?.keep_days ?? 90, new Set([resumedId]))` at start; a count > 0 → notice `Removed <n> sessions older than <d> days.`. Session approvals are not restored (gate `resetSession` already runs per session).
- [ ] **Step 4:** Run — PASS. **Step 5: Commit** `feat(cli): resume sessions with -c, --session and /sessions`.

### Task 4: `/export`

**Files:**
- Create: `cli/src/sessions/export.ts`, `cli/src/sessions/export.test.ts`
- Modify: `cli/src/commands/registry.ts`, `cli/src/ui/App.tsx`, `cli/src/agent/session.ts`

**Interfaces:**
- Produces: `exportFileName(title: string | undefined, now: Date): string` → `zeechat-<yyyy-mm-dd>-<slug>.md` (slug: lower-case words joined by `-`, ≤ 40 chars, `session` when empty); `AgentSession.exportMarkdown(): Promise<string>` (returns the notice text).

- [ ] **Step 1: Failing tests:** file name cases (`"Fix login: OAuth!"` → `zeechat-2026-11-12-fix-login-oauth.md`); `"export asks like an edit and writes the Markdown"` (fake gate answering allow → file exists with `exportMarkdown` output; deny → nothing written, notice `Export cancelled.`); an existing file of that name gets `-2`.
- [ ] **Step 2:** Run — FAIL.
- [ ] **Step 3: Implement** with `exportMarkdown(conv, messages)` from `src/engine/export.ts`, asking through the session's gate (`askEdit(abs, <new-file diff>, "write")`) and writing with `writeTextFile`. Notice: `Exported to <relative path>.`
- [ ] **Step 4:** Run — PASS. **Step 5: Commit** `feat(cli): /export writes the session as Markdown`.

### Task 5: Snapshot recorder

**Files:**
- Create: `cli/src/snapshots/recorder.ts`, `cli/src/snapshots/recorder.test.ts`
- Modify: `cli/src/tools/textfile.ts`, `cli/src/tools/edit.ts`, `cli/src/tools/write.ts`, `cli/src/tools/files.ts`, `cli/src/tools/shell.ts`, `cli/src/agent/session.ts`

**Interfaces:**
- Produces:
  - `interface SnapshotRecorder { before(abs: string): Promise<void>; after(abs: string): Promise<void>; command(cmd: string): void }`
  - `class Snapshots implements SnapshotRecorder` — `constructor(opts: { dataDir: string; folder: string; sessionId: string; capBytes?: number /* 500 MB */ })`; `beginTurn(turnId: string): void`; `turns(): TurnRecord[]` (oldest first); `index(turnId)`.
  - `interface FileRecord { path: string; original: "absent" | string /* blob file name */; originalHash?: string; after?: string /* blob */; afterHash: string }`; `interface TurnRecord { turnId: string; files: FileRecord[]; commands: string[] }`
  - `writeTextFile(abs, text, opts: { bom: boolean; recorder?: SnapshotRecorder })` calls `recorder.before(abs)` before and `recorder.after(abs)` after writing.
  - `createFileTools` / `createShellTool` options gain `recorder?: SnapshotRecorder` (shell calls `recorder.command(command)` for each command that runs).
  - `prune(keep: string): Promise<number>` — deletes oldest other sessions' snapshot folders until the folder total ≤ cap; returns bytes freed.

- [ ] **Step 1: Failing tests:**
  - `"the first write of a file in a turn stores its original bytes once; later writes only move 'after'"`.
  - `"a new file is recorded as absent"`.
  - `"commands run in the turn are listed"`.
  - `"the index survives a restart"` (new `Snapshots` over the same dir reads `index.json`).
  - `"over the cap, the oldest other sessions are pruned, never this one"` (capBytes 1 KB).
  - `"recorder errors never fail the write"` (a recorder whose `before` throws → the file is still written, error reported once via an `onError` callback option).
- [ ] **Step 2:** Run — FAIL.
- [ ] **Step 3: Implement.** Blobs: `<turn dir>\<n>.bin`, hashes sha256 hex. Index written atomically after each change. `AgentSession` creates `Snapshots` unless `settings.snapshots === false`, calls `beginTurn(userMessage.id)` in `runOne`, passes it to the tools, and calls `prune(this.id)` once at start (notice `Snapshot storage over 500 MB: removed undo history of older sessions.` when > 0).
- [ ] **Step 4:** Run, plus `npx vitest run cli/src/tools` — PASS. **Step 5: Commit** `feat(cli): record file snapshots per turn`.

### Task 6: `/undo` and `/redo`

**Files:**
- Create: `cli/src/snapshots/undo.ts`, `cli/src/snapshots/undo.test.ts`
- Modify: `cli/src/agent/session.ts`, `cli/src/ui/App.tsx`, `cli/src/commands/registry.ts`, `cli/src/ui/keybinds.ts` (`undo` leaves `NOT_YET`), `cli/src/permissions/types.ts` (prompt kind `"undo"`)

**Interfaces:**
- Consumes: Task 5.
- Produces:
  - `AgentSession.undo(ask: (req: PromptRequest) => Promise<PromptAnswer>): Promise<UndoResult>`; `AgentSession.redo(ask): Promise<UndoResult>`
  - `type UndoResult = { kind: "off" | "nothing" | "cancelled" } | { kind: "done"; restored: string[]; skipped: string[]; commands: string[]; userText?: string }`
  - Undo prompt options: `restore` "Restore anyway", `skip` "Skip this file", `cancel` "Cancel".

Ruling for the executor (spec "Undo"): the target is the most recent turn that has file changes; that turn **and every later turn** are removed from the conversation (later turns have no file changes by definition), its user text goes back into the input box. Repeated `/undo` walks further back. Redo re-applies the agent's versions and restores the removed messages; a new send clears the redo stack. A summary (`summary`/`compacted`) whose `throughId` was removed is dropped.

- [ ] **Step 1: Failing tests** (`undo.test.ts`, real temp folder):
  - `"undo restores edited and created files and removes the turn"`: turn edits `a.txt` and creates `b.txt` → after undo `a.txt` original, `b.txt` gone, messages end before that turn, `userText` is the turn's text.
  - `"a file changed by hand since asks; skip keeps the hand edit, restore overwrites, cancel changes nothing"` (prompt detail is a unified diff hand-edit → original).
  - `"a file deleted or replaced by a folder since is skipped and reported, the rest restored"`.
  - `"commands run in the turn are listed: 'This turn also ran commands; their effects are not undone'"`.
  - `"repeated undo walks back; redo re-applies the agent's version; a new send clears redo"`.
  - `"snapshots off → kind off"`; `"no turn with changes → nothing"`.
- [ ] **Step 2:** Run — FAIL.
- [ ] **Step 3: Implement.** Hand-edit check: current bytes' sha256 vs `afterHash`. Restore writes go straight to disk (atomic), not through the recorder. App: `/undo`, `/redo`, Ctrl+Z on an **empty** input → undo; result shown as notices (`Undid: a.txt, b.txt.`, `Skipped (changed by hand): c.txt.`), input box filled with `userText`, transcript rebuilt with `entriesFromMessages`. Busy → the usual BUSY notice.
- [ ] **Step 4:** Run, plus `npx vitest run cli/src/ui/App.test.tsx` — PASS. **Step 5: Commit** `feat(cli): /undo and /redo of the agent's file changes`.

### Task 7: Compaction settings and `/compact`

**Files:**
- Create: `cli/src/agent/compact.ts`, `cli/src/agent/compact.test.ts`
- Modify: `cli/src/agent/session.ts`, `cli/src/commands/registry.ts`, `cli/src/ui/App.tsx`

**Interfaces:**
- Produces:
  - `splitForCompaction(messages: Message[], keepTokens: number): { older: Message[]; kept: Message[] }` — `kept` is the shortest tail of whole turns (starting at a user message) holding ≥ `keepTokens` (estimated with `estimateMessageTokens`) and always the last turn.
  - `bufferTokens(buffer: number | string | undefined, limit: number): number` — `"15%"` → 15 % of `limit`; a number = tokens; default `"15%"`.
  - `AgentSession.compact(reason: "manual" | "auto"): Promise<string>` (notice text).
  - Defaults: `compaction.auto` true, `keep_tokens` **15000**, `buffer` **"15%"**.

Design (no engine change): the session keeps `compacted: ContextSummary`. Requests send only messages after `compacted.throughId`, with `withSummary(systemPrompt, compacted.text)` (from `src/engine/context.ts`) as the system prompt; the engine's own overflow summary (`this.summary`) keeps working on what's sent and is folded into the next compaction as `previous`. Summaries use `small_model` when set, else the turn's model.

- [ ] **Step 1: Failing tests:** `splitForCompaction` keeps whole turns and the last turn; `bufferTokens` cases; `"/compact summarises older turns and later requests send only the kept ones plus the summary"` (fake runTurn captures `deps.messages` and `deps.systemPrompt`); `"auto compaction runs before a turn once the estimate passes limit − buffer"`; `"compaction.auto false sets the overflow policy to truncate and never auto-compacts"`; `"a resumed session reuses its compacted summary"`; `"nothing older than keep_tokens → 'Nothing to compact yet.'"`.
- [ ] **Step 2:** Run — FAIL.
- [ ] **Step 3: Implement**; notice `Compacted <n> earlier messages into a summary.`; `/compact` is `idle: true`.
- [ ] **Step 4:** Run — PASS. **Step 5: Commit** `feat(cli): /compact and compaction settings`.

### Task 8: Agent registry (built-in, settings, Markdown files)

**Files:**
- Create: `cli/src/agents/registry.ts`, `cli/src/agents/registry.test.ts`, `cli/src/agents/prompts.ts`
- Modify: `cli/src/settings/schema.ts` (agent `temperature`, `max_steps`), `cli/src/trust/risky.ts` (+ tests), schema JSON regenerated

**Interfaces:**
- Produces:
  - `interface AgentDef { name: string; source: "builtin" | string /* file path */; description?: string; mode: "primary" | "subagent" | "all"; model?: string; prompt?: string; tools?: Record<string, boolean>; permissions?: ZSettings["permissions"]; temperature?: number; maxSteps?: number; trusted: boolean; readOnly?: boolean }`
  - `loadAgents(opts: { dataDir: string; folder: string /* trust check folder */; settings: ZSettings /* global */; projectSettings?: { path: string; settings: ZSettings }; trusted: boolean }): Promise<{ agents: AgentDef[]; warnings: string[] }>`
  - `primaryAgents(agents: AgentDef[]): AgentDef[]` (mode primary or all, built-ins first: build, plan)
  - `PLAN_PROMPT`, `BUILD_PROMPT = ""` in `prompts.ts`
  - schema agent: `temperature: number 0–2`, `max_steps: int ≥ 1`
  - risky part kind `"agent-file"` key `agent-file:<name>` for `.zeechat/agents/*.md` whose front matter has `permissions` with an allow rule.

Rules: Markdown files `<data dir>\cli\agents\*.md` (user) and `<project>\.zeechat\agents\*.md`; front matter `---` lines `key: value`; `tools` and `permissions` values are inline JSON; body = prompt. Names: file name without `.md`, lower-cased. A custom agent can't take `build`, `plan`, `explore` or `general` (warning `Agent "<name>" from <file> clashes with a built-in agent; skipped.`). Project over user for the same name, except untrusted project agents never replace the user's (as R11). Untrusted project agents load with permission **allow** rules dropped (deny/ask kept). Bad front matter → that agent skipped with a warning naming file and key.

- [ ] **Step 1: Failing tests:** built-ins present (`plan.readOnly === true`); settings agent + md agent parsed (front matter scalars, JSON `tools`, body prompt); clash warning; untrusted project agent: allow dropped, user's same-name agent kept; bad JSON in `tools:` → skipped with warning; risky part listed for an md agent with an allow rule (risky.test.ts).
- [ ] **Step 2:** Run — FAIL. **Step 3: Implement.** **Step 4:** Run, `npm run build:schema` — PASS. **Step 5: Commit** `feat(cli): agent registry with build, plan and custom agents`.

### Task 9: Agents applied in the session

**Files:**
- Modify: `cli/src/agent/session.ts` (+ tests), `cli/src/permissions/gate.ts` (+ tests), `cli/src/agent/systemPrompt.ts`

**Interfaces:**
- Consumes: Task 8.
- Produces:
  - `AgentSessionOptions.agents?: AgentDef[]; agent?: string` (default `default_agent` or `build`)
  - `AgentSession.setAgent(name: string): string | undefined` (error text for an unknown name); `AgentSession.agent: AgentDef` getter
  - `SendOptions.agent?: string` (one turn, e.g. a custom command's `agent`)
  - `Gate.setAgentLayer(layer: RuleLayer | undefined): void` (applies after the settings layers; deny still wins); `Gate.wouldAllowShell(command: string): boolean` (settings allow or saved approval for every part, no prompt, PowerShell only).

Behaviour: agent `prompt` appended after project instructions in the system prompt (system prompt rebuilt only when the agent changes). `tools` map: `false` removes a tool; keys may be globs for MCP names (`mcp__*`, picomatch). Plan (`readOnly`): no `edit`/`write`; `shell` replaced by a wrapper that runs only commands passing `isReadOnlyCommand` (every part starts with a list entry, case-insensitive, Global Constraints) **and** `gate.wouldAllowShell`, else returns `Error: plan mode can only run read-only commands that an allow rule permits (git status, git diff, git log, dir, Get-ChildItem, Get-Content). Ask the user to switch to build (Shift+Tab).`. `model` → that agent's model when set (resolved with `resolveModelName`; unknown → notice, session model). `temperature` → `conv.params.temperature`. `maxSteps` → `maxToolRounds`.

- [ ] **Step 1: Failing tests:** plan has no edit/write tool and its shell refuses `npm test` and allows `git status` only with an allow rule; `tools: {"mcp__*": false}` drops MCP tools; agent prompt appears after instructions; `SendOptions.agent` applies to one turn only; agent permission layer: agent `deny` beats a global allow, agent `allow` from an untrusted file ignored; `max_steps: 3` reaches the runner as `maxToolRounds: 3`; saved session records `agent`.
- [ ] **Step 2:** Run — FAIL. **Step 3: Implement.** **Step 4:** Run — PASS. **Step 5: Commit** `feat(cli): agents shape tools, prompt, model and permissions`.

### Task 10: Agent switching on screen

**Files:**
- Modify: `cli/src/ui/App.tsx`, `cli/src/ui/Header.tsx`, `cli/src/ui/Footer.tsx`, `cli/src/ui/Input.tsx`, `cli/src/commands/registry.ts`, `cli/src/ui/keybinds.ts` (`agent_cycle` leaves `NOT_YET`), `cli/src/main.tsx`, tests for each

**Interfaces:**
- Consumes: Tasks 8–9.
- Produces: built-in commands `plan` ("switch to the plan agent (read-only)"), `build`, `agent` (`/agent` lists, `/agent <name>` switches); `AppProps.agents?: AgentDef[]`; footer hint `Shift+Tab <next agent> · / commands · @ files · <stop> stop`.

- [ ] **Step 1: Failing tests:** Shift+Tab cycles build → plan → custom primary → build; header shows `plan · <model>` in `agent_plan` colour; input border colour per Global Constraints; `/agent nope` → `No agent named "nope". Agents: build, plan, …`; switching while busy → notice `Switches to plan from the next message.` and the running turn is unaffected; a custom command with `agent: "build"` while in plan runs that turn as build and the screen stays in plan; `default_agent: "plan"` starts in plan; unknown `default_agent` → warning and build; welcome tip `Shift+Tab plan mode` shown.
- [ ] **Step 2:** Run — FAIL. **Step 3: Implement** (main.tsx loads agents next to commands and reloads them on `/config reload`). **Step 4:** Run — PASS. **Step 5: Commit** `feat(cli): switch agents with Shift+Tab, /plan, /build and /agent`.

### Task 11: Round-1 leftovers: reasoning budget, overflow error text

**Files:**
- Modify: `cli/src/agent/session.ts`, `cli/src/agent/session.test.ts`

**Interfaces:**
- Consumes: engine `RunnerDeps.onReasoningBudget`, `LiveState.completionId`, `endReasoning` (`src/engine/providers/openai.ts`), `isLlamaServerProvider`.

- [ ] **Step 1: Failing tests:** `"a reasoning budget hit on a llama-server model calls endReasoning with the live completion id"`; `"elsewhere it shows 'Thinking passed the model's reasoning budget; press Esc to stop it.' once per turn"`; `"an assistant message that ended in context_overflow is not sent back in later turns"` (its parts are dropped from `deps.messages`; the transcript keeps it).
- [ ] **Step 2:** Run — FAIL. **Step 3: Implement.** **Step 4:** Run — PASS. **Step 5: Commit** `fix(cli): reasoning budget and overflow replies in later turns`.

### Task 12: Smoke test, guide, README

**Files:**
- Modify: `scripts/dev/cli-smoke.ps1`, `scripts/dev/mock-openai.mjs` (only if a new scripted reply is needed), `docs/zeechat-terminal-guide.md`, `README.md`

- [ ] **Step 1:** Extend the smoke script (scratch `ZEECHAT_DATA_DIR`, mock server only): a turn that edits a file, `/undo` restores it, quit, `zeechat -c` shows the transcript, `/plan` then a request to edit is refused, `/export` writes the file. Run it: all checks print `ok`.
- [ ] **Step 2:** Guide: new sections for sessions (`-c`, `--session`, `/sessions`, `/export`, `sessions.keep_days`), undo/redo (what's covered, hand-edit prompt, commands not undone, `snapshots`, storage cap), agents (build, plan, custom, files, front matter, `tools`, `permissions`, `temperature`, `max_steps`, Shift+Tab, `/plan`, `/build`, `/agent`, `default_agent`), compaction (`/compact`, settings and defaults); remove these from "Coming later"; keys table (Ctrl+R, Ctrl+Z, Shift+Tab now active). README terminal section: one bullet each.
- [ ] **Step 3:** `npm test`, `npm run typecheck`, `npm run build:cli` — all pass.
- [ ] **Step 4: Commit** `docs(cli): sessions, undo, agents and compaction in the guide; smoke test`.

### Task 13: One-time trust prompt for every new folder (user request 2026-11-12)

The user asked for a Claude Code-style "do you trust this folder?" prompt the first time `zeechat` starts in a folder, even when the folder has no ZeeChat settings (today the trust screen only appears when a project has risky settings). Everything else about trust stays as phase 1 built it.

**Files:**
- Modify: `cli/src/trust/store.ts`, `cli/src/trust/apply.ts`, `cli/src/ui/TrustScreen.tsx`, `cli/src/main.tsx` (+ tests: `trust/store.test.ts`, `trust/apply.test.ts`, `ui/TrustScreen.test.tsx`)

**Interfaces:**
- Produces:
  - `TrustStore.knows(folder: string, home?: string): boolean` — true when `folder` or any parent folder has a record, except that a record for the user folder (`os.homedir()`) or a drive root only covers that exact folder.
  - `TrustCheck.firstVisit?: boolean` — set when the folder has no risky parts and `!store.knows(check.folder)`.
  - `resolveSettings`: with no risky parts and an unknown folder, calls `ask(check)` with `firstVisit: true`; `"trust"` → `store.trust(check.folder, [])` and outcome `"trusted"`; `"cancel"` → undefined (main quits as today). A save failure keeps the session going with the existing notice. Folders with risky parts behave exactly as before (their trust screen is the first-visit prompt too: trusting records the folder).
  - Trust screen when `firstVisit`: title `Do you trust the files in this folder?`, the folder path, the line `ZeeChat will read files here, and can edit them and run commands after asking you.`, options `1. Yes, trust this folder` / `2. No, exit` (no "safe settings", no "Show the file"); Esc = No.
  - `main.tsx` quit text for a first-visit No: `zeechat: not trusted; nothing was done in <folder>.` (exit code 0).

- [ ] **Step 1: Failing tests:**
  - store: `"knows a trusted folder and its subfolders"`; `"a record for the home folder or a drive root covers only itself"`.
  - apply: `"an unknown folder without settings asks once (firstVisit) and is remembered"` (second resolveSettings with the same store doesn't ask); `"No exits without loading anything"`; `"a subfolder of a trusted folder doesn't ask"`; `"a folder with risky settings still shows the full trust screen and trusting it also counts as a visit"`; `"/config reload in a folder trusted this session doesn't ask again"`.
  - TrustScreen: first-visit text and the two options; Esc answers No.
- [ ] **Step 2:** Run — FAIL. **Step 3: Implement.** **Step 4:** Run, `npm test`, `npm run typecheck` — PASS.
- [ ] **Step 5:** Guide (`docs/zeechat-terminal-guide.md` "The trust screen" and the security section) and README terminal section: the first-visit prompt. **Commit** `feat(cli): ask once before working in a new folder`.

### Task 14: Code colours everywhere it is shown (user request 2026-11-12)

The user sees code in black and white while ZeeChat works: today only fenced code blocks in answers are highlighted (`ui/Markdown.tsx` → `codeLines`). Diffs (edit/write prompts, the transcript's diff view, `addedLines` for new files) colour only the +/− markers and backgrounds.

**Files:**
- Modify: `cli/src/ui/Diff.tsx` (+ tests), `cli/src/ui/highlight.ts` (+ tests), callers that pass a file path (`ui/PermissionPrompt.tsx`, `ui/ToolLine.tsx` / `ui/Transcript.tsx`, undo prompt)

**Interfaces:**
- Produces: `langForPath(file: string): string | undefined` in `highlight.ts` (extension → fence label: `.ts .tsx .js .jsx .mjs .cjs .json .yml .yaml .py .rs .go .cs .ps1 .psm1 .sh .bash .sql .html .htm .css .md`); `DiffOptions.lang?: string`; diff and added-file lines highlight the code part of each line by `lang` (token colours from the theme's `code_*` roles, on top of the existing add/remove background), plain when no grammar or the highlighter isn't ready (redraw when it is, like `codeLines`).

- [ ] **Step 1: Failing tests:** `langForPath` cases (incl. upper-case `.PY`, unknown → undefined); `"a TypeScript diff colours a keyword with code_keyword and keeps the add/remove background"` (using `_setHighlighterFactory` like the existing highlight tests); `"no grammar → today's plain diff"`; `"a new .py file's preview is highlighted"`.
- [ ] **Step 2:** Run — FAIL. **Step 3: Implement**, highlighting each side of the diff as one block per hunk (so multi-line strings/comments colour correctly), then mapping tokens back to lines.
- [ ] **Step 4:** Check the SEA: `npm run build:cli`, then with a scratch `ZEECHAT_DATA_DIR` render one highlighted line through the bundled code (a small `--self-test-highlight` debug flag is NOT wanted; instead add a vitest that imports the built bundle if the build exposes one, else record in the report that the highlighter is statically bundled per `highlight.ts`'s header and confirm by searching `cli/dist` for a grammar name). Run `npm test`, `npm run typecheck` — PASS.
- [ ] **Step 5: Commit** `feat(cli): colour code in diffs and file previews`.

### Task 15: "Always allow" on every prompt, and auto-approve mode (user request 2026-11-12)

The user is asked to approve every command in a trusted folder. Decision (user, 2026-11-12): offer "Always allow" on every prompt in a trusted folder and add a per-project auto-approve mode. Deny and ask rules from settings always still win, everywhere.

**Files:**
- Modify: `cli/src/permissions/gate.ts`, `cli/src/permissions/store.ts`, `cli/src/permissions/match.ts` (+ tests), `cli/src/ui/App.tsx`, `cli/src/ui/Footer.tsx`, `cli/src/ui/Header.tsx`, `cli/src/commands/registry.ts`, `cli/src/main.tsx` (+ tests)

**Interfaces:**
- Produces:
  - store (`permissions.json` per project folder, Task 8 of phase 1 + the 2.1.0 project key): `FolderRules` gains `exact?: string[]` (whole commands allowed verbatim), `edits?: true` (all edits inside the folder allowed), `auto?: true` (auto-approve mode). Old files load unchanged.
  - `Gate.isTrustedFolder: boolean` (constructor option `trusted`; main passes whether the folder is trusted: a trust record (phase-1 store `knows`) and not "safe settings").
  - Prompt options in a trusted folder:
    - edit/write inside the folder: `once`, `session`, `always` "Always allow edits in this project", `deny`. Outside the folder: unchanged (no always).
    - shell, splittable and not a blanket runtime rule: unchanged (`Always allow \`<rules>\` in this project`).
    - shell otherwise (unsplittable, or a runtime/code-flag part, or a git `--output` part): `always` "Always allow this exact command in this project" → saved in `exact`; later only the identical command text (trimmed, whitespace-normalised, case-sensitive) is auto-allowed.
    - MCP: unchanged.
    - An `ask` rule from settings still removes every always option (as today).
  - In an untrusted folder (or safe settings): no new options.
  - Auto-approve mode: `/auto` toggles it for the project (`/auto on`, `/auto off`, `/auto` shows the state); only offered in a trusted folder (`Auto-approve needs a trusted folder.` otherwise). While on, every prompt that a settings deny/ask rule doesn't decide is answered allow without showing it — edits, writes, shell, MCP, web tools — but never: paths outside the folder (still ask), and the first-run of a turn is unaffected otherwise. The header shows `auto` in the warning colour next to the agent; the footer hint starts with `auto-approve on · /auto off`. Saved in the store's `auto` so it survives restarts; `/permissions` lists it as `auto-approve (saved)` and `d` turns it off. Plan mode stays read-only even with auto-approve on.
- Rulings recorded for this task: exact-command approvals match byte-for-byte text after trimming and collapsing spaces (no patterns), so a saved `python -c "…"` can't widen; auto-approve never covers outside-the-folder paths (those always ask); deny/ask rules beat every saved approval and auto-approve.

- [ ] **Step 1: Failing tests:** gate: edits always-allow saved and reused (inside only); an unsplittable command offers exact always and is reused only verbatim; `python metaedit.py --fix` (runtime) offers exact always; an `ask` rule removes always options; untrusted folder → no new options; auto mode allows edit/shell/MCP without prompting, still asks for an outside path, still obeys deny/ask rules; store round-trips `exact`/`edits`/`auto` and loads an old file. App: `/auto on|off`, header/footer markers, `/permissions` shows and removes auto. Plan + auto: edit still unavailable.
- [ ] **Step 2:** Run — FAIL. **Step 3: Implement.** **Step 4:** Run, `npm test`, `npm run typecheck` — PASS.
- [ ] **Step 5:** Guide (Approvals, Permissions in depth, a new "Auto-approve mode" section with its risks, keys/commands tables, quick reference) and README terminal section. **Commit** `feat(cli): always-allow on every prompt and auto-approve mode`.
