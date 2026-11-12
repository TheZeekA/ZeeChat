# Workspace & Projects — Design

Date: 2026-11-13
Status: Draft for review

## Why

Notebooks (the raw-completion scratchpad in the sidebar) isn't pulling its weight and is being removed.
What the user actually wants is what Claude desktop gives them: ask an agent "create me a report on X and
save it as a PDF", and get a **real file** they can open, keep and find again. On top of that they want
**Projects**: a contained space for one piece of work ("The Report") holding its own chats and files,
where the model already knows what's in the project.

## Goals

1. **Remove Notebooks entirely** (UI, store, engine, Rust commands, DB table, docs). Existing notebook
   data is dropped, not migrated — the user confirmed this.
2. **Workspace**: agents in any chat can create files in many formats. Every created file is saved to
   disk in `Documents\ZeeChat Workspace` and appears in the Workspace page.
3. **Workspace page**: clicking *Workspace* in the sidebar shows all files **in the main window** (not a
   dropdown/popover). Clicking a file **opens it in its default Windows app** (PDF reader, Word, Excel…).
4. **In-chat confirmation**: when an agent creates a file, the conversation shows a card confirming the
   file was created and saved to Workspace. The file name is a **clickable link** that opens the file in
   its Windows app.
5. **Projects**: sidebar section → *New Project* → name it → the project opens in the main window. Inside
   it the user can start chats that belong to the project, add their own files, and have agents
   generate and edit files there.
6. **Project-aware model**: in a project chat, the model knows about the project's files without the user
   having to point at them.

## Non-goals (v1)

- In-app preview/editor for files (opening is always the native Windows app).
- Project custom instructions / per-project system prompt (Claude has these; not requested — possible
  follow-up).
- Sharing, syncing or cloud storage.
- The iOS port (`G:\ZeeChat-iOS`) — desktop only.
- Migrating old notebooks.

## Anti-goals (would make this a failure even if it "works")

- Files that only exist inside ZeeChat's database. They must be ordinary files the user can see in File
  Explorer, email, and open in Word/Acrobat.
- Workspace as a dropdown or cramped side list.
- Documents that come out ugly or broken (e.g. a "PDF" that's raw markdown text, a .docx that Word
  repairs on open). Output should look like a properly formatted document.
- Only working with one provider. Must work with every provider ZeeChat supports that does tool calling,
  local models included.
- Project chats cluttering the main chat history.

## Current state (from code survey)

- Tauri 2 + React 19 + zustand; persistence is Rust rusqlite (`src-tauri/src/db.rs`), append-only
  migrations via `SCHEMA_STEPS` + `PRAGMA user_version` (currently v5; v5 created `notebooks`).
- No router: `useUi.view: MainView = "chat" | "notebook"` in `src/stores/ui.ts`, switched in `App.tsx`.
  `useViewSync` forces back to `chat` when `activeId`/`draft` changes.
- Built-in tools: `src/engine/tools/registry.ts` (`BUILTIN_TOOLS`, `BUILTIN_KEYS`), one file per tool,
  `Tool.run()` returns a string (leading `Error:` = failure). Adding one touches `BUILTIN_KEYS`,
  `Settings.tools`, `settingsDefaults.ts`, `ToolsTab`, `ToolsPopover`.
- Tool calls render via `src/ui/chat/ToolCallCard.tsx` (from `AssistantMessage.tsx`).
- System prompt: `src/engine/prompt.ts` `buildSystemPrompt` (must stay byte-stable for prompt caching).
  Knowledge bases inject context via `deps.retrieve` (`runner.ts`); `conversation_kbs` join table is the
  precedent for linking chats to things.
- Reading files exists (`src-tauri/src/files.rs`: pdf, docx, images, text). **Writing documents does
  not**: no pdf/docx/xlsx generation libraries in either `package.json` or `Cargo.toml`.
- Opener capability is scoped to `$APPDATA/**`; only `opener` + `dialog` plugins.
- Full removal inventory for Notebooks is in the appendix.

## Design

### 1. Storage

- **Root folder:** `%USERPROFILE%\Documents\ZeeChat Workspace` (resolve via Tauri `document_dir`).
  Created on first use.
