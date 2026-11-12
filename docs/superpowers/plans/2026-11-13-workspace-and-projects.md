# Workspace & Projects Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace Notebooks with a Workspace of real, agent-generated files (PDF, Word, Excel, PowerPoint, images, text) stored in `Documents\ZeeChat Workspace`, plus Projects that hold their own chats and files and are known to the model.

**Architecture:** Rust owns the disk: a new `workspace.rs` (root folder, path confinement, writes, rescan, open/reveal/trash) and `projects.rs` (CRUD and folders), indexed in SQLite schema v6. The TypeScript engine renders documents from model-written Markdown/JSON/SVG using npm libraries (`src/engine/docs/`) and sends bytes to Rust. Four built-in tools (`create_file`, `edit_file`, `read_file`, `list_files`) drive it. The UI gains `workspace` and `project` main views, a file card in chat, and a Projects sidebar section. Project files reach the model through the existing `deps.retrieve` hook.

**Tech Stack:** Tauri 2, Rust (rusqlite, `sha2`, `trash`, `tauri-plugin-opener` Rust API), React 19 + zustand, Vitest. New npm dependencies: `pdfmake`, `docx`, `exceljs`, `pptxgenjs`; `remark-parse`, `remark-gfm` and `unified` move into `dependencies`.

**Spec:** `docs/superpowers/specs/2026-11-13-workspace-and-projects-design.md`

## Global Constraints

- Workspace root: `%USERPROFILE%\Documents\ZeeChat Workspace` (Tauri `document_dir()` + `ZeeChat Workspace`). Debug builds with `ZEECHAT_DATA_DIR` set use `<ZEECHAT_DATA_DIR>\workspace` instead.
- Files must be ordinary files on disk. The database is only an index; the disk is the truth.
- Clicking a file anywhere opens it in its default Windows app.
- Create never overwrites. Collisions get ` (2)`, ` (3)`… before the extension. Edits overwrite in place, except when the file was hand-edited (see Task 7).
- v1 formats: `pdf docx xlsx pptx png svg csv md txt html json` plus any code/text extension.
- The model never writes binary. Markdown is the source for pdf/docx. JSON sheets for xlsx. JSON slides for pptx. SVG for png/svg.
- Every file tool path check happens in Rust. Do not reuse the unscoped `write_text_file` command.
- Project chats: tools are confined to the project folder. General chats: create and edit only root-level files; list and read anywhere in the Workspace using `Project/file` paths.
- Deleting a file or project sends it to the Recycle Bin.
- `buildSystemPrompt` must stay byte-stable. Project context goes through `deps.retrieve`, never the system prompt.
- Project chats never appear in the sidebar chat history.
- Migrations are append-only: `SCHEMA_V5` stays untouched.
- Generated .docx, .xlsx and .pptx files must open in Word, Excel and PowerPoint without a repair prompt.

## Review Focus

1. **Unsafe or illegal file names from the model** (`CON.pdf`, `a<b>.docx`, `../x`, `C:\x`, trailing dot or space, `file:stream`). Expected: the name is sanitized or rejected with a clear `Error:` and nothing is written outside the scope. Covered by tests in Task 3.
2. **The file is open in Word or Excel when `edit_file` runs** (Windows sharing violation). Expected: a clear `Error: … is open in another app; close it and try again`, and the DB row is unchanged. Covered by a test in Task 3 (simulated with a read-only file).
3. **Non-ASCII text** (macrons such as "Māori", accents, CJK) in file names and document content. Expected: names are kept and content renders, not tofu boxes. pdfmake's Roboto covers Latin-extended, and CJK falls back without crashing. Covered by tests in Tasks 5 and 3.
4. **The format argument disagrees with the name** (`name: "report.docx", format: "pdf"`). Expected: format wins and the extension is replaced (`report.pdf`). Covered by a test in Task 7.
5. **The Workspace root or a project folder is deleted while the app runs.** Expected: the next write recreates the root. A project folder that is missing shows the "folder missing" state, and a tool call returns `Error: project folder is missing`. Covered by tests in Tasks 4 and 11.

---

## Phase A — Remove Notebooks, build Workspace

### Task 1: Remove Notebooks

