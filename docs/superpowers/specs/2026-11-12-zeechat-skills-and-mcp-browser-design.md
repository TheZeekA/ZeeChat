# ZeeChat in the terminal: Skills, a Skills browser, and `/mcp` (design)

Date: 2026-11-12. Status: draft for the user's approval.

## Intent

The user wants people to improve how ZeeChat's terminal agent works on their kind of project without editing files by hand: "if a user wants to program in Python I would love the option in the app to download a Python Skill which would significantly improve the Python code." They also want MCP servers to be easy: browse public servers, install one, and manage the ones they have with `/mcp`, instead of hand-editing JSON and hunting for program paths (which took several tries when they set up their first servers).

User decisions so far:
- Content comes **from public lists**, searchable in full, **with clear warnings** (not a short checked list).
- Add **`/mcp`** to manage servers.

## What exists today (research, 2026-11-12)

- **MCP servers:** the official MCP Registry (`https://registry.modelcontextprotocol.io`) has a free, keyless JSON API: `GET /v0/servers?search=<text>&limit=<n>&cursor=<c>` → `{ servers: [{ server: { name, description, version, repository, packages?, remotes? }, _meta: { "io.modelcontextprotocol.registry/official": { status, isLatest, publishedAt, updatedAt } } }], metadata: { nextCursor, count } }`. Packages say how to install (npm / PyPI / OCI, with a stdio transport and declared environment variables, some marked secret); remotes are online services (HTTP). There is no verified badge or popularity signal; anyone can publish. (The builder must re-check the exact current path/version — sources disagree between `/v0` and `/v0.1`.)
- **Skills:** the open Agent Skills format (Anthropic; agentskills.io): a folder with `SKILL.md` (YAML front matter `name`, `description`; Markdown instructions) and optional helper files/scripts. Official examples: `github.com/anthropics/skills` (documents, web-app testing, MCP building; no dedicated Python skill found). Large community collections exist on GitHub (thousands of skills, unvetted), including Python ones. There is no single official keyless search API for skills.
- **ZeeChat terminal:** no skills support yet; MCP servers come from the desktop app plus `mcp.servers` in the settings file (stdio only; started at launch; changes apply on restart). ZeeChat writes only `theme` to the settings file today (atomic, keeps comments).

## Goals

