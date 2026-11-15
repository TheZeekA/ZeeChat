# File Access Safeguards Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** General chats only reach top-level Workspace files, ask the user before reading existing files, and are told to ask rather than search.

**Architecture:** Rust refuses folder paths for general-chat reads. A pure helper (`src/engine/fileAccess.ts`) decides which tool calls need approval; `runTurn` awaits one `requestFileAccess` per reply before running them. The chat store holds the pending request in the run's live state and an inline card answers it.

**Tech Stack:** Tauri 2 (Rust, rusqlite), TypeScript, React, Zustand, Vitest.

**Spec:** `docs/superpowers/specs/2026-11-15-file-access-safeguards-design.md`

## Global Constraints

- No DB schema change: per-chat grant is `conversations.params.fileAccess = "allow"`; setting is `settings.tools.workspace.askBeforeReading` (default `true`).
- Deny result text, verbatim: `Error: The user declined access to their existing files. Don't try again in this reply; if you need something from their files, ask them.`
- Rust refusal text: `that file is in the project "<folder>"; open it from that project's chats`.
- Tool wording appended to `list_files` and `read_file`: `Only use this when the user asks about their files or refers to a file. Never search the user's files to work out what an unclear request means: ask the user instead.`
- Mixed line endings (runner.ts/runner.test.ts CRLF): check `git diff --stat` after edits.
- Gates: `npx vitest run`, `npx tsc --noEmit`, `cargo test --manifest-path src-tauri/Cargo.toml` all green.

## Review Focus

1. Parallel gated calls in one batch must produce exactly one prompt (Task 3 test `asks once for a batch`).
2. Stop while the prompt is open must not hang the turn (Task 3 test `abort while waiting`).
3. A file created earlier in the same chat must not prompt (Task 2 + Task 3 tests).
4. pptx `image` slide paths sent as a JSON string (small models) must still be gated (Task 2 test).
5. Workspace-screen rename/delete of project files must keep working (Task 1 test).

---

### Task 1: Rust — general-chat reads are top-level only

**Files:** Modify `src-tauri/src/workspace.rs` (`read_file`, `read_bytes`, tests module).

**Interfaces:** Produces: `fn general_read_guard(scope: &Scope, rel: &str) -> AppResult<()>` (private).

