# File access safeguards (Workspace) — design

Date: 2026-11-15 · Status: draft for approval · Branch: `feat/app`

## Why

On 2026-11-15 a general chat (Ollama Cloud, `glm-5.3-flash`) lost its history to a context-window bug
(fixed in 1d89c40). Left with only "can you find any in new zealand", the model decided on its own to
call `list_files`, saw the user's "2026 GST" folder of invoices and work orders, tried to read two of
the PDFs, then went on to browse `G:\` through a filesystem MCP server. Nothing the user asked for
needed their files.

ZeeChat let that happen because a chat with the Workspace tool on (the global default) can list and
read **every** existing Workspace file, project files included, with no confirmation. Other assistants
don't work that way:

- ChatGPT / Claude Projects: a project's files exist only inside that project's chats.
- Claude Desktop / Claude Code / Cursor: the user approves tool access (allow once / for this chat), and
  going beyond what the user handed over needs an explicit yes.
- Assistant system prompts: an ambiguous request gets a clarifying question, not a search of the
  user's data.

## Goals

1. **Projects are private to their chats.** A chat outside a project cannot list, read or edit files
   inside a project folder. Because a Workspace rescan turns every top-level folder into a project
   (`rescan`, `(None, None) => insert_project_row`), this means a general chat only reaches the loose
   files at the top level of the Workspace; anything in a folder belongs to that folder's project.
2. **Reading existing files needs the user's OK.** Creating new files stays automatic. The first time a
   reply wants to look at files that already exist, ZeeChat pauses and asks: *Allow this time*,
   *Allow for this chat*, or *Deny*.
3. **The model asks instead of hunting.** Tool descriptions tell it to use the file tools only when the
   user is asking about their files or wants one made, and to ask a clarifying question otherwise.

## Non-goals

- MCP tool approval (filesystem MCP servers stay as they are; see "Later").
- A global "always allow" button (deliberately absent; the setting below covers people who want no prompts).
- Changes to the terminal app: its agent already excludes the Workspace tools (`cli/src/agent/session.ts:1080`).
- Attachments the user adds to a message: those are already explicitly shared and are unaffected.

## Anti-goals (would count as failure even if it "works")

- A back door: any tool path that reads an existing file without the gate (e.g. `create_file`'s pptx
  image slides, `edit_file`).
- Prompt fatigue: asking several times in one reply for the same kind of access, or asking about files
  the same chat just created.
- A pending prompt that blocks Stop, survives the reply being aborted, or leaves the chat stuck.

## Approaches considered

| | Approach | Trade-off |
|---|---|---|
| A (chosen) | **Gate in the runner + scope in Rust.** A small approval hook in `runTurn` asks before gated tool calls run; Rust enforces the project boundary for general chats. | One place decides; works for every tool path; Rust enforcement can't be bypassed by a prompt-injected model. Needs a new inline UI card. |
| B | Gate inside each tool's `run()` | Each tool needs UI access; easy to miss a path (anti-goal). |
| C | Hide `list_files`/`read_file` from general chats entirely | Simplest, but breaks the legitimate "summarise my report.pdf" use. |

Builder-check outcome (my call, flagged to the user): general chats see top-level loose files only (see
§1), rather than adding a "real project vs. auto-registered folder" flag, which would need a schema
change and blur the project boundary the goal asks for.

The user asked for the recommended good-practice option on every decision (A, with the answer set
*Allow this time / Allow for this chat / Deny*).

## Design

### 1. Project boundary (Rust, `src-tauri/src/workspace.rs`)

- Rule: a **general** chat's tools read only single-segment paths (top-level loose files), the same rule
  writes already follow. Any path inside a folder is refused with
  `"that file is in the project \"<folder>\"; open it from that project's chats"`. Treating every folder
  this way (not only folders that already have a `projects` row) keeps behaviour identical before and
  after the next rescan registers a new folder as a project.
- Where: only the chat-tool read paths, `read_file` and `read_bytes` (via `existing_file`, or a check
  before it). **Not** in `resolve` generally: the Workspace screen's rename/delete (`existing_by_id`,
  `rename_file`, `trash_file`) also call it for project files and must keep working.
- `list_files`: the TS tool passes `{ kind: "general" }` instead of `null`, so Rust uses the existing
  `WHERE project_id IS NULL` branch. Remove the "A general chat may read anywhere" comment.
- Tests: general read of a top-level file works; general read of `Folder/x.pdf` fails (with and without
  a `projects` row for `Folder`); project-scope reads unchanged; Workspace-screen rename/delete of a
  project file still works.

### 2. Approval gate

**What is gated** — in a **general** chat (no `projectId`):

| Tool call | Gated? |
|---|---|
| `list_files` | yes |
| `read_file`, `edit_file` on a path | yes, unless this chat created or edited that file (see below) |
| `create_file` with a pptx `image` slide | yes for each image path not created/edited by this chat |
| `create_file` otherwise | no |
| anything in a **project** chat | no (the user chose that project's files by opening the chat) |

"Created or edited by this chat": any `FileToolResult` (first-line JSON of `create_file`/`edit_file`
results, `parseFileToolResult`) in the conversation's history, matched by `relPath`. Collected once per
turn from `deps.history` and extended as the turn's own create/edit calls succeed.

**When it asks** — at most once per reply. The first gated call in a reply triggers the prompt; the
answer applies to every other gated call in the same reply (parallel calls in the batch wait on the same
prompt). Then:

- *Allow this time* — gated calls run for the rest of this reply; the next reply asks again.
- *Allow for this chat* — stored on the conversation: `conv.params.fileAccess = "allow"` (persisted like
  other per-chat params). No more prompts in this chat.
- *Deny* — every gated call in this reply returns
  `Error: The user declined access to their existing files. Don't try again in this reply; if you need something from their files, ask them.`
  For the rest of the reply further gated calls get the same error without asking again (a per-reply
  flag in the runner; the existing repeat guard only covers web_search/fetch_url and retries failures,
  so it is not used for this). The next reply asks again if needed.