1. **Skills in the agent.** ZeeChat's terminal agent can use installed skills: it knows which skills exist (name + description) and loads a skill's full instructions when the task calls for it.
2. **Skills browser (`/skills`).** Search public skills, read one before installing (description, source, licence if stated, the full `SKILL.md`, the list of files), install with one key after a clear warning, see installed skills, turn one off, update, or remove it.
3. **MCP browser and manager (`/mcp`).** See every server (desktop and terminal): running / failed (with the reason) / off; restart, turn off/on, remove (terminal ones). Search the MCP Registry, read an entry, install a server that runs on the PC after a clear warning, with the program found or installed for the user and any needed settings asked for.
4. **No hand-editing for the common cases.** ZeeChat writes the settings file entries itself (keeping the user's comments), finds program paths itself, and checks prerequisites (Node.js for npm servers, uv for PyPI servers) with an offer to install them.
5. Two small fixes found during the user's setup: settings-file errors show the offending line's text, and PATH entries written with `%VAR%` are expanded when looking up programs.

## Non-goals

- The desktop app (unchanged in this round; a desktop browser can follow later).
- Online (HTTP) MCP servers — listed but marked "online service, not supported yet".
- Running or "testing" skills or servers on install; rating, reviewing or publishing content.
- A ZeeChat-hosted catalogue or vetting service.

## Anti-goals (failure even if it works)

- Something downloaded runs code, or changes the AI's behaviour, without the user having seen a warning that says so and chosen it.
- A project folder (or a skill) can install, enable or change skills or servers by itself.
- A secret the user types (an API key a server needs) ends up in plain text in a file, a notice, a log or the model's context.
- Install silently fails or half-installs (a skill folder with some files missing, a settings entry pointing at nothing).

## Decided by the user
- Public, searchable sources with clear warnings.
- `/mcp` for management.

## My calls (the user can change any)
1. **Skill sources:** search covers (a) the official `anthropics/skills` repository and (b) a short default list of large public community skill collections on GitHub (the builder picks 2–4 active, permissively licensed ones and names them in the guide), indexed by reading their `SKILL.md` front matter, cached for 24 h; plus **"Install from a GitHub link"** for anything else. The list of collections is a setting (`skills.sources`) so users can add their own. Rationale: no single official skills API exists; this gives a big searchable list without depending on an unofficial aggregator's API.
2. **How skills are used:** like Claude's: the system prompt lists installed, enabled skills (name + one-line description, capped); a read-only tool `skill {name}` returns the skill's `SKILL.md` and its file list; the agent reads helper files with `read` and runs scripts only through the normal shell tool (normal approval prompts). Skills are available in every agent (plan included: the tool is read-only).
3. **Where skills live:** `<data dir>\cli\skills\<name>\` (yours, all folders) and `<project>\.zeechat\skills\<name>\` (project's, trust-gated like other project content: an untrusted project's skills are not offered).
4. **Warnings** (shown before every install, choice defaults to Cancel): skills — "Community skill, not checked by ZeeChat or Anthropic. It changes how the AI works and can include scripts; the AI asks before running any of them." — official ones say "From Anthropic's skills repository" instead of "Community". MCP servers — "Runs as a program on your PC with your permissions, downloaded from npm/PyPI by its publisher. Not checked by ZeeChat. Only install servers you trust." plus the publisher/repository link.
5. **Install safety for skills:** download only the skill's folder (size cap 5 MB, 200 files, no symlinks, names checked for path traversal), nothing runs on install, record source URL + commit + file hashes in `skills.json`; "Update" shows what changed before replacing.
6. **MCP install:** only registry entries with an npm or PyPI package using stdio are installable; ZeeChat writes `mcp.servers.<name>` into the user's own settings file with the right program found by full path (npx / uvx), arguments from the registry, and environment variables. **Secrets** (registry `isSecret` variables) are never written to the file: ZeeChat writes `{env:NAME}` and offers to store the value as a Windows user environment variable (via an approved command) — or the user sets it themselves. Missing Node.js / uv: offer `winget install OpenJS.NodeJS.LTS` / `winget install astral-sh.uv` through the normal approval prompt.
7. **`/mcp` changes** to terminal servers apply with a **restart of that server inside ZeeChat** (no app restart needed for add/remove/restart/on/off of terminal servers); desktop servers are shown read-only with "manage in the desktop app".
8. **Network:** only `registry.modelcontextprotocol.io`, `api.github.com`, `raw.githubusercontent.com` / `codeload.github.com`, and the npm/PyPI downloads that npx/uvx do themselves. Unauthenticated GitHub API limits (60 requests/hour) are respected with caching; a clear message when hit.
9. **ZeeChat writes more of the settings file** (skills and MCP entries, not just `theme`), always atomically and keeping comments, only in the user's own file, never a project file.

## Settled after the builder check (my calls)
10. **Secrets for MCP servers** are stored in Windows Credential Manager (as the desktop app does for its servers), under a terminal-only name `zeechat-cli-mcp:<server>:<VAR>`, written and read by `zeechat-host.exe` (a new host command; the desktop app itself is unchanged). The settings file holds a placeholder `{secret:<VAR>}` (new, only valid in `mcp.servers.*.env`), resolved when the server starts. The value is typed into a masked input, never shown, never on a command line, never in the model's context, added to the mask set. Works immediately (no restart, no `setx`).
11. **Install only into the user's own area** (`<data dir>\cli\skills`, the user's settings file). Project skills in `.zeechat\skills` are read-only support: listed in `/skills` as "project" and offered to the agent only when the folder is trusted; in an untrusted folder they're listed as "not offered: folder not trusted".
12. **Skill index:** one git-trees API call per source repository (plus raw `SKILL.md` fetches only for front matter, batched and cached), built lazily the first time `/skills` searches, with a progress line and partial results; cached 24 h in `<data dir>\cli\skills-index.json`; search is in-memory over that cache. An optional `skills.github_token` setting (`{env:GITHUB_TOKEN}` only) raises the rate limit; without it, hitting the limit shows "GitHub's limit for anonymous use was reached; try again in N minutes, or set skills.github_token".
13. **Skill changes take effect from the next `/new`** (the system prompt stays stable for prompt caching); the `skill` tool itself refuses a turned-off or removed skill immediately. Sub-agents see the same skills as their parent session.
14. **Installable MCP entries:** prefer an npm stdio package, else PyPI stdio; others (OCI, HTTP-only) are listed as not installable with the reason. Required arguments/variables are asked for in the install form (choices offered when the registry lists them; secrets in masked inputs); optional ones can be left blank. Packages are **pinned** to the registry version (`npx -y pkg@1.2.3`, `uvx pkg==1.2.3`); `/mcp` offers "Update to <newer>" when the registry has a newer version.
15. **MCP start and status:** each terminal server gets a start timeout (its `timeout` setting, default 30 s); the failure reason is the start error plus the last lines of stderr (masked). `/mcp` can restart, start or stop one terminal server without restarting ZeeChat; opt-in exports in the shared engine MCP module are allowed for this (desktop behaviour unchanged).
16. **After a winget install** of Node.js or uv, ZeeChat re-reads the user and machine PATH from the registry and looks the program up again; if it still isn't found, it says to open a new terminal.
17. **The two small fixes:** both settings-file parse errors and schema errors show the offending line's text (`  6 |  "time": { "command": [ … ]`) under the message; `%VAR%` expansion applies only to PATH folders used when looking up programs (unknown variables leave the entry skipped, as now).

## Constraints
- Windows; terminal only; no change to the desktop app; no new native dependencies (pure JS).
- Existing rules hold: programs started by full path; trust gates project content; secrets masked everywhere; deny/ask permission rules always win; tests never touch the network, the real data folder or real environment variables.

## Left to the builder
Exact screen layouts (follow `/sessions`, `/permissions`, `/git`), the community collections in the default list, index/cache format, the system-prompt wording for skills and its size cap, registry pagination UX, update/diff presentation, how prerequisites are detected.
