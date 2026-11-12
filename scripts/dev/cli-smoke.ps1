# Terminal agent smoke setup: a scratch data dir with a provider pointing at the mock server
# (scripts/dev/mock-openai.mjs, port 8089) and a scratch project folder holding hello.txt.
#
#   node scripts/dev/mock-openai.mjs            # in another window
#   powershell -File scripts/dev/cli-smoke.ps1 [-Root <dir>]
#
# then run the printed command and type `agent-smoke`: the mock reads hello.txt, edits
# "world" to "ZeeChat" and runs `Get-Content hello.txt` (approve both prompts), then says "Done.".
# Running it again resets hello.txt (sessions in the data dir are kept). Never touches
# %APPDATA%\com.zeechat.app.
#
# -Round2 also sets up the settings-file smoke in a second folder (project-r2): a project
# zeechat-terminal-settings.json that allows `Get-Content*`, adds a /hello command and picks the
# "ocean" theme, an AGENTS.md, and a global settings file whose provider key comes from
# {env:ZEECHAT_SMOKE_KEY} (so /config has something to mask). It forgets the folder's trust, so
# the trust screen comes up on the next start. Type `round2-smoke`: the mock runs
# `Get-Content hello.txt` (no prompt once trusted) and says whether it saw AGENTS.md.
#
# -Phase2 sets up the sessions / undo / agents smoke in a third folder (project-p2): hello.txt and a custom
# agent `reviewer` in .zeechat\agents (no allow rule, so only the plain first-visit question). It forgets
# every folder's trust, so that question comes up on the next start. Run the built terminal there (npm run build:cli
# first) with the command it prints, always with the scratch ZEECHAT_DATA_DIR and the DEBUG host (the
# release host ignores ZEECHAT_DATA_DIR and would open the real data folder). Manual steps, in order:
#   1. Trust the folder. Type `undo-smoke`; approve the edit. hello.txt now says "hello ZeeChat"; the diff shows.
#   2. Ctrl+Z (or /undo) with the box empty: "Undid: hello.txt." The turn disappears from the transcript,
#      `undo-smoke` is back in the box, and hello.txt says "hello world" again. /redo puts the edit back.
#      Edit hello.txt by hand (any text), send `undo-smoke` again, approve, then edit hello.txt by hand once more
#      and /undo: the Restore anyway / Skip this file / Cancel question shows (Cancel changes nothing).
#   3. Wait a few seconds: the title "Mock Chat Title" is made. /exit (Ctrl+C twice), then `zeechat -c` in the
#      same folder: the notice `Resumed "Mock Chat Title" (N messages).` and the earlier transcript.
#      `zeechat --session <first 6+ characters of a file name in <data>\cli\sessions\...>` does the same;
#      `--session nope00` ends with `zeechat: no session "nope00" in this folder` (exit 1).
#   4. Ctrl+R (or /sessions): the list shows the session; `/` then letters filters; `d` on the open one says
#      it can't be deleted; Esc closes.
#   5. Shift+Tab (or /plan): the header says plan and the input border changes colour. Type `plan-smoke`:
#      the edit and the Remove-Item are both refused (the reply quotes the errors) and hello.txt is unchanged;
#      the answer ends with "Switch to build (Shift+Tab) when you're happy". /build goes back.
#   6. /export: it asks like an edit (allow); `Exported to zeechat-<date>-mock-chat-title.md` and the file exists.
#   7. /compact: "Compacted N earlier messages into a summary." (or "Nothing to compact yet." in a short session).
#   8. /agent lists build, plan, reviewer; /agent reviewer switches (accent colour in the header).
# Skills and /mcp smoke (manual; uses the REAL MCP Registry and GitHub, so it needs a network and counts
# against GitHub's anonymous limit; run it with a scratch data dir, never the real one). After the steps above
# set up the scratch folders (so a provider exists), start the built terminal with the scratch ZEECHAT_DATA_DIR
# and the debug host. Node.js (npx) must be on the PATH for the MCP steps; winget is only used if it isn't.
#   1. /mcp: the list shows the desktop servers (none in a scratch dir) and settings servers; "No MCP servers are
#      set up." is right for a fresh dir. Esc closes.
#   2. /mcp, then b, type `time` and Enter (3+ characters needed): results appear. Find mcp-server-time (a PyPI
#      package: it needs uvx; if uv is missing, `w` offers `winget install astral-sh.uv ...` in an approval prompt;
#      decline it to check that nothing runs, or accept and watch it re-read the PATH). Enter opens the details, `i`
#      shows the warning (default Cancel: Enter backs out and installs nothing), then Install. The entry is added
#      under mcp.servers in <data>\cli\zeechat-terminal-settings.json (comments kept) with the version pinned
#      (`uvx ... ==<version>`); <data>\cli\mcp-registry.json records the registry name; the notice says
#      "MCP changes reach the agent from the next /new." The server shows running with its tools.
#   3. In /mcp: Enter on it shows state, tools and command; `s` stops it, `s` starts it, `r` restarts it. Try an
#      entry that needs a secret (search `github`, an npm server with a token variable): the form masks the typed
#      value, the settings file holds only {secret:VAR}, and the credential `zeechat-cli-mcp:<server>:<VAR>` exists
#      in Credential Manager (delete it by hand afterwards). `d` then `y` removes an entry.
#   4. Quit and start the terminal again (same scratch dir): the removed server is gone, the installed one starts
#      by itself and shows running in /mcp.
#   5. /skills: Installed is empty (or lists hand-made skills put in <data>\cli\skills\<name>\SKILL.md). Tab opens
#      Browse: "Reading skills from <source>... n/N" progress, then the list with official/community marks.
#      <data>\cli\skills-index.json is written. Reopen /skills: the list is instant (cached 24 h).
#   6. Type a word (e.g. `pdf`) to search; Down, Enter reads a skill: description, source, licence, SKILL.md text
#      and the file list scroll. Esc, then `i`: the exact warning text (official or community) shows, default Cancel.
#      Choose Install. Installed now lists it (on); <data>\cli\skills\<name>\ exists and <data>\cli\skills.json
#      records source, commit and file hashes. The notice says "Skill changes apply from the next /new."
#   7. Space turns it off (settings file gains skills.disabled) and on again. `u` says it is up to date; edit a file
#      in the skill's folder by hand, `u` again: the summary lists it as changed locally, `n` cancels. `d` then `y`
#      removes the folder and the record.
#   8. Browse, `l`, paste https://github.com/anthropics/skills/tree/main/skills/<a skill folder>: the official warning
#      shows, install works. A link with `..` or a non-GitHub host is refused with a reason.
#   9. Rate limit (optional): with `skills.github_token` unset, repeat Browse after deleting skills-index.json until
#      "GitHub's limit for anonymous use was reached; try again in N minutes, or set skills.github_token" shows;
#      already-indexed skills stay listed.
#  10. Put "skills": {"sources": ["owner/repo"]} in a PROJECT settings file: the start notice says
#      "skills.sources is ignored: it is read only from your own settings file." Put it in your own file and restart:
#      that repository is indexed too.
# -Check runs the parts that need no terminal (see the end of this file) and prints ok or FAIL per check.
param([string]$Root = (Join-Path $env:TEMP "zeechat-cli-smoke"), [switch]$Round2, [switch]$Phase2, [switch]$Check)
$ErrorActionPreference = "Stop"