**Files:**
- Delete: `src/ui/notebook/` (whole dir), `src/stores/notebooks.ts`, `src/stores/notebooks.test.ts`, `src/engine/notebook.ts`, `src/engine/notebook.test.ts`, `src-tauri/src/notebooks.rs`, `docs/screenshots/notebook.png`, `docs/marketing/feature-notebook.png`
- Modify: `src/ui/layout/Sidebar.tsx:8,57`, `src/App.tsx:12,28-29`, `src/stores/ui.ts:5-6`, `src/ui/useViewSync.ts` (comment), `src/ui/layout/AppShell.tsx`, `src/engine/ipc.ts:4,243-252`, `src/engine/types.ts:355` (`Notebook`), `src/engine/slots.ts:92` (comment), `src/engine/llamaswap.test.ts:16,216-220` (delete the import and the test case that uses `completionBackend`/`completionRequest`), `src-tauri/src/lib.rs:12,186-190`, `src-tauri/src/host/dispatch.rs:6` (comment), `README.md:45,163-167,435`, `Product-Retail.md:171-174`, `scripts/dev/mock-local.mjs:193,307`

**Interfaces:**
- Produces: `MainView = "chat"` for now. Task 9 widens it. No notebook symbols remain.

- [ ] **Step 1:** Delete the files and edit the references above. `App.tsx` renders `<ChatView …/>` unconditionally. Keep `useViewSync` (Task 9 reuses it). AppShell always shows `<Header/>` while `view === "chat"`.
- [ ] **Step 2:** Check that no references remain. Run: `git grep -n -i "notebook" -- src src-tauri/src scripts README.md Product-Retail.md`. Expected: only `db.rs` (SCHEMA_V5 and its tests) matches.
- [ ] **Step 3:** Run `npm run typecheck && npm test` and `cd src-tauri && cargo test`. Expected: PASS. The db tests still expect v5, so they are untouched.
- [ ] **Step 4:** Commit: `git commit -am "refactor: remove Notebooks"` (also stage the deletions with `git add -A`).

### Task 2: Schema v6 — projects, workspace files, conversation project

**Files:**
- Modify: `src-tauri/src/db.rs` (add `SCHEMA_V6`, the `SCHEMA_STEPS` array becomes `[&str; 6]`, `Conversation.project_id`, `CONVERSATION_COLS`, `row_to_conversation`, create/update conversation SQL, and tests at `:1018-1130`), `src-tauri/tests/db_safety.rs:182-183`, `src/engine/types.ts` (`Conversation.projectId?: string`)

**Interfaces:**
- Produces: tables `projects(id TEXT PK, name TEXT NOT NULL, folder TEXT NOT NULL UNIQUE COLLATE NOCASE, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`. `workspace_files(id TEXT PK, project_id TEXT REFERENCES projects(id) ON DELETE CASCADE, rel_path TEXT NOT NULL UNIQUE COLLATE NOCASE, name TEXT NOT NULL, format TEXT NOT NULL, size INTEGER NOT NULL, mtime INTEGER NOT NULL, rendered_hash TEXT, ext_modified INTEGER NOT NULL DEFAULT 0, conversation_id TEXT REFERENCES conversations(id) ON DELETE SET NULL, origin TEXT NOT NULL, source TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`. `ALTER TABLE conversations ADD COLUMN project_id TEXT REFERENCES projects(id) ON DELETE SET NULL`. `DROP INDEX idx_notebooks_updated; DROP TABLE notebooks;`. Index `idx_conversations_project ON conversations(project_id)`.
- Rust `Conversation.project_id: Option<String>` (`serde(default, skip_serializing_if = "Option::is_none")`), and TS `Conversation.projectId?: string`. `create_conversation` writes it and `update_conversation` writes it.
- `rel_path` always uses `/`, relative to the Workspace root (for example `The Report/drafts/v2.docx` or `Q3.pdf`).

- [ ] **Step 1: Write failing tests** in `db.rs` tests:
  - `migrates_v5_database_to_v6_dropping_notebooks`: build v1..v5, insert a notebook row, open the DB. Assert `user_version == 6`, `notebooks` is absent (`sqlite_master`), and `projects` and `workspace_files` exist.
  - `conversation_project_id_round_trips`: create with `project_id: Some(p)`, then get and assert it is equal. `update_conversation` with `None` clears it.
  - Change every `assert_eq!(user_version(&db), 5)` to `6`. Replace `migrates_v4_database_to_notebooks…` with `migrates_v4_database_to_v6`, which asserts `projects` exists. Update `db_safety.rs:182-183` so the failing step is v6 (for example, pre-create a `projects` table so the v6 step fails and rolls back, then assert `user_version` stays 5).
- [ ] **Step 2:** Run `cd src-tauri && cargo test db`. Expected: FAIL.
- [ ] **Step 3:** Implement the schema, struct field and SQL.
- [ ] **Step 4:** Run `cargo test` and `npm run typecheck`. Expected: PASS.
- [ ] **Step 5:** Commit `feat(db): schema v6 for projects and workspace files`.

### Task 3: Rust workspace core — root, scopes, confinement, writes, reads

