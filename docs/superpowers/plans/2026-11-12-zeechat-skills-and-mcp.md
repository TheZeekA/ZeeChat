# Skills, the Skills browser and `/mcp`: Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Skills the terminal agent can use, a `/skills` browser that searches public skills and installs them, and `/mcp` to manage MCP servers and install new ones from the official MCP Registry — with clear warnings and no hand-editing.

**Architecture:** All in `cli/` plus one small host addition (`zeechat-host.exe`: terminal-only Credential Manager writes). Network reads go through the host's existing HTTP path (`stream_request`, used for providers, so proxies/TLS behave the same). Skills live as folders under `<data dir>\cli\skills\`; their names/descriptions go into the system prompt and a read-only `skill` tool returns the instructions. `/mcp` drives the existing MCP start/stop code per server; installs write the user's settings file with the same comment-preserving atomic writer `/theme` uses.

**Tech Stack:** TypeScript, Ink 6/React, Vitest, zod, Rust (host). No new runtime dependencies.

**Spec:** `docs/superpowers/specs/2026-11-12-zeechat-skills-and-mcp-browser-design.md` (approved 2026-11-12). Its "My calls" 1–17 are binding.

## Global Constraints
- Desktop app behaviour unchanged; engine (`src/`) changes only as opt-in exports; host change limited to the new terminal secret commands.
- Windows; no new runtime dependencies; programs started by full path (R19); `.cmd` shims via `%SystemRoot%\System32\cmd.exe /d /s /c` with quoted args (refuse `"`, `%`, `!`, control chars).
- Network hosts: `registry.modelcontextprotocol.io`, `api.github.com`, `raw.githubusercontent.com`, `codeload.github.com` only (plus what npx/uvx/winget download themselves). Tests never touch the network, the real data folder, real Credential Manager, or real environment variables (inject fetchers/stores/spawners).
- Installs go only to the user's area (`<data dir>\cli\skills`, the user's settings file); never a project folder.
- Warnings (exact text) before every install, default choice Cancel:
  - Official skill: `From Anthropic's skills repository. It changes how the AI works and can include scripts; the AI asks before running any of them.`
  - Community skill: `Community skill, not checked by ZeeChat or Anthropic. It changes how the AI works and can include scripts; the AI asks before running any of them.`
  - MCP server: `Runs as a program on your PC with your permissions, downloaded from <npm|PyPI> by its publisher. Not checked by ZeeChat. Only install servers you trust.` followed by the repository link.