$repo = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
$Root = [IO.Path]::GetFullPath($Root)
$real = [IO.Path]::GetFullPath((Join-Path $env:APPDATA "com.zeechat.app")).TrimEnd('\')
if ($Root.TrimEnd('\').StartsWith($real, [StringComparison]::OrdinalIgnoreCase) -or
    $real.StartsWith($Root.TrimEnd('\') + '\', [StringComparison]::OrdinalIgnoreCase)) {
  throw "Refusing to use $Root : it is (or contains) the real ZeeChat data folder."
}

$data = Join-Path $Root "data"
$project = Join-Path $Root "project"
New-Item -ItemType Directory -Force $data, $project | Out-Null
[IO.File]::WriteAllText((Join-Path $project "hello.txt"), "hello world`r`n")

$host_ = Join-Path $repo "src-tauri\target\debug\zeechat-host.exe"
if (-not (Test-Path $host_)) {
  Write-Host "Building the debug host..."
  cargo build --manifest-path (Join-Path $repo "src-tauri\Cargo.toml") --bin zeechat-host
  if ($LASTEXITCODE -ne 0) { throw "cargo build failed" }
}

$env:ZEECHAT_DATA_DIR = $data
cargo run --quiet --manifest-path (Join-Path $repo "src-tauri\Cargo.toml") --example seed_provider -- $data
if ($LASTEXITCODE -ne 0) { throw "seeding the provider failed" }

try {
  Invoke-WebRequest -UseBasicParsing -TimeoutSec 2 "http://127.0.0.1:8089/v1/models" | Out-Null
} catch {
  Write-Warning "The mock server is not answering on 127.0.0.1:8089; start it with: node scripts/dev/mock-openai.mjs"
}

Write-Host ""
Write-Host "Scratch data:    $data"
Write-Host "Scratch project: $project"
Write-Host ""
Write-Host "Run the terminal agent there with:"
Write-Host "  cd `"$project`"; `$env:ZEECHAT_DATA_DIR = `"$data`"; npm --prefix `"$repo`" run cli"
Write-Host ""
Write-Host "Then type: agent-smoke   (approve the edit and the command)"
Write-Host "Expected: hello.txt says 'hello ZeeChat'; a session file under $data\cli\sessions\"

$exe = Join-Path $repo "cli\dist\zeechat.exe"

if ($Phase2) {
  $projectP2 = Join-Path $Root "project-p2"
  New-Item -ItemType Directory -Force (Join-Path $projectP2 ".zeechat\agents") | Out-Null
  $utf8 = New-Object Text.UTF8Encoding $false
  [IO.File]::WriteAllText((Join-Path $projectP2 "hello.txt"), "hello world`r`n")
  [IO.File]::WriteAllText((Join-Path $projectP2 ".zeechat\agents\reviewer.md"), @'
---
description: Reviews changes without touching them (smoke)
mode: primary
temperature: 0.2
max_steps: 10
tools: {"edit": false, "write": false}
---
You are a careful reviewer. Point out bugs and risks; do not change files.
'@, $utf8)
  Remove-Item -Force -ErrorAction SilentlyContinue (Join-Path $data "cli\trust.json")
  Write-Host ""
  Write-Host "Phase 2 project: $projectP2"
  Write-Host "Run the built terminal there (npm run build:cli first) with:"
  Write-Host "  cd `"$projectP2`"; `$env:ZEECHAT_DATA_DIR = `"$data`"; `$env:ZEECHAT_HOST = `"$host_`"; & `"$exe`""
  Write-Host ""
  Write-Host "Then follow the numbered steps in the header of $PSCommandPath"
  Write-Host "(trust; undo-smoke; Ctrl+Z; quit and zeechat -c; Ctrl+R; Shift+Tab and plan-smoke; /export; /compact; /agent)."
}

if ($Check) {
  # Checks that need no terminal. The built terminal refuses to start without one (exit 2), so what
  # it does with -c needs a person; here: version, help, argument mistakes, and the mock's scripts.
  # Always the scratch data dir and the debug host.
  $env:ZEECHAT_HOST = $host_
  $fail = 0
  # stderr of a native program is read here (2>&1), which Windows PowerShell 5.1 reports as an error record.
  $ErrorActionPreference = "Continue"
  function Check($name, $ok, $detail) {
    if ($ok) { Write-Host "ok    $name" } else { Write-Host "FAIL  $name  ($detail)"; $script:fail++ }
  }
  if (-not (Test-Path $exe)) { throw "Build the terminal first: npm run build:cli" }
  $cwd = (Get-Location).Path
  Set-Location $project
  try {
    $out = (& $exe --version) -join "`n"
    Check "--version" (($LASTEXITCODE -eq 0) -and ($out -match '^zeechat \d+\.\d+')) "exit $LASTEXITCODE, $out"
    $out = (& $exe --help) -join "`n"
    Check "--help lists -c and --session" (($LASTEXITCODE -eq 0) -and ($out -match '-c, --continue') -and ($out -match '--session <id>')) "exit $LASTEXITCODE"
    $out = (& $exe -c --session abc123 2>&1) -join "`n"
    Check "-c with --session is refused" (($LASTEXITCODE -eq 2) -and ($out -match 'either --continue or --session')) "exit $LASTEXITCODE, $out"
    $out = (& $exe --session 2>&1) -join "`n"
    Check "--session without a value" (($LASTEXITCODE -eq 2) -and ($out -match 'needs a session id')) "exit $LASTEXITCODE, $out"
    $out = (& $exe -c 2>&1) -join "`n"
    Check "-c without a terminal says so" (($LASTEXITCODE -eq 2) -and ($out -match 'interactive terminal')) "exit $LASTEXITCODE, $out"
  } finally { Set-Location $cwd }

  function Ask($tools, $text) {
    $defs = @($tools | ForEach-Object { @{ type = "function"; function = @{ name = $_; description = "x"; parameters = @{ type = "object"; properties = @{} } } } })
    $body = @{ model = "mock-gpt-vision"; stream = $true; tools = $defs; messages = @(@{ role = "user"; content = $text }) } | ConvertTo-Json -Depth 8
    try {
      $raw = (Invoke-WebRequest -UseBasicParsing -TimeoutSec 5 -Method Post -ContentType "application/json" -Body $body "http://127.0.0.1:8089/v1/chat/completions").Content
      # The mock streams text in small pieces: the reply text is also appended whole.
      $said = ([regex]::Matches($raw, '"content":"((?:[^"\\]|\\.)*)"') | ForEach-Object { $_.Groups[1].Value }) -join ""
      "$raw`nTEXT: $said"
    } catch { "mock not answering: $_" }
  }
  $r = Ask @("read", "edit", "shell") "undo-smoke"
  Check "mock: undo-smoke starts with read" ($r -match '"name":"read"') $r
  $r = Ask @("read", "list", "glob", "grep", "shell") "plan-smoke"
  Check "mock: plan-smoke tries edit when none is offered" ($r -match '"name":"edit"') $r
  $r = Ask @("read", "edit", "shell") "plan-smoke"
  Check "mock: plan-smoke does nothing outside plan" ($r -match 'not in plan mode') $r
  if ($fail -gt 0) { throw "$fail check(s) failed" }
  Write-Host "All checks ok. The steps in the header still need a person at a terminal."
}

if (-not $Round2) { return }

$project2 =Join-Path $Root "project-r2"
New-Item -ItemType Directory -Force $project2, (Join-Path $data "cli") | Out-Null
$utf8 = New-Object Text.UTF8Encoding $false
[IO.File]::WriteAllText((Join-Path $project2 "hello.txt"), "hello world`r`n")
[IO.File]::WriteAllText((Join-Path $project2 "AGENTS.md"),
  "# Smoke instructions`r`n`r`nround2-agents-marker: keep answers short.`r`n", $utf8)
[IO.File]::WriteAllText((Join-Path $project2 "zeechat-terminal-settings.json"), @'
// Round 2 smoke: project settings (needs folder trust for the allow rule).
{
  "theme": "ocean",
  "permissions": {
    "shell": { "Get-Content*": "allow" }
  },
  "commands": {
    "hello": { "description": "Say hello (smoke)", "template": "Say hello to $ARGUMENTS from the hello command." }
  }
}
'@, $utf8)
[IO.File]::WriteAllText((Join-Path $data "cli\zeechat-terminal-settings.json"), @'
// Round 2 smoke: global settings. The key comes from the environment, so /config masks it.
{
  "providers": {
    "Smoke settings": {
      "kind": "openai-compatible",
      "base_url": "http://127.0.0.1:8089/v1",
      "api_key": "{env:ZEECHAT_SMOKE_KEY}",
      "models": ["mock-gpt-vision"]
    }
  }
}
'@, $utf8)
# Forget every folder's trust (scratch data only) so the trust screen comes up again.
Remove-Item -Force -ErrorAction SilentlyContinue (Join-Path $data "cli\trust.json")

$exe = Join-Path $repo "cli\dist\zeechat.exe"
Write-Host ""
Write-Host "Round 2 project: $project2"
Write-Host "Run the built terminal there (npm run build:cli first) with:"
Write-Host "  cd `"$project2`"; `$env:ZEECHAT_DATA_DIR = `"$data`"; `$env:ZEECHAT_HOST = `"$host_`"; `$env:ZEECHAT_SMOKE_KEY = `"smoke-key-not-real`"; & `"$exe`""
Write-Host ""
Write-Host "Then: Trust; /hello world; @hello.txt what is in this file?; round2-smoke (Get-Content runs without a"
# The mask is four U+2022 bullets; built here so this file stays ASCII (PowerShell 5.1 reads it as ANSI).
$mask = ([string][char]0x2022) * 4
Write-Host "prompt; the reply says 'AGENTS.md in the system prompt: yes'); /theme; /config (the key shows as $mask);"
Write-Host "restart (no trust screen). Add an MCP server to the project file: the trust screen lists only that."
Write-Host "Choose 'Use safe settings only': round2-smoke now asks before Get-Content."