- **General files** (created outside any project) go in the root.
- **Project files** go in `ZeeChat Workspace\<Project Name>\`. Folder name is the sanitized project
  name; renaming a project renames the folder.
- **Database is the index, disk is the truth.** A new `workspace_files` table records each file
  (id, project_id nullable, relative path, display name, format, size, created/updated, originating
  conversation_id nullable, origin `agent|user`, and an optional `source` — see §3). Opening the
  Workspace or a project **rescans its folder** and reconciles: files the user dropped in via Explorer
  appear (origin `user`), files deleted in Explorer disappear from the index. *(Builder's call how/when
  exactly — on view open is sufficient; a filesystem watcher is not required.)*
- **Name collisions:** never overwrite silently on create — append ` (2)`, ` (3)`… Edits overwrite the
  same file by design.
- **Debug builds:** respect `ZEECHAT_DATA_DIR` — when set, put the workspace root under it so smoke tests
  never touch the real Documents folder.

### 2. Database (new migration `SCHEMA_V6`)

- `DROP TABLE notebooks` (and its index).
- `projects` (id, name unique, folder name, created_at, updated_at).
- `workspace_files` as in §1.
- `conversations.project_id` nullable column (FK → projects). A conversation belongs to at most one
  project. *(Column vs join table is the builder's call; a column is simpler since it's 1:1.)*
- Update existing migration tests/asserts per repo convention (see appendix).

### 3. Agent file tools (built-in tools)

New built-in tools, on by default, toggleable in Settings → Tools and the per-chat Tools popover like the
existing ones:

- **`create_file`** — args: file name, format, content. Saves into the current chat's project folder if
  the chat is in a project, else the Workspace root. Returns the saved path/name.
- **`edit_file`** — revise an existing Workspace/project file.
- **`read_file`** — read a Workspace/project file's contents (reuses `files.rs` extraction).
- **`list_files`** — list files in the current project (or Workspace root outside a project).

**Formats in v1:** PDF, Word (.docx), Excel (.xlsx), **PowerPoint (.pptx)**, **images (.png, .svg)**,
CSV, Markdown, plain text, HTML, JSON, and source code files (any text extension). PowerPoint and images
were added at the user's request: they're needed in future and must ship in v1.

**How content becomes a document (decided approach):** the model never writes binary. It supplies
structured text and ZeeChat renders it on the user's machine:

- **PDF and .docx** — model writes **Markdown** (headings, paragraphs, bold/italic, lists, tables, links,
  code blocks). ZeeChat converts it into a properly styled document (sensible fonts, heading sizes,
  margins, page numbers on PDF).
- **.xlsx** — model writes sheets as structured data (sheet name → rows; first row header). ZeeChat
  writes a real workbook (bold header row, sensible column widths).
- **.pptx** — model writes a structured slide deck (deck title; per slide: layout such as title /
  title+bullets / two-column / table / image, title, bullets, optional table, optional image referencing a
  Workspace image file, speaker notes). ZeeChat renders a real PowerPoint file with a clean default theme
  (suggested library: `pptxgenjs`). It must open in PowerPoint without a repair prompt.
- **Images** — the model writes **SVG** (diagrams, charts, illustrations, logos). ZeeChat saves `.svg`
  and/or rasterizes it to `.png` (e.g. via the webview canvas at a sensible resolution such as 2× the SVG
  viewBox). The format argument decides which, and PNG is the default because it opens everywhere.
  *Designer's call:* generating photos through provider image APIs (OpenAI/Gemini image models) is **not**
  in v1 because only some providers offer it. The tool's image argument shape should leave room to add it
  later without breaking anything.
- **Text formats** (CSV, md, txt, html, json, code) — written as-is (UTF-8).

For generated PDF/docx/xlsx/pptx/png, the Markdown/JSON **source is stored in `workspace_files.source`**. That's
how `edit_file` works for binary formats: the model reads the source, supplies a revised version, and
ZeeChat re-renders the file in place. For text formats `edit_file` edits the file directly (builder may
offer find/replace and/or full replacement). For user-added binary files with no stored source (e.g. a
.docx the user dropped in), `edit_file` creates a new version by extracting text → model revises →
re-render; the builder decides whether that overwrites or saves as a new file, but **must not silently
destroy formatting of a user's original file** — saving a new file (e.g. `Report (edited).docx`) is the
safe default.

*Library choice is the builder's.* Suggested: generate in the TypeScript engine with established npm
libraries (e.g. `pdfmake` or similar for PDF, `docx` for Word, `exceljs`/SheetJS for Excel) and write
bytes through a new Rust command; or do it in Rust (`rust_xlsxwriter`, `docx-rs`, a PDF crate). Pick
whichever produces the best-looking output with the least weight. The user-visible bar is the anti-goal
above.

**Safety:** all file tools are confined to the Workspace root (no `..`, no absolute paths, no writes
elsewhere). Path checks happen in Rust. The existing unscoped `write_text_file` command is not reused for
this.

### 4. Opening files

- Open files in their default Windows app from Rust (scope-checked to the Workspace root), or extend the
  opener capability with `$DOCUMENT/ZeeChat Workspace/**`. Builder's call; scope must stay limited to the
  Workspace.
- Also: **Show in Explorer** (reveal & select the file) and **Open folder** (Workspace root or project
  folder).

### 5. In-chat confirmation card

When `create_file` / `edit_file` succeeds, the tool call renders as a **file card** instead of the
generic tool card: file-type icon, file name, "Created and saved to Workspace" (or "Updated", or "Saved
to project *The Report*"). The **file name is a link** that opens the file in its Windows app. A small
secondary "Show in Workspace" action navigates to the Workspace (or project) view with the file
highlighted. If the file was since deleted, the link shows a clear "file no longer exists" state rather
than failing silently. Failures show as normal tool errors.

### 6. Sidebar

Top of the sidebar nav (where `NotebookSection` is now), in this order:

1. **Workspace** — single entry; click → Workspace page in the main window.
2. **Projects** — collapsible section listing projects (most recently updated first) with a **+ New
   Project** action. Click a project → project page in the main window.
3. Chat history as today — **project chats are excluded** from this list.

`MainView` becomes `"chat" | "workspace" | "project"` (+ the active project id). `useViewSync`'s
"jump back to chat" behavior must still work, and opening a project chat goes to the chat view while the
sidebar keeps that project visibly selected.

### 7. Workspace page (main window)

- Header: title, search box, **Open folder** button.
- Files shown as a list/grid (builder's call; list with columns is fine): type icon, name, project (or
  "General"), last modified, size.
- Sort (name, modified, type); filter by project and by type; search by name.
- Click a file → opens in Windows app. Right-click / overflow menu → Open, Show in Explorer, Rename,
  Delete (confirm; send to Recycle Bin rather than permanent delete), **Go to chat** (the chat that made
  it, when known).
- Empty state explaining that files agents create land here, with an example prompt.

### 8. Projects

- **New Project** → name prompt → creates the DB row and folder → opens the project page.
- **Project page (main window):** project name (rename inline), **New chat** button, list of the
  project's chats (title, last updated; open/rename/delete like the sidebar items), and the project's
  files (same row component and actions as the Workspace page) with **Add files** (file dialog) and
  drag-and-drop onto the page. Added files are **copied** into the project folder.
- Chats started from the project page belong to it (`project_id` set). *(v1 doesn't need a "move existing
  chat into project" action; nice-to-have if trivial.)*
- **Delete project:** confirm dialog stating it removes the project's chats and its folder; folder goes to
  the Recycle Bin.

### 9. Model knows the project's files

For chats with a `project_id`, the turn gets a **project context block**:

- Always: project name and a list of every file (name, type, size, modified).
- Small text-readable files (md, txt, csv, json, code, and generated docs via their stored source) are
  included **in full** up to a total budget (suggested ~30k characters; builder may tune per model
  context size). Files over budget, PDFs, and user-added Office files are listed only, and the model is
  told to use `read_file` for them.
- The file tools are always available in project chats (even if globally toggled off? — **builder:
  keep them on in projects**; the whole point of a project is file work).
- Inject via the existing context hook pattern (`deps.retrieve` style) or a dedicated block, keeping
  `buildSystemPrompt` byte-stable so prompt caching still works between turns when files haven't changed.

### 10. Removing Notebooks

Delete every item in the appendix inventory, add `DROP TABLE notebooks` to `SCHEMA_V6`, fix the
dependent tests (`llamaswap.test.ts` imports from `engine/notebook.ts` — move the shared helpers it needs
or rewrite those tests), and remove notebook mentions from README / Product-Retail / screenshots / mock
scripts (README's Ctrl+Enter notebook shortcut too).

## Testing expectations

- Unit (Vitest): each file tool (confinement, collisions, format rendering produces valid files, edit via
  source), project context assembly (budget, listing), sidebar/view switching, file card rendering.
- Rust: V6 migration from a v5 DB (notebooks dropped, new tables present), path confinement, rescan
  reconciliation.
- Smoke: extend `scripts/dev/mock-openai.mjs` with a trigger that makes a `create_file` call (e.g. the
  word "report" → create a PDF) and verify end-to-end with `ZEECHAT_DATA_DIR` set: card appears, file
  exists on disk and opens, Workspace page lists it; repeat inside a project.
- Generated .docx opens in Word without a repair prompt; .xlsx opens in Excel cleanly; .pptx opens in
  PowerPoint cleanly; .png is a valid image of the SVG.

## Decisions settled during review (designer's calls — user to confirm)

1. **Protect hand edits to agent-made files.** Record size + modified time + content hash whenever ZeeChat
   renders a file. Before `edit_file` and before building project context, compare. If the file changed
   outside ZeeChat, the stored `source` is stale: extract text from the real file instead (for context and
   for editing), and save the agent's edit as a **new file** (`Report (edited).docx`) rather than
   overwriting. If unchanged, re-render in place as normal.
2. **Existing "all chats" features.**
   - *Delete all chats* (Data tab) deletes project chats too, but **keeps projects and all files**. Files are
     only removed by deleting them or their project.
   - *Export/Import*: the bundle includes project chats and their project name (bump `ExportBundle`
     version, keep importing v1). On import, a chat's project is matched by name and created if missing
     (DB row + folder; files are not part of the bundle).
   - *Search* includes project chats; opening one shows it in the chat view with its project selected in the
     sidebar.
3. **File-tool boundary.** Project chats are contained: every file tool works only inside that project's
   folder, and file names are relative to it. General (non-project) chats create in the Workspace root and
   may `list_files`/`read_file` anywhere in the Workspace using `Project/file` paths, but `edit_file` only
   touches root-level General files. Rust enforces the boundary per call; tests assert both cases.
4. **Explorer changes to folders.** Disk stays the truth:
   - A new top-level folder in `ZeeChat Workspace` becomes a project on the next rescan.
   - If a project's folder is missing (renamed or deleted in Explorer), the project shows a "folder missing"
     state offering **Recreate folder** or **Remove project**. Its chats are never deleted automatically. A
     renamed folder simply appears as a new project, and the user removes the stale one.
   - Nested subfolders inside a project are allowed: their files are listed with their relative path
     (`drafts/v2.docx`) and are reachable by the file tools.

## Left to the builder

Document-generation libraries and where they run (TS vs Rust); list vs grid layout; rescan mechanics;
exact styling of generated documents (clean, professional default); exact context budget; how `edit_file`
expresses edits for text files; whether "move chat into project" ships in v1.

## Delivery order

1. Remove Notebooks + `SCHEMA_V6` + Workspace storage + file tools + file card + Workspace page.
2. Projects (DB, sidebar section, project page, project chats, project context).

## Appendix: Notebooks removal inventory

Frontend: `src/ui/notebook/` (NotebookSection, NotebookView, NotebookHelp, NotebookView.test);
`src/stores/notebooks.ts` (+test); `src/engine/notebook.ts` (+test; note `llamaswap.test.ts:16,216`
imports `completionBackend`/`completionRequest` from it); `src/engine/ipc.ts:243-252`;
`src/engine/types.ts:355` (`Notebook`); `Sidebar.tsx:8,57`; `App.tsx:12,28-29`; `stores/ui.ts:6`;
`useViewSync.ts`; `AppShell.tsx:22,41`; `SidebarItem.tsx:77`; comment in `engine/slots.ts:92`;
localStorage key `zeechat.notebooksOpen`.
Rust: `src-tauri/src/notebooks.rs`; `lib.rs:12` and `186-190`; doc comment `host/dispatch.rs:6`.
DB: `SCHEMA_V5` stays (append-only); tests `db.rs:1025-1127` (`user_version` asserts, v4→v5 notebook
test), `src-tauri/tests/db_safety.rs:182-183`.
Docs/dev: `README.md:45,163-167,435`, `Product-Retail.md:171-174`, `docs/screenshots/notebook.png`,
`docs/marketing/feature-notebook.png`, `scripts/dev/mock-local.mjs:193,307`.
