# ZeeChat in the terminal, round 2: design

Date: 2026-11-11. Status: awaiting approval (providers-in-settings decided by the user).
Builds on: `docs/superpowers/specs/2026-11-11-zeechat-terminal-design.md` (round 1, shipped
to `feat/app` as 7f4615c). Everything round 1 promised still holds unless this document
says otherwise.

## Intent

Round 1 made `zeechat` a working coding agent. Round 2 makes it the OpenCode experience
the user asked for in the first place: a terminal agent people can shape to their own
way of working with a settings file, that remembers and resumes sessions, can undo what
it did, plans before it acts, understands code through language servers, delegates to
sub-agents, takes plugins, and looks good doing it.

The user's words that set this round:

- "Check what's in the opencode.json file and what settings/configurations would be
  useful here", "users can edit a zeechat-terminal-settings.json where they can add stuff
  like in the opencode.json file".
- "Proceed with all those" (the proposal: two settings files; model and small_model;
  instructions; permissions incl. MCP always-allow; custom commands; shell; terminal-only
  MCP servers; compaction, snapshots, tool output, tui settings; resume, undo, plan mode,
  `@file` mentions).
- "Make it look visually appealing and relevant."
- "Also build in the plugins, sub-agents, code-intelligence servers and themes."

## Goals

- A user can drop a `zeechat-terminal-settings.json` into a project or their profile and
  change the model, rules, commands, shell, MCP servers, look and keys without touching
  code, with editor autocomplete and clear errors when they get something wrong.
- A user can close the terminal and pick up any earlier session in that folder.
- A user can undo the agent's file changes for the last turn (or any earlier turn).
- A user can ask for a plan first and switch to building when happy.
- The agent sees compiler/type errors right after it edits, and can jump to definitions
  and references, when a language server for that language is installed.
- The agent can hand a self-contained job to a sub-agent and get a summary back.
- People can extend ZeeChat with plugins (new tools, commands, hooks) and themes.
- The screen looks finished: a branded header, a welcome view, readable tool lines,
  highlighted code, tables, a status line, smooth streaming, and a theme picker.
- The desktop app behaves exactly as before.

## Non-goals (round 2)

- macOS and Linux.
- Skills, `references`, `warming`, worktrees, sharing/links, auto-update settings
  (OpenCode has them; not asked for).
- Non-interactive `zeechat run "..."` and editor integration (stay in round 3).
- Downloading or installing language servers, plugins or themes from the internet.
  ZeeChat uses what is already installed or placed in a folder.
- Remote (HTTP/SSE) MCP servers. The host only speaks stdio MCP today.
- Editing the desktop app's providers, settings or MCP list from the terminal (round 1
  rule: the terminal is read-only towards desktop data).

## Anti-goals (failure even if it "works")

Round 1's anti-goals stand. New ones:

- **A cloned repository silently gains power.** A project's committed settings file,
  commands, agents, plugins or MCP servers must never auto-allow a command, start a
  process, or load code until the user has trusted that folder (see Trust).
- An API key appears in plain text in a settings file that ZeeChat wrote, or in any log,
  error, session file or screen.
- Undo destroys work: restoring a file overwrites changes the user made by hand after
  the agent's edit, without asking.
- A plugin or language server crash takes down the terminal or leaves the screen broken.
- A theme makes text unreadable in conhost (PowerShell 5.1 window) or in a light-themed
  terminal.
- Settings typos are silently ignored.

## The settings file

### Files and precedence

Lowest to highest; later files override earlier ones key by key (objects merge, arrays
and scalars replace):

1. Built-in defaults.
2. **Global:** `%APPDATA%\com.zeechat.app\cli\zeechat-terminal-settings.json`
   (same data-dir rule as round 1, so `ZEECHAT_DATA_DIR` moves it in debug builds).
3. **Project:** `zeechat-terminal-settings.json` in the folder `zeechat` started in, or
   in the nearest parent folder that has one, stopping at the first git root. Also
   `.zeechat\settings.json` in the same places (the `.zeechat` one wins if both exist).
4. Command-line flags (`--model`, `--agent`, `--theme`).

The file is JSON with comments and trailing commas allowed (JSONC). File name is the
user's choice.

`--config <path>` replaces the project file for that run (useful for testing).

### Variable substitution

As in OpenCode, inside any string value:

- `{env:NAME}`: the environment variable, or empty if unset.
- `{file:path}`: the file's contents with trailing newline trimmed; relative to the
  settings file, absolute, or `~\...`. Missing file → empty plus a warning.

