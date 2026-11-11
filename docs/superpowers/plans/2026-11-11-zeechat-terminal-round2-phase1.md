# ZeeChat Terminal Round 2, Phase 1 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Users can shape `zeechat` with a `zeechat-terminal-settings.json` (model, providers, rules, commands, shell, MCP, look and keys), safely through a folder trust screen, with project instructions, custom slash commands, `@file` mentions, themes and a polished screen.

**Architecture:** All new code is in `cli/` (Node + Ink 6, bundled into the `zeechat.exe` SEA). A `settings/` module loads, substitutes, merges and validates JSONC files into one typed `ZSettings`; `trust/` decides which project parts may apply; the existing permission `Gate`, `loadConfig`, `AgentSession`, system prompt and UI read from `ZSettings`. A theme layer replaces the round-1 hard-coded colours. No host or desktop changes.

**Tech Stack:** TypeScript, React 19, Ink 6, Vitest, esbuild + Node 22 SEA; new pure-JS deps `jsonc-parser`, `zod` (v4, for validation and JSON Schema generation), `picomatch` (globs, made a direct dependency); `shiki` (already a dependency) with its JavaScript regex engine for highlighting.

**Spec:** `docs/superpowers/specs/2026-11-11-zeechat-terminal-round2-design.md` (approved 2026-11-11). Round 1 spec: `docs/superpowers/specs/2026-11-11-zeechat-terminal-design.md`. Read the round-2 spec before any task; this plan argues from it.

## Global Constraints

- Phase 1 scope only: settings, trust, permissions rules + MCP always-allow, settings-file providers, shell/MCP/tool_output settings, instructions + `/init`, custom commands + palette, `@file`, themes + screen polish, round-1 prompt fixes, plugin-loading spike. Sessions/undo/agents (phase 2), sub-agents/LSP/formatters (phase 3) and plugins (phase 4) are not built; their settings keys are accepted by the schema and ignored with no warning (`agents`, `lsp`, `formatter`, `plugins`, `snapshots`, `compaction.*` except `auto`).
- The desktop app's behaviour must not change. `npm test`, `npm run typecheck` and `cargo test --manifest-path src-tauri/Cargo.toml` stay green after every task. No changes under `src/` or `src-tauri/` unless a task says so.
- The terminal never writes desktop data. The only settings key ZeeChat ever writes is `theme` in the **global** settings file, edited in place so comments survive.
- Never print, log or write an API key, header value, MCP env value, or a value that came from `{env:...}`/`{file:...}` in a `api_key`, `headers` or `env` field. `/config` masks them as `••••`.
- A literal (non-substituted) `api_key` in any settings file is refused with: `<file>: providers.<name>.api_key must come from {env:NAME} or {file:path}, not be written in the file.`
- Desktop providers and every model they list keep appearing in the model picker exactly as in round 1; settings-file providers appear alongside them. Only `disabled_providers` hides a desktop provider.
- Project-level allow rules, MCP servers, shell `env`/`program`, and commands that pin `agent` never apply until the folder is trusted (spec "Trust"). The global file is always trusted.
- Permission order (spec): deny (any file) → ask (any file) → allow (trusted rules, stored always-allow, session approval) → round-1 default. RUNTIMES one-word allow patterns are refused. Non-PowerShell shells never auto-allow.
- Everything bundles into the SEA: pure JS only, no native modules, no runtime `require` of files (except the plugin loader proven in Task 0, not used in phase 1).
- Must stay legible in conhost (PowerShell 5.1) and Windows Terminal, dark and light backgrounds.
- Never call `127.0.0.1:9931`; tests use temp dirs and fakes; the real `%APPDATA%\com.zeechat.app` is never opened by tests.
- Line endings: many repo files mix LF/CRLF; edit existing files with the Edit tool only and check `git diff --stat`. New files LF.
- Commit after each task; messages end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review Focus

1. **A settings file saved mid-edit with a JSON syntax error** (missing comma, unterminated string): the app still starts with one notice naming the file, line and column, and every other file's settings still apply. Test: Task 1, `syntax error reports line and column and keeps other files`.
2. **A cloned repo whose project file allows `"*"`-style shell rules, adds an MCP server or sets `shell.env`**: nothing from those parts applies before trust; after trust, editing the file brings the trust screen back listing only what changed. Test: Task 2, `changed risky parts re-prompt`.
3. **A secret reaching the screen**: an `api_key`/`headers`/`env` value from `{env:}` or a literal key appears in no warning, `/config` output, session file or error. Test: Task 4, `secrets never appear in warnings or config view`.
4. **A built-in theme on a light conhost background in 16-colour mode**: every text role has WCAG contrast ≥ 4.5 against both black and white consoles after 16-colour mapping. Test: Task 9, `built-in themes are readable in 16 colours on black and white`.
5. **Wide and East-Asian text in Markdown tables and the header** (CJK, emoji, long paths): columns stay aligned and no line exceeds the terminal width. Test: Task 11, `tables align with wide characters and never overflow`.

---

### Task 0: Plugin-loading spike (throwaway)

Decides whether phase 4 plugins can load inside the signed SEA. Code lives in the session scratchpad, not the repo; only the decision is kept.

**Files:**
- Modify: this plan, "Plugin loading decision" line below

