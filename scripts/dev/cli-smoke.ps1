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
param([string]$Root = (Join-Path $env:TEMP "zeechat-cli-smoke"), [switch]$Round2)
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

if (-not $Round2) { return }

$project2 = Join-Path $Root "project-r2"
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