**Files:**
- Create: `src-tauri/src/workspace.rs`
- Modify: `src-tauri/src/lib.rs` (`pub mod workspace;` and register the commands), `src-tauri/Cargo.toml` (`sha2 = "0.10"`)
- Test: in-module `#[cfg(test)]` using `tempfile` and `Db::open_in_memory()`

**Interfaces:**
- Produces (Rust, all `serde(rename_all = "camelCase")`):
  - `#[serde(tag = "kind", rename_all = "lowercase")] enum Scope { General, Project { id: String } }`
  - `enum Access { Read, Write }`
  - `struct WsFile { id, project_id: Option<String>, rel_path, name, format, size: u64, mtime: i64, ext_modified: bool, has_source: bool, conversation_id: Option<String>, origin: String /* "agent"|"user" */, created_at: i64, updated_at: i64 }`
  - `pub fn workspace_root(app) -> AppResult<PathBuf>`, which creates the folder if missing. Tests use the inner `fn root_from(base: Option<PathBuf>, documents: PathBuf) -> PathBuf`.
  - `pub fn sanitize_name(name: &str) -> AppResult<String>` replaces `<>:"/\|?*` and control characters with `-`, trims trailing dots and spaces, prefixes `_` to the Windows reserved stems (`CON PRN AUX NUL COM1-9 LPT1-9`), and rejects an empty result. Unicode is kept.
  - `pub fn resolve(root: &Path, db: &Db, scope: &Scope, rel: &str, access: Access) -> AppResult<(PathBuf, String /*rel_path*/)>` rejects absolute paths, drive letters, `..` segments and `:`, and normalizes `\` to `/`. Project scope maps `rel` under that project's folder and errors `project folder is missing` if the folder is absent. General scope with Write allows only single-segment paths. General scope with Read allows any path under the root.
  - `pub fn unique_rel(root, rel) -> String` handles the ` (2)` suffixing.
  - Commands:
    - `workspace_root_path() -> String`
    - `workspace_write(scope, path, data_b64, mode: "create"|"overwrite", source: Option<String>, conversation_id: Option<String>) -> WsFile`. `create` uniquifies and inserts the row with origin `agent`. `overwrite` requires an existing row/file. It stores `rendered_hash` (sha256 hex of the bytes), `ext_modified = 0`, size and mtime.
    - `workspace_read(scope, path) -> WsRead { file: WsFile, text: String, source: Option<String> }`. `text` comes from `files::extract` (pdf/docx/text). xlsx and pptx come back as plain text from their XML (`files.rs` gets a small sheet/slide text extractor). Images return text `"(image)"`.
    - `workspace_read_bytes(scope, path) -> String` (base64) is used by `renderPptx` to embed Workspace images.
    - `workspace_list(scope: Option<Scope>) -> Vec<WsFile>`. `None` means all.
  - Write failures with Windows sharing or permission errors map to `AppError::io("<name> is open in another app; close it and try again")`.

- [ ] **Step 1: Write failing tests:** `sanitize_rejects_and_fixes_names` (`CON.pdf→_CON.pdf`, `a<b>.docx→a-b-.docx`, `"  "` is an error, `Māori report.pdf` is unchanged); `resolve_confines_scopes` (General+Write `Proj/x.md` is an error; General+Read `Proj/x.md` is OK; Project+Read `../Other/x.md` is an error; `C:\x` is an error; `a:b` is an error); `create_never_overwrites` (two creates of `r.pdf` give `r.pdf` and `r (2).pdf`); `overwrite_updates_hash_and_clears_ext_modified`; `write_to_readonly_file_reports_open_in_another_app` (set the file read-only, call overwrite, assert the message, assert the row is unchanged); `root_is_recreated_when_deleted`.
- [ ] **Step 2:** Run `cargo test workspace`. Expected: FAIL.
- [ ] **Step 3:** Implement. Register `workspace_root_path`, `workspace_write`, `workspace_read`, `workspace_read_bytes` and `workspace_list` in `lib.rs`.
- [ ] **Step 4:** Run `cargo test`. Expected: PASS.
- [ ] **Step 5:** Commit `feat(workspace): confined file store in Rust`.

### Task 4: Rust rescan, open, reveal, rename, trash

**Files:**
- Modify: `src-tauri/src/workspace.rs`, `src-tauri/src/lib.rs`, `src-tauri/Cargo.toml` (`trash = "5"`)

**Interfaces:**
- Consumes: Task 3.
- Produces commands:
  - `workspace_rescan(scope: Option<Scope>) -> Vec<WsFile>` reconciles disk and index:
    - root-level files become General;
    - each top-level directory with no `projects.folder` match gets a new project row (name = folder name);
    - files inside project folders are found recursively;
    - new files get a row with origin `user`;
    - rows whose file is gone are deleted;
    - files whose size or mtime changed are re-hashed, and if `rendered_hash` is set and differs, `ext_modified = 1` and the size/mtime are updated.
  - `workspace_open(id)`: `app.opener().open_path(path, None::<&str>)`.
  - `workspace_reveal(id: Option<String>, project_id: Option<String>)`: reveals the file with `reveal_item_in_dir`, or opens the project folder or the root with `open_path`.
  - `workspace_rename(id, new_name) -> WsFile`: sanitizes and keeps the extension.
  - `workspace_trash(id)`: `trash::delete` plus deleting the row.
  - All of these use the Rust opener API, so `capabilities/default.json` stays unchanged.

- [ ] **Step 1: Write failing tests:** `rescan_adds_user_files_and_removes_missing`; `rescan_turns_new_top_level_folder_into_project`; `rescan_lists_nested_project_files_with_relative_path` (`Proj/drafts/v2.docx`); `rescan_flags_hand_edited_generated_file` (write via `workspace_write` with a source, then change the bytes on disk, rescan, and assert `ext_modified`); `rescan_ignores_unchanged_files_without_rehash` (assert via a counter or that the mtime is unchanged); `rename_keeps_extension_and_sanitizes`.
- [ ] **Step 2:** Run `cargo test workspace`. Expected: FAIL.
- [ ] **Step 3:** Implement and register the commands.
- [ ] **Step 4:** Run `cargo test`. Expected: PASS.
- [ ] **Step 5:** Commit `feat(workspace): rescan, open, reveal, rename, trash`.

### Task 5: Document renderers — Markdown → PDF and DOCX

**Files:**
- Create: `src/engine/docs/markdown.ts` (Markdown → a small block AST), `src/engine/docs/pdf.ts`, `src/engine/docs/docx.ts`, tests next to each file
- Modify: `package.json` (add `pdfmake`, `docx`, `@types/pdfmake`; move `remark-parse` and `unified` to `dependencies`)

**Interfaces:**
- Produces:
  - `type DocBlock = {kind:"heading";level:1|2|3|4;inlines:Inline[]} | {kind:"para";inlines:Inline[]} | {kind:"list";ordered:boolean;items:Inline[][]} | {kind:"table";header:Inline[][];rows:Inline[][][]} | {kind:"code";text:string} | {kind:"quote";inlines:Inline[]} | {kind:"rule"}`
  - `type Inline = {text:string;bold?:boolean;italic?:boolean;code?:boolean;link?:string}`
  - `parseMarkdown(md: string): DocBlock[]` (remark-parse + remark-gfm; nested lists are flattened to one level with indentation).
  - `renderPdf(md: string, title: string): Promise<Uint8Array>` (pdfmake: Roboto, A4, 2 cm margins, H1 22 pt / H2 17 / H3 14, body 11, page numbers "n / N" in the footer, tables with a header fill).
  - `renderDocx(md: string, title: string): Promise<Uint8Array>` (`docx` Packer: Calibri 11, built-in Heading1–3 styles, real Word lists and tables, hyperlinks).

- [ ] **Step 1: Write failing tests:** `parseMarkdown` maps heading, para with bold/italic/link, ordered and unordered lists, a GFM table and a code block to the expected `DocBlock[]`; `renderPdf` output starts with `%PDF-` and the extracted text (or pdfmake doc-definition snapshot) contains "Māori"; `renderDocx` output is a zip with `word/document.xml` containing `Heading1` and the text "Māori", and `[Content_Types].xml` is present.
- [ ] **Step 2:** Run `npx vitest run src/engine/docs`. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run the tests. Expected: PASS.
- [ ] **Step 5:** Commit `feat(docs): markdown to PDF and Word`.

### Task 6: Renderers — XLSX, PPTX, SVG/PNG

**Files:**
- Create: `src/engine/docs/xlsx.ts`, `src/engine/docs/pptx.ts`, `src/engine/docs/image.ts`, `src/engine/docs/index.ts`, tests next to each file
- Modify: `package.json` (`exceljs`, `pptxgenjs`)

**Interfaces:**
- Produces:
  - `type SheetSpec = { name: string; rows: (string|number|boolean|null)[][] }`
  - `renderXlsx(sheets: SheetSpec[]): Promise<Uint8Array>` (bold first row, frozen header, column width = min(60, max cell length + 2)).
  - `type SlideSpec = { layout: "title"|"bullets"|"two-column"|"table"|"image"; title: string; subtitle?: string; bullets?: string[]; right?: string[]; table?: string[][]; image?: string /* workspace rel path of a png/svg */; notes?: string }`
  - `type DeckSpec = { title: string; slides: SlideSpec[] }`
  - `renderPptx(deck: DeckSpec, loadImage: (rel: string) => Promise<{data: string /*data URL*/}>): Promise<Uint8Array>` (pptxgenjs, 16:9, one clean default theme).
  - `svgToPng(svg: string, scale = 2): Promise<Uint8Array>` uses the webview canvas. Tests inject a fake via `setRasterizer(fn)`.
  - `validateSvg(svg: string): string` requires a root `<svg`, strips `<script>` and `on*=` attributes, and returns the cleaned SVG or throws.
  - `index.ts`: `type FileFormat = "pdf"|"docx"|"xlsx"|"pptx"|"png"|"svg"|"text"`, `formatOf(name: string, format?: string): {format: FileFormat; ext: string}`, `render(format, payload): Promise<{bytes: Uint8Array; source?: string}>`. The source is the Markdown or `JSON.stringify(spec)` / SVG for generated binaries, and is undefined for text.

- [ ] **Step 1: Write failing tests:** the xlsx zip has `xl/worksheets/sheet1.xml` with the header text and a bold style; the pptx zip has `ppt/slides/slide2.xml` containing the bullet text and `ppt/notesSlides/` when notes are given; `validateSvg` strips `<script>`, and non-SVG throws; `formatOf("report.docx","pdf")` returns `{format:"pdf",ext:"pdf"}`, `formatOf("data.csv")` returns `{format:"text",ext:"csv"}`, and an unknown binary extension like `x.exe` throws.
- [ ] **Step 2:** Run the tests. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run the tests. Expected: PASS.
- [ ] **Step 5:** Commit `feat(docs): Excel, PowerPoint and image rendering`.

### Task 7: The four file tools

**Files:**
- Create: `src/engine/tools/workspaceFiles.ts` (+ test), `src/engine/workspace.ts` (IPC wrappers)
- Modify: `src/engine/tools/types.ts` (`ToolContext.conversation?: { id: string; projectId?: string }`), `src/engine/runner.ts:812` (pass `conversation: { id: deps.conv.id, projectId: deps.conv.projectId }`), `src/engine/tools/registry.ts` (`BuiltinToolKey` + `"workspace"`; map all four names → `"workspace"`; add the tools to `BUILTIN_TOOLS`; `defaultToolSelection` adds `workspace`), `src/engine/types.ts` (`Settings.tools.workspace: { enabled: boolean }`, `ToolSelection.workspace?: boolean`), `src/engine/settingsDefaults.ts` (`workspace: { enabled: true }`), `src/ui/settings/ToolsTab.tsx` (a "Workspace files" row), `src/ui/composer/ToolsPopover.tsx` (a row with the `FolderOpen` icon), `src/engine/prompt.ts` (`TOOL_GUIDANCE` gets one sentence: "Use create_file when the user asks for a document, spreadsheet, presentation, image or file; write PDF/Word content as Markdown.")

**Interfaces:**
- Consumes: Task 3 and Task 4 commands, Task 6 `render`/`formatOf`.
- Produces:
  - `workspace` IPC object: `write`, `read`, `list`, `rescan`, `open`, `reveal`, `rename`, `trash`, `rootPath`, using the `Scope` and `WsFile` TS types mirrored in `src/engine/types.ts`.
  - `scopeFor(ctx: ToolContext): Scope` returns the project scope if `ctx.conversation?.projectId`, otherwise general.
  - Tool definitions:
    - `create_file {name: string, format?: enum, content?: string, sheets?: SheetSpec[], deck?: DeckSpec}`
    - `edit_file {path: string, content?, sheets?, deck?, find?: string, replace?: string}`
    - `read_file {path: string}`
    - `list_files {}`
  - Successful create/edit results are JSON: `{"ok":true,"action":"created"|"updated"|"saved_copy","fileId","name","relPath","project":string|null}`, followed by a newline and a short sentence for the model.
  - `parseFileToolResult(result?: string): FileToolResult | undefined` is exported for the card.
- Rules:
  - When `format` disagrees with the extension, the extension follows the format.
  - For `edit_file` on a generated file with `ext_modified`, or on a user file with no source: write a new file named `<stem> (edited).<ext>` with mode `create` and action `saved_copy`. Never overwrite.
  - `find`/`replace` applies only to text formats and to the stored source, and returns `Error: text not found` when there is no match.
  - `read_file` returns `source` when it is present and the file isn't `ext_modified`; otherwise it returns the extracted `text`, truncated to 60,000 characters with a note.

- [ ] **Step 1: Write failing tests** (mock `invoke` the way existing tool tests do): `create_file` with `{name:"report.docx",format:"pdf",content:"# Hi"}` writes `report.pdf` with a pdf payload and the general scope, and the result parses to `action:"created"`; in a project chat the scope is `{kind:"project",id}`; `edit_file` on an `ext_modified` docx writes `X (edited).docx` with action `saved_copy`; `find`/`replace` with a missing text gives `Error: text not found`; `read_file` prefers source unless `ext_modified`; `list_files` formats lines `relPath · format · size · modified`; registry: with `tools.workspace.enabled=false` the four tools are absent from `enabledTools`.
- [ ] **Step 2:** Run `npx vitest run src/engine/tools`. Expected: FAIL.
- [ ] **Step 3:** Implement. Update `prompt.test.ts` expectations for the new `TOOL_GUIDANCE` sentence.
- [ ] **Step 4:** Run `npm run typecheck && npm test`. Expected: PASS.
- [ ] **Step 5:** Commit `feat(tools): create, edit, read and list workspace files`.

### Task 8: File card in chat

**Files:**
- Create: `src/ui/chat/FileToolCard.tsx` (+ test)
- Modify: `src/ui/chat/AssistantMessage.tsx:119-120`

**Interfaces:**
- Consumes: `parseFileToolResult`, `workspace.open`, `useUi.openWorkspace` (from Task 9; until then, guard it with optional chaining, or do Task 9 first if you prefer — the order between 8 and 9 is free).
- Produces: `<FileToolCard part={p} />` for `create_file`/`edit_file` parts with `status === "done"`. Other statuses still use `ToolCallCard`.

- [ ] **Step 1: Write failing tests:**
  - a done `create_file` part renders the file name as a button and the text "Created and saved to Workspace";
  - project files show "Saved to project The Report";
  - the `saved_copy` action shows "Saved as a copy — the original was edited outside ZeeChat";
  - clicking the name calls `workspace.open(fileId)`;
  - when `open` rejects with not-found, the card shows "This file no longer exists";
  - "Show in Workspace" calls `openWorkspace(fileId)`.
- [ ] **Step 2:** Run the tests. Expected: FAIL.
- [ ] **Step 3:** Implement. Use the file-type icon from lucide (`FileText`, `FileSpreadsheet`, `Presentation`, `FileImage`, `FileCode`).
- [ ] **Step 4:** Run the tests. Expected: PASS.
- [ ] **Step 5:** Commit `feat(chat): file card for created files`.

### Task 9: Views, the Workspace sidebar entry, and the Workspace page

**Files:**
- Create: `src/stores/workspace.ts` (+ test), `src/ui/workspace/WorkspaceView.tsx` (+ test), `src/ui/workspace/FileRow.tsx` (shared with the project page)
- Modify: `src/stores/ui.ts`, `src/App.tsx`, `src/ui/layout/AppShell.tsx`, `src/ui/layout/Sidebar.tsx`

**Interfaces:**
- Produces:
  - `MainView = "chat" | "workspace" | "project"`.
  - `useUi` adds `activeProjectId?: string`, `highlightFileId?: string`, `openWorkspace(highlight?: string)`, `openProject(id: string)`.
  - `useWorkspace` store: `files: WsFile[]`, `loading`, `refresh(scope?)` (calls rescan), `open(id)`, `reveal(id?)`, `rename(id, name)`, `trash(id)`.
  - `<FileRow file onOpen onReveal onRename onTrash onGoToChat />`.
- Page:
  - header "Workspace", a search input, and an **Open folder** button;
  - columns: type icon, name, project (or "General"), modified, size;
  - sort by name, modified or type (default modified, newest first);
  - filters for project and type;
  - clicking a row opens the file;
  - the row menu has Open, Show in Explorer, Rename, Delete (with a confirm: "Move to Recycle Bin?") and Go to chat (only when `conversationId` is set);
  - `highlightFileId` scrolls to the row and highlights it;
  - empty state text: "Files your agents create will appear here. Try: “Write a one-page report on … and save it as a PDF.”"
- Sidebar: a **Workspace** item at the top of the nav (`FolderOpen` icon), active when `view === "workspace"`. AppShell hides `<Header/>` unless `view === "chat"` (as today).

- [ ] **Step 1: Write failing tests:**
  - clicking Workspace in the sidebar sets `view` to `workspace` and renders the page in the main area;
  - the page calls `rescan` on mount and lists the rows;
  - search filters by name;
  - the project filter works;
  - clicking a row calls `open`;
  - Delete confirms and then calls `trash`;
  - opening a chat from the sidebar returns to `chat` (useViewSync).
- [ ] **Step 2:** Run the tests. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run `npm run typecheck && npm test`. Expected: PASS.
- [ ] **Step 5:** Commit `feat(ui): Workspace page`.

### Task 10: Smoke test for Workspace

**Files:**
- Modify: `scripts/dev/mock-openai.mjs` (when tools are offered and the message contains "report", return a `create_file` call `{name:"Mock Report",format:"pdf",content:"# Mock Report\n\nHello **Māori** world."}`; after the tool result, reply "Done."), `scripts/dev/README.md` (document the trigger)

- [ ] **Step 1:** Start the app with `ZEECHAT_DATA_DIR` set to a scratch folder and the mock provider (see `scripts/dev/README.md`). Send "make a report".
- [ ] **Step 2:** Verify:
  - the file card appears (screenshot via `shot.ps1`);
  - `<ZEECHAT_DATA_DIR>\workspace\Mock Report.pdf` exists and starts with `%PDF-`;
  - clicking the name opens the PDF reader;
  - the Workspace page lists the file.
- [ ] **Step 3:** Commit `test(dev): mock trigger for create_file`.

## Phase B — Projects

### Task 11: Rust projects

**Files:**
- Create: `src-tauri/src/projects.rs`
- Modify: `src-tauri/src/lib.rs`, `src-tauri/src/db.rs` (`delete_all_conversations` stays unchanged in behaviour; add a test that projects and workspace rows survive it)

**Interfaces:**
- Produces:
  - `Project { id, name, folder, created_at, updated_at, folder_missing: bool }`.
  - `project_list() -> Vec<Project>`: newest `updated_at` first, with `folder_missing` computed against disk.
  - `project_create(name) -> Project`: sanitizes the folder name; a duplicate name (case-insensitive) is an error ("A project named X already exists").
  - `project_rename(id, name) -> Project`: renames the folder and rewrites the `rel_path` prefix of its `workspace_files` rows in one transaction.
  - `project_delete(id)`: deletes the project's conversations through the same path as `delete_conversation`, trashes the folder, and deletes the row (which cascades the files).
  - `project_recreate_folder(id)`.
  - `project_touch(id)` sets `updated_at`.

- [ ] **Step 1: Write failing tests:** create makes the folder and the row; a duplicate is rejected; rename moves the folder and updates the file rel_paths; delete removes the chats, rows and folder (to trash; in tests, assert the folder is gone); a missing folder sets `folder_missing`, and recreate fixes it; `delete_all_conversations` keeps projects and workspace_files.
- [ ] **Step 2:** Run `cargo test projects`. Expected: FAIL.
- [ ] **Step 3:** Implement and register the commands.
- [ ] **Step 4:** Run `cargo test`. Expected: PASS.
- [ ] **Step 5:** Commit `feat(projects): Rust project store`.

### Task 12: Projects in the sidebar, the project page, and project chats

**Files:**
- Create: `src/stores/projects.ts` (+ test), `src/ui/projects/ProjectsSection.tsx`, `src/ui/projects/ProjectView.tsx` (+ tests)
- Modify: `src/engine/ipc.ts` (`projects` object), `src/stores/chat.ts` (`ChatDraft` adds `projectId`; `newChat(projectId?: string)` sets `draft.projectId`), `src/stores/conversations.ts` (`create` init Pick includes `"projectId"`), `src/ui/layout/Sidebar.tsx` (chat groups and archived filter out `c.projectId`; ProjectsSection below Workspace), `src/App.tsx` (renders `ProjectView` for `view === "project"`)

**Interfaces:**
- Consumes: Task 11, `FileRow`, `useWorkspace`.
- Produces:
  - `useProjects`: `items`, `load()`, `create(name) => Project`, `rename`, `remove`, `recreateFolder`.
  - ProjectsSection: collapsible (localStorage `zeechat.projectsOpen`), **+ New Project** prompts for a name inline, then calls `openProject`. The selected project is highlighted when `view === "project" && activeProjectId === p.id`, or when the active chat's `projectId === p.id`.
  - ProjectView:
    - the name is renamed inline;
    - a **New chat** button calls `newChat(p.id)` then switches to the chat view;
    - the chat list (title and updated date, open/rename/delete) uses the `SidebarItem` actions;
    - the files section shows `FileRow`s for `rescan({kind:"project",id})`, with **Add files** (dialog `open({multiple:true})` → `workspace_import(projectId, paths)`) and drag-and-drop onto the page doing the same;
    - **Open folder**, and **Delete project** with the confirm text "Delete “X”? This removes its N chats and moves its folder to the Recycle Bin.";
    - the folder-missing banner offers **Recreate folder** or **Remove project**.
  - Add the Rust command `workspace_import(project_id, paths) -> Vec<WsFile>` to `workspace.rs`: copies with unique names and origin `user`, and has a test.

- [ ] **Step 1: Write failing tests:**
  - project chats don't appear in the sidebar history;
  - New Project → name → `view === "project"`;
  - New chat in a project creates a conversation with `projectId` on first send;
  - the delete confirm text includes the chat count;
  - the folder-missing banner renders;
  - Add files calls import and lists the result;
  - Rust `import_copies_with_unique_names`.
- [ ] **Step 2:** Run the tests. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run `npm run typecheck && npm test && cd src-tauri && cargo test`. Expected: PASS.
- [ ] **Step 5:** Commit `feat(projects): sidebar section, project page and project chats`.

### Task 13: The model knows the project's files

**Files:**
- Create: `src/engine/projectContext.ts` (+ test)
- Modify: `src/stores/chat.ts:194-215,421` (combine the retrievers), `src/engine/tools/registry.ts` (`enabledTools(settings, chat, opts?: { inProject?: boolean })`: in a project, the `workspace` key is always on), `src/stores/chat.ts:~436` (pass `{ inProject: !!conv.projectId }`)

**Interfaces:**
- Produces:
  - `buildProjectBlock(project: {name: string}, files: WsFile[], readText: (f: WsFile) => Promise<string>, budgetChars: number): Promise<string>`. It returns `<project name="…">` + a file list (`relPath · format · size · modified`) + `<file name="…">…</file>` for files included in full + the line "Other files are listed only; use read_file to read them." + `</project>`. Files are included in full when they are text formats or generated docs with a source and no `ext_modified`, smallest first, while the running total stays ≤ budget.
  - `projectRetriever(projectId: string): RunnerDeps["retrieve"]` returns `{block, sources: [], tokens: estimate(block), notices: []}` with `budgetChars = min(30_000, maxTokens * 4)`.
  - `combineRetrievers(a?, b?): RunnerDeps["retrieve"]` puts the project block first, then the KB block, merging sources and notices.

- [ ] **Step 1: Write failing tests:**
  - the block lists every file;
  - small text files are included in full;
  - a file that would exceed the budget is listed only;
  - an `ext_modified` generated docx is listed only, never from its stale source;
  - a pdf is listed only;
  - `combineRetrievers` merges both;
  - `enabledTools` in a project includes `create_file` even when the global `workspace` is off;
  - `buildSystemPrompt` is identical with and without a project (byte-stable).
- [ ] **Step 2:** Run the tests. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run `npm test`. Expected: PASS.
- [ ] **Step 5:** Commit `feat(projects): project files in model context`.

### Task 14: Export/import with projects, and search

**Files:**
- Modify: `src/engine/export.ts` (`ExportBundle.version: 1 | 2`; entries gain `project?: string` (name); write version 2), `src-tauri/src/db.rs` `import_bundle` (accept versions 1 and 2; for an entry with `project`, find the project by name case-insensitively or create one (row; folder = sanitized name) and set `project_id`; return the created project folders), and the `import_conversations` command (ensures the returned folders exist under the Workspace root), `src/ui/search/*` (a hit with `projectId` opens the chat; the sidebar highlights its project — check that nothing filters project chats out)

- [ ] **Step 1: Write failing tests:**
  - Rust: `imports_v1_bundle_unchanged`;
  - Rust: `imports_v2_bundle_creating_missing_project`;
  - Rust: `imports_v2_bundle_matching_existing_project_case_insensitive`;
  - TS: `buildJsonBundle` writes version 2 with the project name;
  - TS: a search hit for a project chat opens it.
- [ ] **Step 2:** Run the tests. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run `npm test && cd src-tauri && cargo test`. Expected: PASS.
- [ ] **Step 5:** Commit `feat(projects): export, import and search include project chats`.

### Task 15: Docs and full smoke test

**Files:**
- Modify: `README.md` (Workspace and Projects sections; screenshots via `shot.ps1` into `docs/screenshots/workspace.png` and `project.png`), `Product-Retail.md`

- [ ] **Step 1:** Smoke test with the mock and `ZEECHAT_DATA_DIR`:
  - create the project "The Report";
  - add a .md file via Add files;
  - start a project chat and send "make a report";
  - verify the file lands in `workspace\The Report\` and the card says "Saved to project The Report";
  - verify the mock request body contains the `<project name="The Report">` block listing the .md;
  - verify the chat is absent from the sidebar history and the Workspace page shows the file under the project.
- [ ] **Step 2:** Manual check against real Office apps with a real model:
  - generate one each of pdf, docx, xlsx, pptx and png;
  - open each in its native app and confirm there are no repair prompts;
  - edit the docx in Word, then ask the agent to edit it, and confirm `(edited)` copy behaviour.
- [ ] **Step 3:** Run `npm run typecheck && npm test && npm run test:cli && cd src-tauri && cargo test`. Expected: all PASS.
- [ ] **Step 4:** Commit `docs: Workspace and Projects`.
