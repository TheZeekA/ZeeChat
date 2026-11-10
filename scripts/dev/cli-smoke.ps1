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
param([string]$Root = (Join-Path $env:TEMP "zeechat-cli-smoke"))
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
