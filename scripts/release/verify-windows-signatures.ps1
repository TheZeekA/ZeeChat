<#
.SYNOPSIS
  Verifies the Authenticode signatures of the current version's release
  artifacts (loose zeechat.exe, the terminal program cli\dist\zeechat.exe and
  target\release\zeechat-host.exe, installers, and zeechat.exe,
  cli\zeechat.exe, cli\zeechat-host.exe and the install-root copy of
  zeechat-host.exe inside each installer) against the
  thumbprint in src-tauri\tauri.signed-release.conf.json.

.DESCRIPTION
  build-signed-windows.ps1 runs the same checks automatically, restricted to
  files written by that build. Run this on its own to re-check artifacts
  later. Without -Since, the newest installer of each type for the current
  version is checked. Exits nonzero on any failure.
#>
[CmdletBinding()]
param(
    [string]$SignToolPath = 'C:\Program Files (x86)\Windows Kits\10\bin\10.0.26100.0\x64\signtool.exe',
    # Only accept artifacts written at or after this time (round-trip format, e.g. 2026-10-11T02:00:00Z).
    [string]$Since
)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'signing-common.ps1')

try {
    Assert-ZeeWindows
    $config = Get-ZeeSigningConfig
    $signtool = Resolve-ZeeSignTool $SignToolPath
    $sinceUtc = $null
    if ($Since) {
        $sinceUtc = [DateTime]::Parse($Since, [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::RoundtripKind).ToUniversalTime()
    }
    $ok = Invoke-ZeeReleaseVerification -Config $config -SignTool $signtool -Since $sinceUtc
    Write-Host ''
    if ($ok) { Write-Host 'All signatures verified.' -ForegroundColor Green; exit 0 }
    Write-Host 'Signature verification FAILED.' -ForegroundColor Red
    exit 1
} catch {
    Write-Host ''
    Write-Host "ERROR: $($_.Exception.Message)" -ForegroundColor Red
    exit 1
}