- Stop / abort while the prompt is open → the prompt closes, pending calls end as `cancelled`
  (same path as today's queued calls).

**Setting** — Settings → Tools → Workspace files: a switch *"Ask before reading existing files"*
(`settings.tools.workspace.askBeforeReading`, default **on**). Off = today's behaviour (no prompts),
project boundary still applies.

**Per-chat revoke** — the chat's Tools popover shows "Files: allowed for this chat" with a *Reset* link
when `conv.params.fileAccess === "allow"`; Reset clears it.

**Engine API** (`src/engine/runner.ts`):

```ts
// RunnerDeps
requestFileAccess?(req: FileAccessRequest, signal: AbortSignal): Promise<FileAccessDecision>;

interface FileAccessRequest { callId: string; tool: string; paths: string[] } // paths: [] for list_files
type FileAccessDecision = "once" | "chat" | "deny";
```

- The check sits in the per-call block next to `guard.check` (runner.ts ~806), before `execute()`.
- No hook supplied (tests, headless callers) → treat as `deny` when gating applies. Safe default.
- `"chat"` → the runner calls a new `deps.onConversationParams({ fileAccess: "allow" })` (or the store
  handles it inside the hook — builder's call) and stops gating for the rest of the turn.
- The decision appears in tool diagnostics (`decision: "denied_by_user"` / `"allowed_by_user"`).

**UI** (`src/stores/chat.ts`, `src/ui/chat/`):

- The chat store implements `requestFileAccess`: puts a pending request in per-run live state and
  resolves the promise when a button is pressed (or rejects/cancels on abort).
- A new `FileAccessCard` renders inline at the waiting tool call (inside `ToolCallCard` / `FileToolCard`
  area of the streaming assistant message):

  ```
  ┌──────────────────────────────────────────────────────────┐
  │ 🔒  The model wants to look at your existing files       │
  │     list_files · read_file "2026 GST/SIHD7436155.pdf"    │
  │     [Allow this time]  [Allow for this chat]  [Deny]     │
  └──────────────────────────────────────────────────────────┘
  ```

  Keyboard reachable; focus moves to it when it appears; Esc = Deny. Paths are shown as plain text
  (never rendered as Markdown/HTML). Long path lists collapse to "and N more".
- Compare mode: each lane's run asks independently; *Allow for this chat* from any lane covers the others
  from their next gated call on.
- The tool call's status while waiting: `"waiting"` (new `ToolCallStatus` value), shown as
  "Waiting for your OK…".

### 3. Tool wording (`src/engine/tools/workspaceFiles.ts`)

Append to `list_files` and `read_file` descriptions:

> Only use this when the user asks about their files or refers to a file. Never search the user's files
> to work out what an unclear request means: ask the user instead.

`create_file` is unchanged (its current "use this whenever the user asks for a document…" is correct).

## Constraints

- Line endings: `runner.ts` / `runner.test.ts` are CRLF, most other files LF; some mix — check
  `git diff --stat` after edits.
- Vitest suite (~2,570 tests) and `cargo test` must stay green; `npx tsc --noEmit` clean.
- No DB schema change: `fileAccess` lives in the existing `conversations.params` JSON; the setting in
  the existing settings JSON (defaults merge in `settingsDefaults.ts`).

## Testing

- Rust: project boundary cases above.
- Engine (`runner.agent.test.ts` style, mocked adapter):
  gated call prompts once per reply for a batch; `once` / `chat` / `deny` behaviour; files created
  earlier in the chat aren't gated; pptx image path is gated; project chat never prompts; setting off
  never prompts; no hook → deny; abort while waiting → cancelled, no hang.
- UI: `FileAccessCard` buttons resolve the request; Esc denies; Tools popover reset clears `fileAccess`.
- Manual smoke (mock-openai agent scenario): general chat asking "what's in my workspace?" shows the card.

## Left to the builder

- Exact component placement inside the assistant message and styling (follow `FileToolCard`).
- Whether `"chat"` is persisted via a runner callback or inside the store's hook.
- Error wording for the Rust project-boundary rejection (keep it short and model-readable).

## Later (not in this change)

- Reuse `requestFileAccess`'s card for **MCP tool approval** (per server: allow this time / for this chat
  / deny, with "always allow" for read-only tools), which would cover the filesystem MCP servers.