- [ ] Step 1: tests in `workspace.rs` tests module: `general_read_top_level_ok`, `general_read_in_folder_refused` (with and without a `projects` row; error contains `is in the project "Folder"`), `general_read_bytes_in_folder_refused`, `project_read_unchanged`, `rename_project_file_still_works`.
- [ ] Step 2: `cargo test --manifest-path src-tauri/Cargo.toml workspace` → new tests fail.
- [ ] Step 3: `general_read_guard`: for `Scope::General`, split on `/` or `\`, ignore empty segments; >1 segment → refusal text. Call at the top of `read_file` and `read_bytes` only.
- [ ] Step 4: tests pass.
- [ ] Step 5: commit `fix(workspace): general chats read only top-level files`.

### Task 2: Engine — gating helper + tool wording + list scope

**Files:** Create `src/engine/fileAccess.ts`, `src/engine/fileAccess.test.ts`; modify `src/engine/tools/workspaceFiles.ts` (descriptions; `list_files` passes `{ kind: "general" }`), `src/engine/types.ts`, `src/engine/settingsDefaults.ts`, `src/engine/tools/workspaceFiles.test.ts`.

**Interfaces — Produces:**
```ts
export type FileAccessDecision = "once" | "chat" | "deny";
export interface FileAccessRequest { callId: string; tool: string; paths: string[] }
export const FILE_ACCESS_DENIED: string; // deny text
/** Paths this chat created/edited (relPath from FileToolResult in tool_result parts or tool_call results). */
export function ownFilePaths(messages: Message[]): Set<string>;
/** undefined = not gated; [] = gated with no paths (list_files). */
export function fileAccessNeed(name: string, args: Record<string, unknown>, own: Set<string>): string[] | undefined;
/** Gate active for this chat: general chat, askBeforeReading, not granted. */
export function fileAccessGateOn(conv: Pick<Conversation, "projectId" | "params">, settings: Settings): boolean;
```
Types: `ConversationParams.fileAccess?: "allow"`; `Settings.tools.workspace.askBeforeReading: boolean` (default true); `ToolCallStatus` adds `"waiting"`.

- [ ] Step 1: tests: list_files → `[]`; read_file/edit_file foreign path → `[path]`; own path → undefined; create_file text → undefined; create_file pptx with image slide (object and JSON-string deck) → image paths; web_search → undefined; gate off in project chat / setting off / `fileAccess: "allow"`. `ownFilePaths` picks `relPath` from a create_file result. workspaceFiles: descriptions contain the wording; general `list_files` calls `workspace.list({kind:"general"})`.
- [ ] Step 2: run → fail. Step 3: implement. Step 4: pass. Step 5: commit `feat(engine): file access gate helpers`.

### Task 3: Runner — await approval once per reply

**Files:** Modify `src/engine/runner.ts` (RunnerDeps, runCalls, CallOutcome); test `src/engine/runner.fileAccess.test.ts`.

**Interfaces — Produces:** `RunnerDeps.requestFileAccess?(req: FileAccessRequest, signal: AbortSignal): Promise<FileAccessDecision>`; `RunnerDeps.onFileAccessGranted?(): void` (called on `"chat"`). Decisions added to `CallOutcome.decision`: `"allowed_by_user" | "denied_by_user"`.

Turn-level state: `own = ownFilePaths(deps.messages)` (+ relPaths of this turn's successful create/edit results), `gate = fileAccessGateOn(conv, settings)`, `turnDecision?: Promise<FileAccessDecision>`. In each call before `execute()`: if gate and `need !== undefined`: set `callParts[i].status = "waiting"`, `onAssistant`; `turnDecision ??= deps.requestFileAccess ? deps.requestFileAccess({callId, tool, paths}, signal) : Promise.resolve("deny")`; await; aborted → cancelled; deny → `FILE_ACCESS_DENIED` isError; chat → `onFileAccessGranted`, gate off; then status `running`, execute.

- [ ] Step 1: tests (mock adapter as in `runner.agent.test.ts`): `asks once for a batch` (two read_file calls → 1 request), `once allows this reply only`, `chat calls onFileAccessGranted`, `deny returns the denied text and does not run the tool`, `no hook denies`, `project chat never asks`, `own file not gated`, `abort while waiting` (turn ends aborted, no hang).
- [ ] Step 2–4: fail → implement → pass. Step 5: commit `feat(runner): ask before reading existing files`.

### Task 4: Store + UI

**Files:** Modify `src/stores/chat.ts` (ChatLive `fileAccess?: FileAccessRequest`, Run resolver, `answerFileAccess(messageId: string, d: FileAccessDecision): void`, abort clears), `src/ui/chat/AssistantMessage.tsx` (render card), create `src/ui/chat/FileAccessCard.tsx` + test, modify `src/ui/chat/ToolCallCard.tsx` ("waiting" label "Waiting for your OK…"), `src/ui/settings/ToolsTab.tsx` (switch "Ask before reading existing files"), `src/ui/composer/ToolsPopover.tsx` ("Files: allowed for this chat" + Reset).

- [ ] Step 1: tests: card shows paths as text, buttons call `onAnswer` with once/chat/deny, Esc → deny, focus on first button; >5 paths collapse to "and N more". Store: `answerFileAccess` resolves; "chat" persists `params.fileAccess = "allow"` via `useConversations.setParams`. Popover Reset clears it.
- [ ] Step 2–4: fail → implement → pass. Step 5: full gates; commit `feat(ui): file access approval card`.
