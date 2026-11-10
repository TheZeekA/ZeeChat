<#
.SYNOPSIS
  Signs the terminal program's two executables before Tauri bundles them.

.DESCRIPTION
  Run by the signed release build as build.beforeBundleCommand
  (src-tauri\tauri.signed-release.conf.json). The Tauri bundler signs only
  zeechat.exe and its own files; cli\dist\zeechat.exe and
  src-tauri\target\release\zeechat-host.exe ship as bundle resources, so they
  are signed here, in place, with the same SignTool arguments the bundler uses
  (thumbprint, SHA-256, description, timestamp settings from the release
  config). Uses $env:TAURI_WINDOWS_SIGNTOOL_PATH (set by
  build-signed-windows.ps1) when present. Exits nonzero on any failure, which
  fails the tauri build.
#>
[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'signing-common.ps1')

try {
    Assert-ZeeWindows
    $config = Get-ZeeSigningConfig
    $signtool = Resolve-ZeeSignTool $env:TAURI_WINDOWS_SIGNTOOL_PATH
    Write-ZeeStep 'Signing the terminal executables (beforeBundleCommand)'
    foreach ($file in Get-ZeeCliExecutables) {
        if (-not (Test-Path -LiteralPath $file -PathType Leaf)) { throw "Missing $file (built by beforeBuildCommand)." }
        # Already signed by this certificate and intact: leave it, so every
        # installer of this build ships byte-identical copies.
        if ((Get-ZeeSignatureInfo -Path $file -SignTool $signtool -Config $config).Pass) {
            Write-ZeeOk "Already signed: $file"
            continue
        }
        Invoke-ZeeSignFile -Config $config -SignTool $signtool -Path $file
        $info = Get-ZeeSignatureInfo -Path $file -SignTool $signtool -Config $config
        if (-not $info.Pass) { throw "Signature on $file did not verify: $($info.Problems -join '; ')" }
        Write-ZeeOk "Signed $file"
    }
    exit 0
} catch {
    Write-Host ''
    Write-Host "ERROR: $($_.Exception.Message)" -ForegroundColor Red
    exit 1
}