### Schema and editor support

ZeeChat ships `zeechat-terminal-settings.schema.json` (JSON Schema draft 2020-12) next to
`zeechat.exe` in `<install dir>\cli\`. `zeechat config init` writes a commented starter
file whose `$schema` points at that installed file (absolute `file:///` URL), so VS Code
gives autocomplete and red squiggles. `zeechat config init --project` writes the project
file. `zeechat config path` prints which files are in effect. `/config` inside the app
shows the merged result (secrets masked) and opens the file in the user's editor
(`$VISUAL`/`$EDITOR`, else `notepad.exe`).

### Validation

On start and on `/config reload`: unknown keys, wrong types and bad values produce one
clear line each (`zeechat-terminal-settings.json: "permisions" is not a setting. Did you
mean "permissions"?`). Invalid sections are ignored with a warning; the app still
starts. Errors are shown once in the transcript as notices, never silently dropped.

### Keys

Every key is optional.

```jsonc
{
  "$schema": "file:///C:/Program%20Files/ZeeChat/cli/zeechat-terminal-settings.schema.json",

  // Model ----------------------------------------------------------------
  "model": "Claude/claude-opus-5-5",        // <provider name or id>/<model id>
  "small_model": "Claude/claude-haiku-5-5", // summaries, session titles, sub-agent "explore"
  "default_agent": "build",                 // build | plan | <custom agent>

  // Providers (see "Providers in the settings file") ---------------------
  "disabled_providers": ["Old Ollama"],
  "providers": {
    "OpenRouter": {
      "kind": "openai-compatible",
      "base_url": "https://openrouter.ai/api/v1",
      "api_key": "{env:OPENROUTER_API_KEY}",
      "models": ["anthropic/claude-opus-5-5", "qwen/qwen3-coder"]
    }
  },

  // What the agent is told ----------------------------------------------
  "instructions": ["CONTRIBUTING.md", "docs/guidelines/*.md"],

  // Permissions (see "Permissions") --------------------------------------
  "permissions": {
    "shell":   { "npm test*": "allow", "git push*": "ask", "Remove-Item*": "deny" },
    "edit":    { "*.lock": "deny", "src/**": "allow" },
    "read":    { "C:/Users/me/notes/**": "allow" },
    "mcp":     { "mcp__github__*": "allow" },
    "fetch_url": "ask",
    "web_search": "allow"
  },

  // Custom slash commands ------------------------------------------------
  "commands": {
    "review": {
      "description": "Review my uncommitted changes",
      "template": "Review the output of `git diff` for bugs. Focus on: $ARGUMENTS",
      "agent": "plan",
      "model": "Claude/claude-opus-5-5"
    }
  },

  // Agents and sub-agents ------------------------------------------------
  "agents": {
    "reviewer": {
      "description": "Reviews code for bugs; use after making changes",
      "mode": "subagent",                  // primary | subagent | all
      "model": "Claude/claude-opus-5-5",
      "prompt": "{file:.zeechat/prompts/reviewer.md}",
      "tools": { "edit": false, "write": false, "shell": false },
      "permissions": { "shell": { "git diff*": "allow" } }
    }
  },

  // Shell ----------------------------------------------------------------
  "shell": {
    "program": "pwsh",                     // pwsh | powershell | cmd | <path to exe>
    "timeout": "2m",                       // default per command, max 10m
    "env": { "CI": "1" }
  },

  // MCP servers used only by the terminal (added to the desktop's) -------
  "mcp": {
    "servers": {
      "playwright": {
        "command": ["npx", "@playwright/mcp@latest"],
        "env": { "DEBUG": "{env:PW_DEBUG}" },
        "enabled": true,
        "timeout": "30s"
      }
    },
    "disabled": ["desktop-server-id-to-hide"]
  },

  // Language servers (code intelligence) ---------------------------------
  "lsp": {
    "typescript": { "enabled": true },      // built-in definitions can be switched off
    "my-lang": {
      "command": ["my-lang-server", "--stdio"],
      "extensions": [".ml"],
      "root_markers": ["my.project"]
    }
  },

  // Formatters run after edit/write --------------------------------------
  "formatter": {
    "prettier": { "command": ["npx", "prettier", "--write", "$FILE"], "extensions": [".ts", ".tsx", ".json"] }
  },

  // Plugins ----------------------------------------------------------------
  "plugins": ["./.zeechat/plugins/notify.js", { "path": "C:/tools/zc-jira", "options": { "project": "WEB" } }],

  // Context ----------------------------------------------------------------
  "compaction": { "auto": true, "keep_tokens": 15000, "buffer": "15%" },
  "tool_output": { "max_lines": 2000, "max_bytes": 51200 },
  "snapshots": true,                         // needed for /undo

  // Look and feel ----------------------------------------------------------
  "theme": "scarlet",
  "tui": {
    "mouse": true,
    "scroll_speed": 3,
    "show_thinking": "collapsed",          // collapsed | expanded | hidden
    "diff_style": "unified",               // unified | split (split only when wide enough)
    "timestamps": false
  },
  "keybinds": {
    "submit": "enter",
    "newline": "ctrl+j",
    "stop": "escape",
    "agent_cycle": "shift+tab",
    "details": "tab",
    "sessions": "ctrl+r",
    "undo": "ctrl+z"
  }
}
```