- Skill download caps: **5 MB**, **200 files**, no symlinks, every path checked (no `..`, no absolute, no drive letters, no reserved Windows names); nothing runs on install.
- Secrets: typed in a masked input, stored in Windows Credential Manager as `zeechat-cli-mcp:<server>:<VAR>`, referenced as `{secret:<VAR>}` (only valid in `mcp.servers.<name>.env`), added to the mask set; never in a file, command line, notice, log or the model's context.
- MCP packages pinned (`npx -y <pkg>@<version>`, `uvx <pkg>==<version>`); prefer npm stdio, else PyPI stdio; others listed as not installable with the reason.
- Skill changes apply from the next `/new`; the `skill` tool refuses a turned-off or removed skill at once.
- Edit tool only (mixed LF/CRLF). `npm test`, `npm run typecheck`, `npm run build:cli` before each commit; `cargo test --manifest-path src-tauri/Cargo.toml` when Rust changes. Trailer `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review Focus
1. A malicious skill archive or repo tree (paths with `..`, `C:\`, `\\server`, reserved names like `CON`, symlinks, a 50 MB file, 10,000 files): nothing is written outside the skill's folder and the install is refused cleanly with nothing half-installed. (Task 8 test.)
2. A registry entry with odd data (no packages, several packages, required args with choices, a secret var, a name with spaces/quotes, an enormous description): shown safely, only valid commands written, secrets never in the settings file. (Task 5 test.)
3. GitHub rate limit or network failure in the middle of indexing or installing: partial results shown, a clear message, cache not corrupted. (Task 7/8 tests.)
4. `/mcp` restart of a server that hangs on start or crashes at once: the UI stays responsive (start timeout), the reason is shown masked, other servers keep running. (Task 3 test.)
5. A project folder shipping `.zeechat/skills/*` while untrusted, or a skill whose `SKILL.md` front matter tries to inject control characters / huge text into the system prompt: not offered when untrusted; names/descriptions cleaned and capped. (Task 6 test.)

---

### Task 1: The two small fixes
**Files:** `cli/src/tools/programs.ts`, `cli/src/settings/load.ts` (+ tests).
- `pathDirs(env)`: expand `%NAME%` in each PATH entry from `env` (case-insensitive names); an entry with an unknown variable or still relative after expansion is skipped. Only used for program lookup.
- Settings parse and schema errors: add a second line with the offending line's text: `  6 |   "time": { … }` (line number right-aligned, text trimmed to 120 chars, control chars cleaned, masked).
- [ ] Tests: `%USERPROFILE%\.local\bin` with USERPROFILE set → found; unknown var → skipped; a parse error and a schema error each show the line. [ ] Implement. [ ] Commit `fix(cli): %VAR% in PATH entries; settings errors show the line`.

### Task 2: Terminal secrets in Credential Manager
**Files:** `src-tauri/src/host/dispatch.rs`, `src-tauri/src/secrets.rs` (if needed) + Rust test; `cli/src/settings/substitute.ts` or `cli/src/agent/mcp.ts`; new `cli/src/mcp/secrets.ts` (+ tests).
- Host commands `set_cli_secret {key, value}` / `delete_cli_secret {key}`: refuse any key not starting with `zeechat-cli-mcp:` (error), values ≤ 4 KB; existing `get_secret` reads them.
- `{secret:VAR}` placeholder: valid only in `mcp.servers.<name>.env` of the user's own file (elsewhere or in a project file → warning, left empty); resolved at server start to `zeechat-cli-mcp:<name>:<VAR>`; missing → server not started, reason `Missing secret VAR; set it in /mcp`; resolved values added to the session's secret set.
- [ ] Tests (Rust: prefix refusal; TS: resolution, refusal outside mcp env, project file refused, masking). [ ] Implement. [ ] Commit `feat: terminal MCP secrets in Credential Manager`.

### Task 3: MCP server control
**Files:** `cli/src/agent/mcp.ts`, new `cli/src/mcp/control.ts` (+ tests); opt-in exports in `src/engine/tools/mcp.ts` if needed; `cli/src/settings/writeSettings.ts` (generalise the theme writer: `setUserSetting(file, path: (string|number)[], value | undefined)` keeping comments, atomic).
- `McpControl`: `list(): McpStatus[]` (`{ name, origin: "desktop"|"settings", state: "running"|"failed"|"off"|"starting", reason?, tools: number, command }`), `restart(name)`, `start(name)`, `stop(name)` for settings servers; start timeout = server `timeout` or 30 s; failure reason = start error + last 5 stderr lines, masked; tools registered/unregistered live (tool list for the *next* session — note it).
- `enable/disable/remove/add` write the user's settings file through `setUserSetting`.
- [ ] Tests: hang → failed after timeout without blocking; crash → reason; restart one leaves others; writer keeps comments and is atomic. [ ] Implement. [ ] Commit `feat(cli): control MCP servers one by one`.

### Task 4: `/mcp` screen (manage)
**Files:** new `cli/src/ui/McpView.tsx` (+ test); `commands/registry.ts`, `App.tsx`, `main.tsx`.
- Rows: name, origin, state (colour by role), tools count, reason on the selected row; keys: Enter details, `r` restart, `s` start/stop, `d` remove (settings only, y/n), `/` filter, `b` browse (Task 5), Esc. Desktop servers read-only (`Manage in the desktop app`).
- [ ] Tests. [ ] Implement. [ ] Commit `feat(cli): /mcp manages servers`.

### Task 5: MCP Registry browse and install
**Files:** new `cli/src/mcp/registry.ts`, `cli/src/mcp/install.ts`, `cli/src/ui/McpBrowse.tsx` (+ tests).
- Registry client over the host HTTP path: search with paging (current API path verified against the live docs; record it), latest versions only, cache 1 h.
- Installable rule, pinning, form for required args/vars (choices, defaults, masked secrets) per Global Constraints; prerequisites: npx/uvx found by `findProgram`; if missing offer `winget install OpenJS.NodeJS.LTS` / `winget install astral-sh.uv` via the session's shell tool (approval), then re-read user+machine PATH from the registry and retry lookup; install = warning screen → write `mcp.servers.<safe-name>` (name from the registry, sanitised to `[a-z0-9-]`) → store secrets → start it.
- "Update to <ver>" when the registry's latest is newer than the pinned one.
- [ ] Tests (injected fetch with recorded registry JSON fixtures; Review Focus 2). [ ] Implement. [ ] Commit `feat(cli): browse and install MCP servers from the registry`.

### Task 6: Skills in the agent
**Files:** new `cli/src/skills/load.ts`, `cli/src/skills/tool.ts` (+ tests); `agent/session.ts`, `agent/systemPrompt.ts`, `settings/schema.ts` (`skills: { sources?: string[]; github_token?: string; disabled?: string[] }`), `trust/risky.ts` if needed.
- Load `<data dir>\cli\skills\*\SKILL.md` and (trusted only) `<project>\.zeechat\skills\*\SKILL.md`; front matter `name`, `description` (cleaned, name ≤ 64, description ≤ 300 chars); system prompt section listing enabled skills (max 40, ~4 KB) with an instruction to call `skill` when relevant; tool `skill {name}` → full `SKILL.md` (capped by tool_output) + relative file list; refuses unknown/disabled/removed with a clear message. Available in every agent incl. plan and sub-agents.
- [ ] Tests incl. Review Focus 5. [ ] Implement. [ ] Commit `feat(cli): skills in the agent`.

### Task 7: Skill sources and index
**Files:** new `cli/src/skills/index.ts` (+ tests).
- Default sources: `anthropics/skills` (official) + 2–4 large, active, permissively licensed community collections chosen by the implementer (record choice and licences in the report and guide); `skills.sources` adds `owner/repo[/path]`.
- Per repo: one git-trees call (`api.github.com/repos/<o>/<r>/git/trees/<default-branch>?recursive=1`), then raw fetches of each `SKILL.md`'s first 4 KB for front matter (batched, concurrency 4), cached in `<data dir>\cli\skills-index.json` for 24 h (atomic); lazy on first search with progress; search in-memory (name/description/tags, case-insensitive); rate-limit message per spec call 12; optional token header from `skills.github_token` (`{env:}` only).
- [ ] Tests with injected fetch (Review Focus 3). [ ] Implement. [ ] Commit `feat(cli): index public skills`.

### Task 8: Install, update, remove skills
**Files:** new `cli/src/skills/install.ts` (+ tests).
- Download the skill folder via the git tree + raw files (or codeload archive), enforce caps and path rules into a temp folder, then atomic rename into `<data dir>\cli\skills\<name>`; record `skills.json` (source, commit sha, file hashes, installed at); update = fetch new tree, show changed files, replace atomically; remove = delete folder + record; install from a GitHub link (`https://github.com/<o>/<r>/tree/<ref>/<path>`).
- [ ] Tests (Review Focus 1, 3). [ ] Implement. [ ] Commit `feat(cli): install skills safely`.

### Task 9: `/skills` screen
**Files:** new `cli/src/ui/SkillsView.tsx` (+ test); registry/App/main wiring.
- Tabs Installed / Browse; Installed: name, source (official/community/project/not offered: folder not trusted), on/off (`space`), `u` update, `d` remove; Browse: search box, results with source badge, Enter → detail (description, repo link, licence if stated, full SKILL.md scrollable, file list) → `i` install → warning (exact text) → install; `l` install from a GitHub link. Notice after changes: `Skill changes apply from the next /new.`
- [ ] Tests. [ ] Implement. [ ] Commit `feat(cli): /skills browser`.

### Task 10: Docs, smoke
- Guide sections "Skills" and "MCP servers" rewritten around `/skills` and `/mcp` (warnings, secrets, pinning, updates, offline/rate limits, the default skill sources and their licences); commands table, settings reference (`skills.*`, `{secret:}`), troubleshooting; README bullets. Smoke checklist in `scripts/dev/cli-smoke.ps1` header (manual steps against the real registry/GitHub, run by the user).
- [ ] `npm test`, `npm run typecheck`, `npm run build:cli`, cargo test. [ ] Commit `docs(cli): skills and MCP management`.
