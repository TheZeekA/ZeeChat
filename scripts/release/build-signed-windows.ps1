<#
.SYNOPSIS
  Builds the Authenticode-signed Windows release of ZeeChat (NSIS + MSI) and
  verifies the signatures of everything this build produced.

.DESCRIPTION
  1. Preflight: SignTool, the certificate in CurrentUser\My (present, private
     key usable, Code Signing EKU, not expired) and a throwaway test signature.
  2. tauri build with src-tauri\tauri.signed-release.conf.json merged in.
     beforeBuildCommand builds the terminal program (cli\dist\zeechat.exe) and
     the release zeechat-host.exe; the release config's beforeBundleCommand
     (sign-cli-executables.ps1) signs both in place, so the installers ship
     them signed as cli\zeechat.exe and cli\zeechat-host.exe. The Tauri bundler
     signs zeechat.exe before packaging it, then signs each installer. A
     signing failure fails the build. The bundler then restores the unsigned
     target\release\zeechat.exe, which this script signs as well.
  3. Verifies the loose executables (zeechat.exe and both terminal
     executables), each installer and the executables embedded in each
     installer (extracted with 7-Zip, never installed). Tauri patches the
     bundle type into zeechat.exe and re-signs it before each bundle, so its
     embedded copies are checked individually, not by hash equality; the
     embedded terminal executables must equal their loose files.

  Exits nonzero on any failure. See docs/windows-code-signing.md.

.EXAMPLE
  npm run release:windows
#>
[CmdletBinding()]
param(
    # Used when present; otherwise the newest installed Windows SDK x64 SignTool.
    [string]$SignToolPath = 'C:\Program Files (x86)\Windows Kits\10\bin\10.0.26100.0\x64\signtool.exe',
    # Run the preflight checks only.
    [switch]$PreflightOnly
)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'signing-common.ps1')

try {
    Assert-ZeeWindows
    $config = Get-ZeeSigningConfig
    Write-ZeeStep "Preflight for signed $($config.ProductName) $($config.Version) ($($config.Targets -join ', '))"
    $signtool = Invoke-ZeeSigningPreflight -Config $config -SignToolPath $SignToolPath
    if ($PreflightOnly) {
        Write-Host ''
        Write-Host 'Preflight passed.' -ForegroundColor Green
        exit 0
    }

    $node = Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $node) { throw 'node.exe not found on PATH.' }
    $tauriCli = Join-Path $script:RepoRoot 'node_modules\@tauri-apps\cli\tauri.js'
    if (-not (Test-Path -LiteralPath $tauriCli -PathType Leaf)) { throw "Tauri CLI not found at $tauriCli. Run npm install." }

    # Pin what the bundler uses so nothing leaks in from the calling session.
    $env:TAURI_WINDOWS_SIGNTOOL_PATH = $signtool
    $env:CARGO_TARGET_DIR = $script:TargetDir

    Write-ZeeStep 'Building and signing (tauri build)'
    $buildStart = [DateTime]::UtcNow
    Push-Location -LiteralPath $script:RepoRoot
    try {
        & $node.Source $tauriCli build --config $script:ReleaseConfigPath
        $buildExit = $LASTEXITCODE
    } finally {
        Pop-Location
    }
    if ($buildExit -ne 0) { throw "tauri build failed with exit code $buildExit; no signed release was produced." }

    # The bundler signs a bundle-type-patched copy of zeechat.exe for each
    # installer, then restores the unsigned original. Sign that loose copy
    # too, so nothing in target\release is left unsigned.
    $mainExe = Join-Path $script:TargetDir "release\$($config.MainBinary)"
    Write-ZeeStep "Signing loose $mainExe"
    Invoke-ZeeSignFile -Config $config -SignTool $signtool -Path $mainExe
    Write-ZeeOk 'Signed'

    $ok = Invoke-ZeeReleaseVerification -Config $config -SignTool $signtool -Since $buildStart
    Write-Host ''
    if (-not $ok) {
        Write-Host 'Signed release verification FAILED. Do not distribute these artifacts.' -ForegroundColor Red
        exit 1
    }
    Write-Host 'Signed release built and verified.' -ForegroundColor Green
    if (-not $config.TimestampUrl) {
        Write-Host 'Note: signatures are not timestamped and stop validating after the certificate expires.' -ForegroundColor Yellow
    }
    exit 0
} catch {
    Write-Host ''
    Write-Host "ERROR: $($_.Exception.Message)" -ForegroundColor Red
    exit 1
}