- [ ] **Step 1:** In a scratch copy of the round-1 SEA recipe (`cli/scripts/bundle.mjs`, `build.mjs`), make an entry that, given a path, loads (a) a CJS plugin via `module.createRequire(<plugin path>)` that itself `require`s a sibling local file, and (b) an ESM plugin via `await import(pathToFileURL(p).href)`; each exports a function returning `{ hello: () => "hi" }`.
- [ ] **Step 2:** Build the SEA, sign a copy with `signtool sign /fd SHA256 /sha1 90B5A30DD690CB9EA272644B548290D8F39ADDEF`, run it against both plugins from a different working directory. Pass: both print `hi`; a plugin that throws at load gives a catchable error; startup stays under 1 s.
- [ ] **Step 3:** Record the result and commit the plan change:

  **Plugin loading decision:** both work inside the signed SEA, run from a different cwd than the exe and the plugins, no flags. CJS via `createRequire(pluginPath)(pluginPath)`: yes (plugin `require`d a sibling `.js` and a `.json`). ESM via `await import(pathToFileURL(p).href)`: yes (plugin imported a sibling `.mjs`; top-level await in a plugin also loads); a bare Windows path to `import()` fails with ERR_UNSUPPORTED_ESM_URL_SCHEME, so always use the file URL. Errors: a plugin that throws at load is an ordinary catchable exception for both kinds (message is the plugin's own); a missing file gives MODULE_NOT_FOUND (CJS) or ERR_MODULE_NOT_FOUND (ESM), also catchable. Startup (7 runs, no Ink): about 26 ms with no plugin, 28 ms with a CJS plugin, 30 ms with an ESM plugin, so under 5 ms each. Caveats: bare-package imports from a plugin resolve only from the plugin's own folder (untested; per Node rules, the host bundle's packages are not reachable, so pass host APIs in as arguments); plugins run with full process privileges outside the exe's Authenticode signature. Spike: session scratchpad plugin-spike.

### Task 1: Settings core (load, substitute, merge, validate, schema)

**Files:**
- Modify: `package.json` (dependencies: `jsonc-parser`, `zod@^4`, `picomatch`; devDeps `@types/picomatch`; script `"build:schema": "node cli/scripts/schema.mjs"`)
- Create: `cli/src/settings/schema.ts` (zod schema + `ZSettings` type + `DEFAULTS`), `cli/src/settings/discover.ts`, `cli/src/settings/substitute.ts`, `cli/src/settings/merge.ts`, `cli/src/settings/load.ts`, `cli/scripts/schema.mjs`, `cli/schema/zeechat-terminal-settings.schema.json` (generated, committed)
- Test: `cli/src/settings/*.test.ts`

**Interfaces:**
- Produces `SETTINGS_FILE = "zeechat-terminal-settings.json"`, `DOT_SETTINGS = ".zeechat/settings.json"`.
- Produces `ZSettings` (all keys optional, shapes exactly as the spec's "Keys" block; durations normalised to ms by the loader; `permissions` per tool is `Record<pattern, "allow"|"ask"|"deny"> | "allow"|"ask"|"deny"`).
- Produces `interface SettingsSource { scope: "global" | "project" | "flag"; path: string; raw: unknown }` and
  `loadSettings(opts: { folder: string; dataDir: string; configPath?: string; env?: NodeJS.ProcessEnv }): Promise<{ settings: ZSettings; sources: SettingsSource[]; warnings: string[]; secretValues: Set<string> }>`.
  `secretValues` collects every string substituted into or written in an `api_key`, `headers.*` or `env.*` field (Task 4 masks them).
- Produces `findProjectSettings(folder: string): Promise<string | undefined>`: walk up from `folder`, stopping after the first folder that contains `.git`; in each folder prefer `.zeechat/settings.json` over `zeechat-terminal-settings.json`; return the first found.
- Produces `substitute(value: unknown, baseDir: string, env: NodeJS.ProcessEnv): { value: unknown; warnings: string[] }`.
- Produces `mergeSettings(layers: ZSettings[]): ZSettings`: objects deep-merge, arrays and scalars replace; **except** `permissions`, which is not merged here (Task 3 keeps per-source layers).
- Produces `describeError(file, issue): string` with did-you-mean for unknown keys (Levenshtein ≤ 2 against known keys at that level).

- [ ] **Step 1: Write failing tests**
  - `discover`: project file found in a parent; `.zeechat/settings.json` wins in the same folder; walk stops at the git root (a file above the repo is ignored); `configPath` replaces discovery.
  - `substitute`: `{env:X}` set/unset → value/""; `{file:rel}` relative to the settings file's folder, `~\` expansion, trailing newline trimmed; missing file → "" plus warning `… {file:missing.txt} not found`; multiple substitutions in one string; non-string values untouched.
  - `merge`: global `tui.mouse:true` + project `tui.scroll_speed:5` → both; project `instructions` array replaces global; flag `model` beats project.
  - `load`: JSONC with comments and trailing commas parses; **`syntax error reports line and column and keeps other files`** (bad project file → warning `zeechat-terminal-settings.json:4:12: expected comma`, global settings still returned); unknown key → `"permisions" is not a setting. Did you mean "permissions"?` and the key ignored; wrong type in one section → that section ignored with a warning, others kept; durations `"30s"`, `"2m"`, `1500` → ms; `secretValues` contains an `{env:}` api_key's value; phase-2+ keys (`agents`, `lsp`, `plugins`, …) accepted silently.
  - `schema.mjs`: generated JSON Schema validates the spec's full example block (copy it into a fixture) and rejects `{"theme": 3}`.
- [ ] **Step 2:** Run `npx vitest run --config cli/vitest.config.ts cli/src/settings`; expected FAIL (modules missing).
- [ ] **Step 3:** Implement. Parse with `jsonc-parser` `parse(text, errors, { allowTrailingComma: true })` and map offsets to line/column; validate with zod `safeParse` per top-level key so one bad section doesn't drop the rest; generate the schema with zod's `z.toJSONSchema` from the same schema.
- [ ] **Step 4:** Run the settings tests, then `npm test` and `npm run typecheck`; expected PASS.
- [ ] **Step 5:** Commit `feat(cli): settings file loading, merging and validation`.

### Task 2: Folder trust

**Files:**
- Create: `cli/src/trust/risky.ts`, `cli/src/trust/store.ts`, `cli/src/ui/TrustScreen.tsx`
- Modify: `cli/src/main.tsx` (after `loadSettings`, before the session: show the trust screen when needed, then apply)
- Test: `cli/src/trust/*.test.ts`, `cli/src/ui/TrustScreen.test.tsx`

**Interfaces:**
- Consumes: `loadSettings`, `SettingsSource` (Task 1).
- Produces `riskyParts(project: ZSettings, folder: string): Promise<RiskyPart[]>` where `RiskyPart = { kind: "allow-rule" | "mcp-server" | "shell" | "command-agent" | "provider" | "plugin" | "lsp" | "formatter"; label: string; key: string }`. Phase 1 kinds produced: allow rules (every `allow` pattern in `permissions`), `mcp.servers.*`, `shell.program`/`shell.env`, `commands.*` with `agent`, `providers.*` (base_url can exfiltrate prompts), plus `.zeechat/commands/*.md` files with `agent` front matter. `plugins`/`lsp`/`formatter` entries are listed too (future phases) so trust covers them once.
- Produces `class TrustStore { constructor(file: string); load(): Promise<void>; status(folder: string, parts: RiskyPart[]): "trusted" | "untrusted" | "changed"; trust(folder: string, parts: RiskyPart[]): Promise<void>; changedSince(folder: string, parts: RiskyPart[]): RiskyPart[] }` over `<data dir>\cli\trust.json` `{ "<lower-case folder>": { "hash": "<sha256 of sorted part keys+labels>", "parts": [...] } }`; atomic writes; corrupt → `.bad` and empty.
- Produces `safeSettings(project: ZSettings): ZSettings` that removes exactly the risky parts.
- Produces `<TrustScreen parts={RiskyPart[]} changed?={RiskyPart[]} file={string} onChoice={(c: "trust" | "safe" | "show") => void} />`; options `Trust`, `Use safe settings only`, `Show the file`; default selection `Use safe settings only`; same 400 ms key guard and paste rules as `PermissionPrompt`.

- [ ] **Step 1: Write failing tests:** `risky parts listed per kind`; `no project file or no risky parts → no screen`; `trusted folder skips the screen`; **`changed risky parts re-prompt`** (trust, then add an MCP server → status `changed`, `changedSince` returns only the new server); `safe settings keep model, theme, tui, ask/deny rules and drop allow rules, mcp servers, shell program/env, providers, command agents`; `global file is never gated`; TrustScreen: `default is safe`, `Enter within 400 ms ignored`, `show prints the file path and opens editor callback`.
- [ ] **Step 2:** Run; expected FAIL.
- [ ] **Step 3:** Implement. "Show the file" opens it with `$VISUAL`/`$EDITOR`, else `notepad.exe`, without waiting, then re-shows the screen.
- [ ] **Step 4:** Run cli tests, `npm test`, typecheck; expected PASS.
- [ ] **Step 5:** Commit `feat(cli): trust screen for project settings that can run programs`.

### Task 3: Permission rules, MCP always-allow, `/permissions`

**Files:**
- Create: `cli/src/permissions/rules.ts`, `cli/src/ui/PermissionsView.tsx`
- Modify: `cli/src/permissions/gate.ts`, `cli/src/permissions/store.ts` (add `mcp: string[]` per folder), `cli/src/permissions/types.ts` (add `askTool(tool: string, subject: string): Promise<Decision>` for `fetch_url`/`web_search`; add `RuleDenied` text helper), `cli/src/agent/session.ts` (wrap `fetch_url`/`web_search` with `askTool`)
- Test: `cli/src/permissions/rules.test.ts`, additions to `gate.test.ts`, `store.test.ts`

**Interfaces:**
- Consumes: `SettingsSource`, per-source `permissions` (Task 1), trust status (Task 2).
- Produces `type Effect = "allow" | "ask" | "deny"`, `interface RuleLayer { source: string; trusted: boolean; rules: ZSettings["permissions"] }`, and
  `evaluate(tool: "shell" | "edit" | "write" | "read" | "mcp" | "fetch_url" | "web_search", subject: string, layers: RuleLayer[], shellIsPowerShell: boolean): { effect?: Effect; rule?: string; source?: string }`:
  any matching `deny` → deny; else any matching `ask` → ask; else a matching `allow` from a `trusted` layer → allow; else undefined. Shell subjects are split with round-1 `splitCommand`; a shell `allow` needs every part to match an allow pattern and `splitCommand !== null` and `shellIsPowerShell`; any part matching deny/ask applies. Patterns via `picomatch` with `{ nocase: true, dot: true }`; shell patterns treat `*` as "any characters including spaces" (convert to a regex, not picomatch); `edit`/`write`/`read` subjects are folder-relative `/` paths (absolute for outside). Write rules fall back to `edit` rules when no `write` key exists.
- Produces `validateRules(layer): string[]`: refuses `allow` shell patterns that reduce to a one-word RUNTIMES command (reuse `isBlanketRule`) with `<file>: "node*" would allow any node command; name the full command instead.`
- Gate order (spec "Order of sources"): `evaluate` deny → return deny with text `This action is not allowed by the user's settings (rule "<pattern>" in <file>).`; ask → prompt (session approvals and stored rules ignored); allow or stored rule or session approval → allow; else round-1 behaviour.
- MCP prompt gains option `{ value: "always", label: "Always allow this tool in this folder" }`, stored via `PermissionStore.addMcpRule(folder, tool)`.
- Produces `<PermissionsView rules={ListedRule[]} onRemove={(r) => void} />` listing every active rule with effect, pattern, tool and source (settings file path or "saved in permissions.json"); `d` removes a saved rule (not settings-file rules: shows "edit <file> to change this").

- [ ] **Step 1: Write failing tests:** `deny anywhere wins over allow elsewhere`; `ask beats stored always-allow and session approval`; `project allow ignored when untrusted`; `shell allow needs every part`; `shell allow refused for non-PowerShell`; `"node*" allow refused with warning`; `edit glob src/** allows src/a/b.ts not lib/x.ts`; `write falls back to edit rules`; `bare "fetch_url": "ask" prompts every time`; `mcp always-allow stored and reused`; `deny text names rule and file`; `round-1 compound/disguised commands still ask with an allow "npm test*"` (reuse the five Review-Focus commands from round 1).
- [ ] **Step 2:** Run; expected FAIL.
- [ ] **Step 3:** Implement; `/permissions` command opens `PermissionsView` (wired in Task 7's command registry, so here expose `listRules()` on Gate and a test-only render).
- [ ] **Step 4:** Run cli tests, `npm test`, typecheck; expected PASS.
- [ ] **Step 5:** Commit `feat(cli): permission rules from settings and MCP always-allow`.

### Task 4: Settings-file providers and model settings

**Files:**
- Modify: `cli/src/config/load.ts`, `cli/src/config/model.ts`, `cli/src/ui/ModelPicker.tsx`
- Create: `cli/src/config/settingsProviders.ts`, `cli/src/settings/mask.ts`
- Test: `cli/src/config/settingsProviders.test.ts`, additions to `load.test.ts`, `model.test.ts`

**Interfaces:**
- Consumes: `ZSettings.providers`, `disabled_providers`, `model`, `small_model`, `secretValues` (Task 1); trust (Task 2: providers are risky, so only applied when trusted or global).
- Produces `settingsProviders(s: ZSettings, sourceOf: (key: string) => string): { providers: Array<{ cfg: ProviderConfig; apiKey?: string; fromSettings: true }>; warnings: string[] }`. Map `kind`: `openai` → kind `openai` flavor default; `openai-compatible` → kind `openai`, flavor generic; `anthropic`, `gemini`, `ollama` → same kinds; `llamacpp` → kind `openai` with flavor `llamacpp` (check the engine's flavor names in `src/engine/types.ts` and use the real value). Ids are `settings:<name>`; models from the listed ids with `tools: true` unless the entry says otherwise. Literal api_key → refused (Global Constraints text), provider skipped.
- `loadConfig(settings?: ZSettings)` returns desktop providers (minus `disabled_providers`, matched by name or id, case-insensitive) **plus** settings providers; each provider entry gains `origin: "desktop" | "settings"`. No desktop provider or model is ever dropped otherwise.
- `pickModel` order becomes: `--model` → settings `model` → `state.lastModel` → desktop default → first enabled.
- Produces `maskSecrets(text: string, secrets: Set<string>): string` replacing each secret (length ≥ 4) with `••••`.
- ModelPicker groups by provider and labels settings providers `(settings)`.

- [ ] **Step 1: Write failing tests:** `desktop providers and all their models are kept when settings add providers`; `disabled_providers hides only the named desktop provider`; `literal api_key refused and provider skipped`; `{env:} api_key used`; `kind mapping per kind`; `untrusted project providers ignored, global ones used`; `settings model beats last-used`; **`secrets never appear in warnings or config view`** (env key value and header value not present in any warning, `maskSecrets` output, or the `/config` render from Task 12's `renderConfig` — add a placeholder test here that Task 12 extends).
- [ ] **Step 2:** Run; expected FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run cli tests, `npm test`, typecheck; expected PASS.
- [ ] **Step 5:** Commit `feat(cli): providers and models from the settings file`.

### Task 5: Shell, MCP and tool-output settings

**Files:**
- Modify: `cli/src/tools/shell.ts`, `cli/src/agent/mcp.ts`, `cli/src/agent/session.ts`, `cli/src/tools/read.ts`, `cli/src/tools/common.ts`
- Test: additions to `shell.test.ts`, `mcp.test.ts` (create if absent), `files.test.ts`

**Interfaces:**
- Consumes: `ZSettings.shell`, `mcp`, `tool_output` (Task 1); `evaluate`'s `shellIsPowerShell` (Task 3).
- `detectShell(program?: string)`: `pwsh` | `powershell` | `cmd` | absolute exe path; returns `{ exe, name, family: "powershell" | "cmd" | "other" }`. For `cmd`: run `cmd.exe /d /s /c "<command>"`, exit code is the process's, description says it is cmd.exe and to use cmd syntax. For `other`: run `<exe> -c "<command>"`, description names the exe. Tree kill, timeout, output elision unchanged for all.
- `shell.timeout` sets the default (clamped to `MAX_TIMEOUT_MS`); `shell.env` merged into the child env (trusted/global only).
- `startMcp(config, extra: ZSettings["mcp"])`: also starts `mcp.servers.*` (stdio; `command[0]` program, rest args; `env` with substitution; `enabled:false` skipped; `timeout` passed if the engine supports one, else ignored with no warning); `mcp.disabled` hides desktop servers by id or name. Ids `settings:<name>`.
- `tool_output.max_lines`/`max_bytes` replace `read`'s 2000 lines / 256 KB and `shell`'s 30000-char elision (bytes → chars at 1:1), clamped to max_lines ≤ 20000, max_bytes ≤ 1 MB.

- [ ] **Step 1: Write failing tests:** `cmd shell runs and reports exit code` (real `cmd.exe`: `exit /b 3` → `Exit code: 3`); `cmd shell never auto-allows` (Gate with allow rule, cmd family → prompt); `shell.timeout default applied and clamped`; `shell.env reaches the command` (`echo %CI%` / `$env:CI`); `settings MCP server started with substituted env, disabled desktop server hidden`; `tool_output limits applied and clamped`.
- [ ] **Step 2:** Run; expected FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run cli tests, `npm test`, typecheck; expected PASS.
- [ ] **Step 5:** Commit `feat(cli): shell, MCP and tool-output settings`.

### Task 6: Project instructions and `/init`

**Files:**
- Create: `cli/src/instructions/load.ts`
- Modify: `cli/src/agent/systemPrompt.ts` (`buildAgentSystemPrompt(env, extra?: string)`), `cli/src/agent/session.ts`
- Test: `cli/src/instructions/load.test.ts`, addition to `systemPrompt.test.ts`

**Interfaces:**
- Produces `loadInstructions(opts: { folder: string; dataDir: string; settings: ZSettings; sources: SettingsSource[] }): Promise<{ text: string; files: string[]; warnings: string[] }>`. Order and rules exactly as the spec "Project instructions": global `<data dir>\cli\AGENTS.md`; then from git root down to `folder`, in each folder `AGENTS.md` then `ZEECHAT.md`; `CLAUDE.md` only in a folder that has neither; then `instructions` globs relative to the settings file that listed them; `https://` entries skipped with warning `instructions: URLs are not loaded yet (<url>)`. Each file wrapped as `## <relative path>\n\n<content>`. Total cap 32768 bytes; when cut, append `[instructions truncated at 32 KB]` and warn.
- `buildAgentSystemPrompt(env, extra)` appends `\n\nProject instructions:\n\n<extra>` when `extra` is non-empty; output identical to round 1 when absent.
- `/init` sends the fixed prompt `INIT_PROMPT` (builder writes: ask the agent to study the repo and write a concise `AGENTS.md` with build/test commands, layout, conventions; edit permission applies).
- Instructions load once per session (stable prompt); the welcome view (Task 10) lists `files`.

- [ ] **Step 1: Write failing tests:** `order: global, root, subfolder; AGENTS before ZEECHAT`; `CLAUDE.md only when neither exists`; `instructions globs relative to their settings file`; `url skipped with warning`; `32 KB cap with marker`; `system prompt unchanged without instructions`; `prompt identical across two builds`.
- [ ] **Step 2:** Run; expected FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run cli tests, `npm test`, typecheck; expected PASS.
- [ ] **Step 5:** Commit `feat(cli): project instructions (AGENTS.md) and /init`.

### Task 7: Command registry, custom commands and the palette

**Files:**
- Create: `cli/src/commands/registry.ts`, `cli/src/commands/template.ts`, `cli/src/ui/CommandPalette.tsx`
- Modify: `cli/src/ui/App.tsx` (replace the inline `/command` switch with the registry), `cli/src/ui/Input.tsx` (open palette on leading `/`)
- Test: `cli/src/commands/*.test.ts`, `cli/src/ui/CommandPalette.test.tsx`

**Interfaces:**
- Produces `interface CommandDef { name: string; description: string; source: "builtin" | string; run?: (args: string, ctx: CommandCtx) => void | Promise<void>; template?: string; agent?: string; model?: string }` and `loadCommands(opts: { folder: string; dataDir: string; settings: ZSettings; trusted: boolean }): Promise<{ commands: CommandDef[]; warnings: string[] }>`. Sources: built-ins; settings `commands`; `<data dir>\cli\commands\**\*.md`; `.zeechat\commands\**\*.md` (sub-folder → `folder:name`); Markdown front matter (`---` YAML-ish `key: value` lines; builder parses the three keys `description`, `agent`, `model` only). Clash with a built-in → skipped with warning `/review from <file> clashes with a built-in command; skipped.`; `agent` on an untrusted project command → command kept, `agent` dropped (phase 2 uses agents; in phase 1 `agent`/`model` are stored but only `model` applies, switching the model for that one turn).
- Phase-1 built-ins: `/model`, `/new`, `/theme`, `/config`, `/permissions`, `/init`, `/help`, `/exit` (later phases add the rest).
- Produces `expandTemplate(template: string, args: string, deps: { folder: string; readMention: (p: string) => Promise<string>; runShell: (cmd: string) => Promise<string> }): Promise<string>`: `$ARGUMENTS`, `$1`…`$9` (whitespace-split, quotes respected), `@path` (via Task 8's resolver), `` !`cmd` `` (via the shell tool, so it asks permission; output inlined; denial inlines the denial text).
- Produces `<CommandPalette query={string} commands={CommandDef[]} onPick={(c) => void} onCancel={() => void} />`: opens when the input starts with `/`, fuzzy-filters by name then description, shows up to 8 with descriptions, Up/Down/Tab/Enter, Esc closes.
- `/help` lists built-ins and custom commands with descriptions.

- [ ] **Step 1: Write failing tests:** `settings and markdown commands loaded with sources`; `subfolder name folder:name`; `builtin clash skipped with warning`; `$ARGUMENTS and $1 expanded, quoted args kept together`; `!cmd goes through shell permission and denial is inlined`; `@path inlined`; palette `filters as you type`, `Enter runs, Esc closes`, `unknown /x still shows the round-1 message`.
- [ ] **Step 2:** Run; expected FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run cli tests, `npm test`, typecheck; expected PASS.
- [ ] **Step 5:** Commit `feat(cli): custom slash commands and command palette`.

### Task 8: `@file` mentions

**Files:**
- Create: `cli/src/mentions/resolve.ts`, `cli/src/ui/FilePicker.tsx`, `cli/src/ui/fuzzy.ts`
- Modify: `cli/src/ui/Input.tsx`, `cli/src/agent/session.ts` (`send(text, ui, attachments?: Part[])`)
- Test: `cli/src/mentions/resolve.test.ts`, `cli/src/ui/FilePicker.test.tsx`, `cli/src/ui/fuzzy.test.ts`

**Interfaces:**
- Consumes: host `fs_glob` (round 1), `resolvePath`/`readTextFile` and read caps (round 1 `tools/`, `tool_output` from Task 5), `PermissionGate.askOutside`.
- Produces `findMentions(text: string): string[]` (`@` followed by a path token, not inside backticks, not an email; `@"path with spaces"` supported).
- Produces `resolveMentions(paths: string[], deps: { root: string; host: HostClient; gate: PermissionGate; vision: boolean; toolOutput: { max_lines: number; max_bytes: number } }): Promise<{ parts: Part[]; notices: string[] }>`: text file → `{type: "text"}` part `<file path="rel">\n…\n</file>` capped like `read`; folder → listing like the `list` tool; image (`.png .jpg .jpeg .gif .webp`, ≤ 5 MB) → `{type: "image", mime, data: base64, name}` when `vision`, else notice; binary → notice `@x.bin is not a text file; not attached`; outside the folder → `askOutside("mention", abs)`.
- Produces `fuzzyScore(query: string, candidate: string): number | undefined` (subsequence match, bonuses for path-segment starts and consecutive runs).
- Produces `<FilePicker query={string} root={string} host={HostClient} onPick={(rel) => void} onCancel={() => void} />`: opens after `@` at a word start, lists up to 10 matches from `fs_glob("**/*", 5000)` cached per session, Tab/Enter inserts `@rel` (quoted if it has spaces), Esc closes.
- The transcript shows each attachment as `📎 <rel> (<n> lines)` (glyph falls back per Task 9).

- [ ] **Step 1: Write failing tests:** `mentions parsed, emails and code spans ignored, quoted paths`; `text attached with cap`; `folder attached as listing`; `image attached only when vision`; `binary gives notice`; `outside path asks and denial skips it`; `fuzzy ranks segment starts first`; picker `opens on @, inserts on Enter, quotes spaces`.
- [ ] **Step 2:** Run; expected FAIL.
- [ ] **Step 3:** Implement (`vision` from the selected model's info).
- [ ] **Step 4:** Run cli tests, `npm test`, typecheck; expected PASS.
- [ ] **Step 5:** Commit `feat(cli): @file mentions with a fuzzy file picker`.

### Task 9: Theme system and glyphs

**Files:**
- Create: `cli/src/theme/roles.ts`, `cli/src/theme/builtin.ts`, `cli/src/theme/color.ts`, `cli/src/theme/load.ts`, `cli/src/theme/context.tsx`, `cli/src/theme/glyphs.ts`
- Modify: `cli/src/ui/theme.ts` (re-export from `theme/` for compatibility, then remove direct `COLOR`/`ACCENT` uses across `cli/src/ui/*`)
- Test: `cli/src/theme/*.test.ts`

**Interfaces:**
- Produces `ROLES` (exactly the spec's role list: `accent text muted border user assistant thinking tool success warning error diff_add diff_remove diff_add_bg diff_remove_bg code_keyword code_string code_comment code_number code_function selection agent_build agent_plan`) and `type Theme = { name: string; roles: Record<Role, string | { dark: string; light: string }> }` where a value is `#rrggbb`, an ANSI name (`black red green yellow blue magenta cyan white` and `bright*`/`gray`), or `"none"`.
- Produces `BUILTIN_THEMES`: `scarlet` (default; `accent: "#FF1744"`, text/assistant `"none"`), `ember`, `ocean`, `forest`, `graphite`, `paper`, `high-contrast`, `terminal` (ANSI names only). Builder chooses colours within the contrast test.
- Produces `detectColorDepth(env: NodeJS.ProcessEnv, isConhost: boolean): 16 | 256 | 16m` (`COLORTERM=truecolor|24bit` or `WT_SESSION` → 16m; legacy conhost → 16; else 256) and `toDepth(color: string, depth): string` (nearest ANSI-16 by sRGB distance for depth 16).
- Produces `contrast(fg: string, bg: string): number` (WCAG relative luminance).
- Produces `loadThemes(opts: { dataDir: string; folder: string }): Promise<{ themes: Theme[]; warnings: string[] }>` (built-ins + `<data dir>\cli\themes\*.json` + `.zeechat\themes\*.json`; invalid theme files warned and skipped).
- Produces `<ThemeProvider theme={Theme} depth={...} background={"dark"|"light"}>` and `useTheme(): (role: Role) => string | undefined` (undefined = terminal default).
- Produces `detectBackground(): Promise<"dark" | "light">` (OSC 11 query with 150 ms timeout when `WT_SESSION` is set; else `"dark"`); `"theme": "auto"` → `scarlet` on dark, `paper` on light.
- Produces `GLYPHS` with fancy and ASCII sets: `◆ ● ✓ ✗ ⊘ ▸ ❯ 📎` → `* * + x - > > +`, plus round 1's `─ − … •`; `glyphs(ascii: boolean)`; ascii when `tui.ascii` or legacy conhost with a raster font (builder: detect via `GetCurrentConsoleFontEx` is not available from Node — use `tui.ascii` plus the heuristic "legacy conhost (no `WT_SESSION`, Windows build < 10.0.17763) → ascii").

- [ ] **Step 1: Write failing tests:** **`built-in themes are readable in 16 colours on black and white`** (for every built-in theme and every text role — `text user assistant thinking tool success warning error muted` — after `toDepth(…, 16)`, contrast ≥ 4.5 against `#000000` and `#FFFFFF`, using the theme's `light`/`dark` variant for the matching background; roles set to `"none"` pass); `toDepth maps #FF1744 to red/brightRed`; `custom theme loaded, invalid one warned`; `auto picks paper on light`; `ascii glyph set`.
- [ ] **Step 2:** Run; expected FAIL.
- [ ] **Step 3:** Implement; switch every `ui/*` colour use to `useTheme()` roles (keep round-1 visuals under `scarlet`).
- [ ] **Step 4:** Run cli tests (all existing UI tests still pass), `npm test`, typecheck; expected PASS.
- [ ] **Step 5:** Commit `feat(cli): themes, colour depth and glyph fallback`.

### Task 10: Screen polish A — header, welcome, tool lines, status line

**Files:**
- Create: `cli/src/ui/Header.tsx`, `cli/src/ui/Welcome.tsx`, `cli/src/ui/gitStatus.ts`, `cli/src/ui/Spinner.tsx`
- Modify: `cli/src/ui/App.tsx`, `cli/src/ui/ToolLine.tsx`, `cli/src/ui/Footer.tsx`, `cli/src/ui/Transcript.tsx`
- Test: `cli/src/ui/Header.test.tsx`, `Welcome.test.tsx`, `gitStatus.test.ts`, additions to `ToolLine.test.tsx`, `Footer.test.tsx`, `App.test.tsx`

**Interfaces:**
- Produces `gitStatus(folder: string, run?: (args: string[]) => Promise<string>): Promise<{ branch: string; dirty: boolean } | undefined>` via `git status --porcelain=v1 -b` (2 s timeout; undefined when not a repo or git missing). Refreshed at start and after each turn.
- `<Header folder model agent git width />`: `◆ ZeeChat` (accent), folder (middle-truncated to fit), `· <branch> ✓|●`, right-aligned `<agent> · <model>`; never wraps.
- `<Welcome width model folder extras={{ instructions: string[]; mcp: string[]; providers: number }} />`: block-letter logo when width ≥ 60 (builder draws it, ≤ 6 rows), else `ZeeChat`; folder and model lines; one line per extra; tips exactly: `/ commands`, `@ files`, `/theme looks`, `Ctrl+C twice to quit` (the spec's plan-mode and sessions tips arrive with phase 2).
- ToolLine: state icon (`Spinner` while running, `●` done, `✗` error, `⊘` denied), tool name padded to 6, target, right-aligned result; shell shows elapsed seconds while running and `· <n>s` when done.
- Footer: left `/ commands · @ files · Esc stop`, right `<p>% · <n.n>k tokens` (no cost).
- Transcript: a stopped turn ends with a muted `⊘ Stopped` line (round-1 gap); thinking and diff/command-output blocks are individually expandable: Up/Down move a focus marker between expandable items when the input is empty, Tab toggles the focused one (replaces round-1 global Tab; `tui.show_thinking` sets the initial state for thinking: collapsed | expanded | hidden).

- [ ] **Step 1: Write failing tests:** `header fits 60, 80, 200 columns without wrapping`; `git status parsed (branch, dirty)`; `not a repo → no git segment`; `welcome shows logo ≥ 60 cols and plain name below`; `welcome lists instruction files and MCP servers`; `tool line icons per state`; `shell elapsed time`; `footer has no cost`; `stopped marker after Esc`; `Tab toggles only the focused block`; `show_thinking hidden hides thinking lines`.
- [ ] **Step 2:** Run; expected FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run cli tests, `npm test`, typecheck; expected PASS.
- [ ] **Step 5:** Commit `feat(cli): header, welcome view, tool lines and status line`.

### Task 11: Screen polish B — Markdown, code highlighting, diffs

**Files:**
- Create: `cli/src/ui/highlight.ts`, `cli/src/ui/MarkdownTable.ts`
- Modify: `cli/src/ui/Markdown.tsx`, `cli/src/ui/Diff.tsx`, `cli/scripts/bundle.mjs` (only if shiki's JS engine needs an esbuild tweak; keep the patch plugin's throw-on-miss rule)
- Test: `cli/src/ui/highlight.test.ts`, additions to `Markdown.test.tsx`, `Diff.test.tsx`

**Interfaces:**
- Produces `highlight(code: string, lang: string | undefined): Promise<Line[]>` (`Line`/`Seg` from `ui/lines.tsx`) using shiki core with the JavaScript regex engine and grammars for exactly: `ts tsx js jsx json yaml python rust go csharp powershell bash sql html css markdown`; unknown language → plain lines; tokens mapped to roles `code_keyword code_string code_comment code_number code_function` by TextMate scope prefix (builder picks the scope table). Highlighter created once, lazily; failure → plain text, never throws.
- Markdown renders: headings (`#`–`###`, accent bold for `#`), bold/italic, inline code, links (underlined; OSC 8 hyperlinks when `WT_SESSION` is set), block quotes (`│ ` muted), task lists (`☐`/`☑` with ASCII fallback `[ ]`/`[x]`), fenced code in a bordered box with language label and `highlight`, and GFM tables.
- Produces `renderTable(rows: string[][], align: ("left" | "right" | "center")[], width: number): Line[]`: column widths by `textWidth` (round 1's wide-char-aware width); when too wide, shrink the widest columns and wrap cell text; borders `│ ─ ┼` (ASCII `| - +` fallback).
- Diff: line numbers (old/new gutters), added/removed backgrounds from `diff_add_bg`/`diff_remove_bg`, word-level highlight of changed words in paired -/+ lines (via the `diff` package `diffWordsWithSpace`), side-by-side when width ≥ 140 and `tui.diff_style === "split"`.
- Rendering must stay sanitised (round-1 `clean` on all text from the model or files) — highlighting runs on cleaned text.

- [ ] **Step 1: Write failing tests:** `typescript keywords and strings get their roles`; `unknown language plain`; `highlighter failure falls back`; **`tables align with wide characters and never overflow`** (a table with CJK, emoji and a long path at widths 40/80/120: every rendered line's `textWidth` ≤ width, column borders aligned); `markdown headings, quotes, task lists, links`; `OSC 8 only in Windows Terminal`; `ANSI escapes in code blocks are stripped`; `diff has line numbers and word highlights`; `split diff at 140 columns`.
- [ ] **Step 2:** Run; expected FAIL.
- [ ] **Step 3:** Implement; check `npm run build:cli` still bundles (shiki JS engine + grammars) and record the exe size change in the commit message.
- [ ] **Step 4:** Run cli tests, `npm test`, typecheck, `npm run build:cli`; expected PASS.
- [ ] **Step 5:** Commit `feat(cli): highlighted code, tables and richer diffs`.

### Task 12: `/theme`, `/config`, `zeechat config`, keybinds and tui settings

**Files:**
- Create: `cli/src/ui/ThemePicker.tsx`, `cli/src/ui/ConfigView.tsx`, `cli/src/settings/writeTheme.ts`, `cli/src/settings/init.ts`, `cli/src/ui/keybinds.ts`
- Modify: `cli/src/args.ts` (subcommands `config init [--project]`, `config path`; flags `--config <path>`, `--theme <name>`), `cli/src/main.tsx`, `cli/src/ui/App.tsx`, `cli/src/ui/Input.tsx`, `cli/src/ui/keys.ts`
- Test: `cli/src/ui/ThemePicker.test.tsx`, `cli/src/settings/writeTheme.test.ts`, `init.test.ts`, `cli/src/ui/keybinds.test.ts`, additions to `args.test.ts`

**Interfaces:**
- Produces `writeThemeSetting(globalFile: string, theme: string): Promise<void>`: create the file if missing (with `$schema`); else `jsonc-parser` `modify` + `applyEdits` on the `theme` key only; atomic write; comments and formatting elsewhere byte-identical.
- Produces `starterSettings(schemaPath: string, scope: "global" | "project"): string`: a commented JSONC file with `$schema` = `file:///` URL of `<dir of process.execPath>\zeechat-terminal-settings.schema.json` (dev: `cli/schema/…`), and commented examples of `model`, `permissions`, `commands`, `theme`, `tui`. `zeechat config init` writes the global file (refuses to overwrite: prints the path); `--project` writes `./zeechat-terminal-settings.json`; `zeechat config path` prints each file in effect with its scope, or `(none)`.
- `<ThemePicker themes current onPreview onPick onCancel />`: Up/Down previews live (App re-renders under the previewed theme), Enter saves via `writeThemeSetting`, Esc restores.
- Produces `renderConfig(settings: ZSettings, sources: SettingsSource[], secrets: Set<string>): Line[]` (merged settings as indented JSON with each top-level key's source file, secrets masked) for `<ConfigView>`; `/config` shows it with actions `e` open global file, `p` open/create project file, `r` reload (reloads settings, themes, commands, instructions; tool/permission changes apply now; provider changes from `/new`).
- Produces `parseKey(spec: string): KeyMatcher` (`enter`, `escape`, `tab`, `shift+tab`, `ctrl+<letter>`, `alt+enter`, `pageup`, `pagedown`, `up`, `down`) and `resolveKeybinds(user: ZSettings["keybinds"]): Record<Action, KeyMatcher>` for actions `submit newline stop details sessions undo agent_cycle` (phase-1 active: `submit newline stop details`; others reserved). Invalid spec → warning, default kept. `ctrl+c` cannot be rebound.
- `tui.mouse` replaces `ZEECHAT_MOUSE` (env still honoured as override), `tui.scroll_speed` lines per wheel step (1–20), `tui.timestamps` shows `HH:MM` before user messages.

- [ ] **Step 1: Write failing tests:** `writeTheme keeps comments and other keys byte-identical`; `writeTheme creates the file with $schema`; `starter file parses and validates against the schema`; `config init refuses to overwrite`; `config path lists sources`; `theme picker previews and Esc restores`; `config view masks secrets` (extends Task 4's secrets test with `renderConfig`); `keybind parse and invalid spec warning`; `ctrl+c not rebindable`; `scroll_speed applied`; args `config init --project`, `--theme ocean`.
- [ ] **Step 2:** Run; expected FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run cli tests, `npm test`, typecheck; expected PASS.
- [ ] **Step 5:** Commit `feat(cli): theme picker, config view and keybinds`.

### Task 13: Round-1 prompt fixes and flicker check

**Files:**
- Modify: `cli/src/ui/PermissionPrompt.tsx`, `cli/src/ui/keys.ts`, `cli/src/ui/App.tsx` / `Transcript.tsx` (only if flicker needs the static-lines approach)
- Test: additions to `PermissionPrompt.test.tsx`, `keys.test.ts`

**Interfaces:**
- After the detail has been scrolled to the end, the selection **stays on Deny** (spec "Round-1 items folded in"); allow options become selectable by arrow/number.
- A terminal resize that unlocks the prompt resets the selection to Deny.
- An Enter that is an auto-repeat of a key held since before the prompt appeared is ignored: ignore Enter events arriving < 100 ms after the previous Enter while the prompt is open and the first of them came before mount.
- Flicker: run the Task 14 smoke with a long streamed reply in conhost and Windows Terminal (screenshots at ~10 fps over 2 s); if lines visibly blank between frames, render finished transcript lines with Ink `<Static>`-style append-only output above a redrawn live region, keeping round 1's full-screen layout. Record the outcome in the task report.

- [ ] **Step 1: Write failing tests:** `after reaching the end selection stays on Deny`; `resize unlock resets to Deny`; `held Enter from before the prompt is ignored`; `deliberate Enter after release works`.
- [ ] **Step 2:** Run; expected FAIL.
- [ ] **Step 3:** Implement; do the flicker check.
- [ ] **Step 4:** Run cli tests, `npm test`, typecheck; expected PASS.
- [ ] **Step 5:** Commit `fix(cli): prompt selection stays on Deny; held Enter ignored`.

### Task 14: Packaging, smoke, docs

**Files:**
- Modify: `src-tauri/tauri.conf.json` (`bundle.resources`: `../cli/schema/zeechat-terminal-settings.schema.json` → `cli/zeechat-terminal-settings.schema.json`), `src-tauri/build.rs` (hide the new resource from tauri-build the same way as the two cli exes), `cli/scripts/build.mjs` (copy the schema to `cli/dist/`), `scripts/dev/cli-smoke.ps1`, `scripts/dev/mock-openai.mjs`, `README.md`, `scripts/dev/README.md`
- Test: smoke run (manual, screenshots)

- [ ] **Step 1:** `npm run build:schema` and confirm `git diff cli/schema` is empty (schema committed and current); `npm run build:cli`; `cli\dist\zeechat.exe config init` into a scratch `ZEECHAT_DATA_DIR`; open the result in VS Code-compatible JSON validation (`npx ajv-cli validate` against the schema, as a dev-only one-off) — expected valid.
- [ ] **Step 2:** Extend `cli-smoke.ps1` with `-Round2`: writes a project `zeechat-terminal-settings.json` with `permissions.shell: {"Get-Content*": "allow"}`, a `commands.hello` custom command, `theme: "ocean"`, and an `AGENTS.md`; extend `mock-openai.mjs` so a user message containing `round2-smoke` answers with a `shell` call `Get-Content hello.txt` then `Done.`, and echoes whether the system prompt contains the AGENTS.md text.
- [ ] **Step 3:** Run it in conhost and Windows Terminal (screenshots, same method as round 1 Task 14): trust screen appears → Trust → `/hello` expands → `@hello.txt` attaches → `round2-smoke` runs `Get-Content` **without** a prompt → `/theme` previews and saves → `/config` shows masked values → restart: no trust screen. Then edit the project file to add an MCP server → trust screen shows only that change. Then "Use safe settings only" path: `Get-Content` prompts.
- [ ] **Step 4:** README: extend "Use ZeeChat in the terminal" with a "Settings file" subsection (locations, `zeechat config init`, the trust screen, an example with `model`, `permissions`, `commands`, `theme`, keys only via `{env:}`), `@file`, custom commands, `AGENTS.md`, `/theme`, `/config`, `/permissions`.
- [ ] **Step 5:** Run `npm test`, `npm run typecheck`, `cargo test --manifest-path src-tauri/Cargo.toml`, `npm run build:cli`; expected all pass. Commit `docs: terminal settings file; test: round 2 phase 1 smoke`.