Durations accept `"30s"`, `"2m"`, or a number of milliseconds.

### Providers in the settings file

**The user's decision** ("yes, as long as it still shows the models from the ZeeChat
desktop app"): providers set up in the desktop app remain the main source, and every
model they list keeps appearing in the terminal's model picker exactly as in round 1;
settings-file providers are shown alongside them, never instead of them. Only
`disabled_providers` (the user's own explicit choice) hides a desktop provider. The settings file may *add* providers and *hide* desktop ones
(`disabled_providers`), so a terminal-only or per-project provider is possible. Its API
key may only come from `{env:...}` or `{file:...}`. A literal key in the file is
refused with a message telling the user to use an environment variable or the desktop
app, because the project file may be committed to a repository. Supported `kind`s are
those the engine already has adapters for, mapped onto the engine's provider kinds and
flavors by the builder (`openai`, `openai-compatible`, `anthropic`, `gemini`, `ollama`,
`llamacpp`). Models are listed explicitly (no live model listing for
settings-file providers in round 2). The desktop app never sees these providers.

## Trust

A project file, `.zeechat\commands`, `.zeechat\agents`, project plugins, project MCP
servers, project language-server and formatter commands can all make things run. The
first time `zeechat` starts in a folder whose project-level configuration contains any of
these, before applying them, it shows a trust screen:

```
 This folder has ZeeChat settings that can run programs:

   • permissions: allow "npm test*", "npm run build*"
   • MCP server "playwright": npx @playwright/mcp@latest
   • plugin .zeechat/plugins/notify.js
   • formatter "prettier": npx prettier --write $FILE

 Trust this folder?  ▸ Trust   Use safe settings only   Show the file
```

- **Trust** records the folder plus a hash of those parts in
  `<data dir>\cli\trust.json`. If any of them change later, the screen comes back
  showing what changed.
- **Use safe settings only** applies everything else (model, theme, tui, instructions,
  ask/deny rules, read-only commands) and skips allow rules, MCP servers, plugins,
  language servers, formatters, and commands that pin an agent with more tools than
  `plan`.
- The global file is the user's own and is always trusted.
- Language servers that are built-in definitions (below) and found on PATH do not need
  trust; only project-defined commands do.

## Permissions

Round 1 had one prompt per edit/command/MCP call plus per-folder "always allow" command
rules. Round 2 adds rules from settings:

- A rule is `pattern: allow | ask | deny`. Patterns are globs: for `shell` they match
  the command text per part (same splitter as round 1, `*` matches any characters
  including spaces); for `edit`/`write`/`read` they match the path relative to the
  folder with `/` separators (absolute paths for outside-the-folder rules); for `mcp`
  they match the tool name.
- A bare value (`"fetch_url": "ask"`) applies to every use of that tool.
- Precedence: **deny beats ask beats allow**, across all files. The most specific rule
  does not win over a deny: a deny anywhere is final. This keeps a project file from
  overriding the user's global deny.
- Round 1's safety rules still apply on top: a shell command is auto-allowed only if
  every part is allowed and the matcher could split it; RUNTIMES (node, python, git,
  npm, …) never get a one-word allow (`"node*": "allow"` is refused with a warning);
  outside-the-folder access always asks unless a `read`/`edit` rule names that outside
  path explicitly; npm runner options still force a prompt.
- Round 1's `permissions.json` "always allow" rules keep working and are shown in
  `/permissions`, which lists every active rule and where it came from, and lets the
  user remove stored ones.
- **MCP "Always allow"** (deferred from round 1): the MCP prompt gains "Always allow
  this tool in this folder", stored in `permissions.json` next to shell rules.
- **Order of sources (my call).** For each request: (1) a `deny` rule from any file →
  denied, nothing else consulted; (2) an `ask` rule from any file → prompt, even if a
  stored "always allow" or a session approval would otherwise allow it; (3) otherwise an
  `allow` rule (trusted files only), a stored `permissions.json` always-allow rule, or a
  session approval → allowed; (4) otherwise the round-1 default (read inside the folder
  allowed, everything else asks). `edit` allow rules sit alongside round 1's "allow all
  edits this session"; neither replaces the other.
- **Non-PowerShell shells (my call).** Allow rules, stored "always allow" and plan mode's
  read-only list only work for PowerShell (`pwsh`/`powershell`), because the command
  splitter understands PowerShell. With `shell.program` set to `cmd` or another exe,
  every command asks (deny rules still apply), the "Always allow" option is not offered,
  and the shell tool's description names that shell and its exit-code rules.
- Deny rules are reported to the model as `This action is not allowed by the user's
  settings (rule "<pattern>" in <file>).`

## Project instructions

The agent's system prompt gains, in this order, after the round-1 coding-agent prompt:

1. `AGENTS.md` from the global data folder (`<data dir>\cli\AGENTS.md`), if present.
2. `AGENTS.md`, then `ZEECHAT.md`, from the git root down to the start folder (each
   found file, root first). `CLAUDE.md` is read only if no `AGENTS.md`/`ZEECHAT.md`
   exists (compatibility with common repos).
3. Every file matched by `instructions` (globs relative to the file that listed them;
   `https://` URLs are not fetched in round 2: warning).

Each is wrapped with its path as a heading. Total capped at 32 KB with a notice when
cut. Loaded once per session so the system prompt stays byte-stable (prompt caching);
`/config reload` and `/new` pick up changes. `/init` asks the agent to write an
`AGENTS.md` for the project (an ordinary turn with a fixed prompt; the write goes
through the normal edit permission).

## Custom commands

- From `commands` in settings, and from Markdown files: global
  `<data dir>\cli\commands\<name>.md`, project `.zeechat\commands\<name>.md`
  (sub-folders become `folder:name`). Front matter: `description`, `agent`, `model`;
  body is the template.
- Template features: `$ARGUMENTS` (everything after the command), `$1`…`$9`,
  `@path` (inlines the file like an `@file` mention), and `` !`command` `` (runs a shell
  command and inlines its output — goes through the normal shell permission, shown in
  the transcript).
- Typing `/` opens a filtered list of built-in and custom commands with descriptions.
- A custom command never shadows a built-in one (`/model`, `/new`, …); clash → warning.

Built-in commands after round 2: `/model`, `/agent`, `/new`, `/sessions`, `/undo`,
`/redo`, `/plan`, `/build`, `/theme`, `/config`, `/permissions`, `/mcp`, `/lsp`,
`/plugins`, `/init`, `/compact`, `/export`, `/help`, `/exit`.

## `@file` mentions

- Typing `@` in the input opens a fuzzy file picker (gitignore-aware, via the host's
  `fs_glob`); Tab/Enter inserts `@src/app.ts`. Folders allowed (`@src/` inserts a
  listing).
- On send, each mention is resolved: text files are attached in full up to 2000 lines
  (same caps as `read`), shown in the transcript as `📎 src/app.ts (312 lines)`; images
  are attached as images when the model supports them; binary otherwise → notice.
- Mentions outside the folder go through the outside-path permission.

## Sessions and resume

- Sessions are already saved (round 1). Round 2 adds a title (generated by
  `small_model` after the first reply, ≤ 6 words; falls back to the first user line), a
  `summary` field (persisted context summary, a round-1 deferred item), the agent used,
  token totals, and a `schemaVersion`.
- `zeechat --continue` (`-c`) resumes the newest session in this folder;
  `zeechat --session <id>` resumes one; `/sessions` (Ctrl+R) opens a picker: title,
  age, model, message count, a preview of the last exchange; Enter resumes, `d` deletes
  (with confirmation), `/` filters.
- Resuming restores the transcript, model, agent and summary. Session approvals do not
  carry over.
- `/export` writes the session as Markdown to the folder (normal write permission).
- Sessions older than 90 days are pruned at start (setting `sessions.keep_days`).

## Undo (snapshots)

- Before `edit`/`write` changes a file, the original bytes (or "did not exist") are
  stored in `<data dir>\cli\snapshots\<folder hash>\<session id>\<turn>\` with an index.
  Every file the agent creates, edits or deletes through its tools is covered.
- `/undo` (Ctrl+Z on an empty input) restores the files changed in the most recent turn
  that has changes, removes the turn's messages from the conversation, and puts the
  user's message back in the input box for editing. `/redo` re-applies. Repeated
  `/undo` walks further back.
- **Never lose hand edits:** before restoring a file, ZeeChat checks it still matches
  what the agent left. If the user changed it since, the undo shows a diff and asks
  (Restore anyway / Skip this file / Cancel).
- Changes made by shell commands are not tracked. If the turn ran commands, the undo
  prompt says "This turn also ran commands; their effects are not undone" and lists
  them.
- `snapshots: false` turns it off (no `/undo`).
- Snapshot storage is capped (default 500 MB per folder, oldest sessions first) with a
  notice when pruning.

## Agents: build, plan and custom

- Two built-in primary agents: **build** (round 1 behaviour) and **plan** (read-only:
  read, list, glob, grep, LSP tools, fetch/search, and `task` with read-only sub-agents;
  no edit, write or shell, except shell commands that match an `allow` rule and are on
  a built-in read-only list: `git status`, `git diff`, `git log`, `dir`, `Get-ChildItem`,
  `Get-Content`). Plan's prompt asks it to investigate and produce a numbered plan, and
  to say "Switch to build (Shift+Tab) when you're happy" at the end.
- Shift+Tab cycles primary agents; `/plan` and `/build` switch directly; the footer and
  input border show the active agent (build: accent colour; plan: blue).
- Custom agents from `agents` in settings and from Markdown files
  (`<data dir>\cli\agents\*.md`, `.zeechat\agents\*.md`, front matter = settings keys,
  body = prompt). `mode: primary` agents join the Shift+Tab cycle; `mode: subagent`
  agents are only reachable through `task` and `@agent-name` in the input.
- An agent may set `model`, `prompt` (added after the coding-agent prompt and project
  instructions), `tools` (on/off per tool name, globs allowed for `mcp__*`),
  `permissions` (merged with the global rules; deny still wins), `temperature`, and
  `max_steps` (tool rounds before it must answer).

## Sub-agents (`task` tool)

- Main agents get a `task` tool: `{agent, description, prompt}`. It runs a fresh
  `AgentSession` with that agent's settings, in the same folder, with its own context,
  and returns the sub-agent's final reply (capped at 8 KB) as the tool result.
- Built-in sub-agents: **explore** (read-only, uses `small_model` if set, for "find
  where X is handled") and **general** (same tools as build).
- Depth 1: sub-agents do not get `task`. Several `task` calls in one round run one at a
  time (round 1's serial rule).
- Permission prompts from a sub-agent appear in the main screen, labelled with the
  sub-agent's name. Esc stops the whole tree.
- The transcript shows a sub-agent as one collapsible block: `◆ explore  Find the
  auth middleware  · 14 tools · 22s` with its tool lines inside, collapsed by default.
- Sub-agent conversations are saved inside the parent session file.

## Code intelligence (language servers)

- ZeeChat speaks the Language Server Protocol to servers that are already installed.
  Built-in definitions, used when the program is on PATH (or in the project's
  `node_modules\.bin` for the npm ones):

  | Language | Server | Found as |
  |---|---|---|
  | TypeScript / JavaScript | typescript-language-server | `typescript-language-server --stdio` |
  | Python | pyright | `pyright-langserver --stdio` |
  | Rust | rust-analyzer | `rust-analyzer` |
  | Go | gopls | `gopls` |
  | C# | csharp-ls | `csharp-ls` |
  | C / C++ | clangd | `clangd` |
  | Java | jdtls | `jdtls` |
  | PowerShell | (none built in; user-defined) | |

  `lsp` in settings switches built-ins off or adds servers.
- Servers start lazily, the first time the agent reads or edits a file of that language,
  with the root found by `root_markers` (defaults per language: `package.json`/`tsconfig.json`,
  `pyproject.toml`, `Cargo.toml`, `go.mod`, `*.csproj`, …). They are stopped on exit and
  restarted at most 3 times after a crash, then marked failed with a notice.
- **After `edit`/`write`**, ZeeChat waits up to 3 s for diagnostics on the changed file
  and appends errors and warnings (max 20, errors first) to the tool result:
  `Diagnostics: src/a.ts:12:5 error TS2322: Type 'string' is not assignable to …`.
  This is the main value: the agent sees what it broke immediately.
- **The tool list is fixed when a session starts (my call)** so the request prefix stays
  stable for prompt caching: LSP tools are offered when at least one language server is
  installed (found at session start), and calling one starts the server if needed;
  plugins load before the session starts; `/config reload` applies tool changes from the
  next `/new`.
- New read-only tools:
  `lsp_definition {path, line, column}`, `lsp_references`, `lsp_hover`,
  `lsp_symbols {path}` (document) / `{query}` (workspace), `lsp_diagnostics {path?}`.
  Results use relative paths and 1-based lines.
- `/lsp` shows each server: running / idle / not installed / failed, and the command.
- The LSP client is in the terminal program (TypeScript, JSON-RPC over the server's
  stdio), not the host.

## Formatters

- After a successful `edit`/`write`, if a configured formatter matches the file
  extension, it runs with `$FILE` replaced by the absolute path, in the folder, with a
  10 s timeout. The tool result notes `Formatted with prettier`. A formatter failure is
  a note, not an error. Formatter commands are project-trust-gated (Trust).
- No formatters are on by default (users set them).

## Plugins

- A plugin is a JavaScript file or folder (CommonJS or ES module, `.js`/`.cjs`/`.mjs`)
  that exports a function receiving a plugin context and returning hooks. Loaded from:
  `plugins` in settings (paths), `<data dir>\cli\plugins\*`, and `.zeechat\plugins\*`
  (trust-gated). No npm installs: a plugin brings its own bundled code.
- Loading in the single-executable build: through `module.createRequire()` against the
  plugin's own path (the SEA main can only `require` built-ins, but a created require
  can load files). **The first build task is a spike proving this** works in the
  signed `zeechat.exe` for CJS and ESM (`import()`), including a plugin that requires
  its own local files.
- API (versioned, `apiVersion: 1`):

  ```js
  module.exports = async function plugin(ctx) {
    // ctx: { apiVersion, folder, options, log(msg), notify(msg),
    //        settings (read-only, secrets masked), shell(cmd) -> goes through permissions }
    return {
      tools: [{ name: "jira_issue", description: "...", parameters: {/* JSON schema */},
                run: async (args, toolCtx) => "text result" }],
      commands: [{ name: "standup", description: "...", template: "..." }],
      hooks: {
        "tool.before": async ({ tool, args }) => {},          // may throw to block
        "tool.after":  async ({ tool, args, result }) => {},  // may return a changed result
        "message.user": async ({ text }) => text,             // may rewrite before sending
        "session.idle": async ({ sessionId }) => {},          // turn finished
        "session.start": async () => {}, "session.end": async () => {}
      },
      themes: [{ name: "my-theme", colors: {/* theme schema */} }]
    };
  };
  ```

- Plugin tools are named `plugin__<plugin>__<tool>` (like MCP's prefix, so they can't
  collide with built-ins) and ask permission like MCP tools (same rules, `mcp`-style
  patterns under a `plugin` permission key).
- Every hook call is wrapped: a throw or a hang (5 s timeout) is caught, reported once,
  and that hook is disabled for the session. A plugin cannot crash the terminal.
- Plugins run with the user's full rights. The README says so plainly, and project
  plugins need Trust.
- `/plugins` lists loaded plugins, their tools/commands/hooks and any errors.

## Themes and the look

### Themes

- Built-in themes (all original names): **scarlet** (default; brand `#FF1744` accent on
  the terminal's own foreground/background), **ember**, **ocean**, **forest**,
  **graphite**, **paper** (for light terminals), **high-contrast**, and **terminal**
  (only the terminal's 16 ANSI colours, nothing else).
- A theme is a JSON file of named roles: `accent`, `text`, `muted`, `border`,
  `user`, `assistant`, `thinking`, `tool`, `success`, `warning`, `error`, `diff_add`,
  `diff_remove`, `diff_add_bg`, `diff_remove_bg`, `code_keyword`, `code_string`,
  `code_comment`, `code_number`, `code_function`, `selection`, `agent_build`,
  `agent_plan`, each a hex colour, an ANSI name, or `"none"` (use the terminal's).
  Optional `light` / `dark` variants per role.
- Custom themes: `<data dir>\cli\themes\*.json`, `.zeechat\themes\*.json`, and
  plugin-provided themes.
- `/theme` opens a picker with a live preview of the current screen; Enter keeps it
  (saved to the global settings file under `theme`, the only key ZeeChat writes there,
  done by editing that one key in place so comments and formatting survive).
- Colour depth is detected (`COLORTERM`, `WT_SESSION`, conhost version). On a
  16-colour console every hex colour maps to the nearest of the 16 ANSI colours, and
  every built-in theme is checked for contrast in both a black and a white console
  (automated test: WCAG contrast ≥ 4.5 for text roles against the console background
  in 16-colour mode).
- Dark/light terminal detection: OSC 11 query where supported (Windows Terminal),
  else assume dark; `"theme": "auto"` picks scarlet or paper accordingly.

### The screen

The round-1 layout stays; round 2 polishes it. Sketch (scarlet theme, wide terminal):

```
 ◆ ZeeChat   G:\projects\shop-api  ·  main ✓               build · claude-opus-5-5
───────────────────────────────────────────────────────────────────────────────────
 ❯ add a /health endpoint and a test for it  @src/server.ts

   📎 src/server.ts (142 lines)

 ▸ Thinking · 3s

 I'll look at how routes are registered first.

 ● read   src/server.ts                                                 142 lines
 ● grep   "router\." in src/                                            9 matches
 ◆ explore  Find existing health checks  · 6 tools · 9s                       ▸
 ● edit   src/routes/health.ts                                     +18 −0   ✓ tsc
 ● shell  npm test                                               ✓ 41 passed · 6s

 Added `GET /health` in **src/routes/health.ts** and registered it in
 src/server.ts.

   ┌ src/routes/health.ts ───────────────────────────────
   │ export function health(req, res) {
   │   res.json({ ok: true, uptime: process.uptime() });
   │ }
   └──────────────────────────────────────────────────────

 All 41 tests pass.
───────────────────────────────────────────────────────────────────────────────────
 ❯ _
───────────────────────────────────────────────────────────────────────────────────
 Shift+Tab plan · / commands · @ files · Esc stop              18% · 23.4k tokens
```

- **Header:** brand mark `◆ ZeeChat` in accent, folder, git branch and clean/dirty mark
  (from `git status --porcelain=v1 -b`, refreshed after each turn, skipped if not a git
  repo), active agent and model on the right.
- **Welcome view** on a new session (fills the empty transcript): the logo in block
  letters (falls back to plain text below 60 columns), the folder, model, a line per
  loaded extra (instructions files, MCP servers, language servers found, plugins), and
  four tips (`/ commands`, `@ files`, `Shift+Tab plan mode`, `Ctrl+R sessions`).
- **Tool lines:** icon by state (spinner while running, `●` done, `✗` failed, `⊘`
  denied), tool name in a fixed-width column, target, and a right-aligned result. After
  an edit with diagnostics: `✓ tsc` or `2 errors`. Shell shows elapsed time while
  running.
- **Code blocks:** bordered, language label, syntax highlighting for the common
  languages (TS/JS, Python, Rust, Go, C#, JSON, YAML, PowerShell, Bash, SQL, HTML, CSS,
  Markdown) using a pure-JS highlighter that bundles into the exe.
- **Markdown:** headings, bold/italic, inline code, links (underlined, OSC 8 hyperlinks
  where supported), block quotes, tables with aligned columns (round-1 gap), task
  lists.
- **Diffs:** line numbers, added/removed backgrounds from the theme, word-level
  highlight inside changed lines; side-by-side when the terminal is ≥ 140 columns and
  `diff_style` is `split`.
- **Thinking:** one line `▸ Thinking · 3s` collapsed, Tab on it expands just that block
  (fixes round 1's global Tab).
- **Status line:** keys hint on the left; context % and tokens on the right. Cost is not
  shown in round 2 (my call): ZeeChat has no price data, and adding it would mean a
  price table that goes stale or a desktop change.
- **Stopped turns** end with a dim `⊘ Stopped` line (round-1 gap).
- **Streaming:** text appears in batches at ≤ 30 fps (Ink's limit), with no flicker
  (round 1 turned off Ink's incremental rendering; round 2 must check flicker in conhost
  and Windows Terminal and, if needed, render the transcript as static lines with only
  the live area redrawn).
- **Glyph fallback:** if the console font lacks a glyph (conhost with raster fonts),
  `◆ ● ✓ ✗ ⊘ ▸ ❯ 📎` fall back to ASCII (`* * + x - > > +`). Setting
  `tui.ascii: true` forces it.

## Context and compaction

- `compaction.auto` (default true) keeps round 1's summarisation of earlier turns,
  using `small_model` if set. `keep_tokens` is how much recent conversation is kept
  verbatim; `buffer` is the free space to leave.
- `/compact` summarises now.
- The persisted `summary` lets a resumed session continue without re-summarising.
- `tool_output` caps replace the hard-coded round-1 caps for `read`/`shell` output
  (bounded: max_lines ≤ 20000, max_bytes ≤ 1 MB).

## Round-1 items folded in

- Prompt: after scrolling to the end, selection stays on Deny (round-1 parked ruling
  revisited because Enter changing meaning is surprising); resize that unlocks the
  prompt resets the selection; held Enter is ignored if it began before the prompt
  appeared.
- Per-model reasoning budget enforced in the terminal (round-1 gap).
- Context summary persisted (above).
- Markdown tables, stopped marker, per-item Tab (above).
- The "context full" provider-error text stays in the reply (round-1 fix) but is not
  sent back to the model in later turns.

## Leave room for (round 3)

- `zeechat run "..."` non-interactive mode: keep agents, commands and sessions usable
  without Ink.
- Remote MCP servers, skills, fetching `instructions` URLs, editor integration.

## Shape

- All new code lives in `cli/` except: (a) any host command needed (none expected:
  file search, MCP, HTTP already exist), and (b) engine opt-ins in `src/engine/` that
  keep desktop defaults (likely: per-call temperature/max_steps already exist; summary
  injection; dropping a message part from future requests).
- New `cli/src` areas (builder may reorganise): `settings/` (load, merge, substitute,
  validate, schema, trust), `instructions/`, `commands/`, `agents/` (registry, task
  tool), `sessions/` (index, resume, titles, export), `snapshots/`, `lsp/` (client,
  registry, tools, diagnostics), `format/`, `plugins/` (loader, sandboxed hooks),
  `theme/` (themes, colour depth, contrast), and `ui/` additions (welcome, pickers,
  command palette, file picker, sub-agent block, highlighter).
- The JSON Schema is generated from the same TypeScript definitions the validator uses
  (single source), committed, and copied into the bundle and installers.
- Packaging: no new native dependencies; everything bundles into the SEA (round 1
  rule). The highlighter and JSONC parser must be pure JS.

## Testing

- Unit tests for every new module: precedence and merge, substitution, validation
  messages (incl. "did you mean"), trust hashing, permission precedence (deny wins
  across files; project allow ignored without trust; RUNTIMES one-word allow refused),
  instruction discovery and caps, command templates (`$ARGUMENTS`, `$1`, `@`, `` !`` ``
  with permission), mention resolution, session index/resume/title fallback, snapshot
  record/undo/redo and the hand-edit conflict, agent tool filtering, task tool depth and
  permission routing, LSP client against a fake LSP server (JSON-RPC over pipes),
  diagnostics wait/timeout, formatter run/timeout, plugin loading (CJS/ESM), hook
  isolation (throw, hang), theme contrast in 16-colour mode, glyph fallback.
- One real-LSP integration test gated on `typescript-language-server` being installed
  (skipped otherwise).
- End-to-end smoke (extends round 1's `cli-smoke.ps1` and `mock-openai.mjs`): a project
  settings file with an allow rule (trust screen appears; after trusting, the command
  runs without a prompt), a custom command, `@file`, plan mode refusing an edit, a
  sub-agent call, `/undo` restoring the file, resume with `-c`, a theme switch; checked
  by screenshot in conhost and Windows Terminal.
- Existing suites stay green; desktop untouched.

## Build order

This is large, so it is built in four phases, each with its own plan, review and merge.
Only phase 1 is planned in detail first (my call); later phases are planned after the
previous one merges, so the plugin spike and real use can change them:

1. **Settings, trust and permissions; instructions; commands; `@file`; themes and the
   screen polish.** (Starts with the plugin-loading spike, since its result could change
   the plugin design.)
2. **Sessions (resume, titles, export), undo/redo, compaction settings, plan/build and
   custom agents.**
3. **Sub-agents and code intelligence (LSP, diagnostics after edits) and formatters.**
4. **Plugins.**

## Left to the builder

File layout inside `cli/`, the JSONC parser and highlighter libraries (pure JS, small),
the fuzzy matcher, exact prompt wording for plan/explore/general and `/init`, the logo
art, exact colour values of the built-in themes (within the contrast test), how the
transcript is virtualised with collapsible blocks, and LSP request timeouts other than
the 3 s diagnostics wait.
