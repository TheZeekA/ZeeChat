# Shared helpers for the signed Windows release build (build-signed-windows.ps1)
# and the standalone verifier (verify-windows-signatures.ps1).
#
# Windows PowerShell 5.1 compatible. Dot-source it; everything it needs is
# derived from the repository and the machine, never from variables of the
# calling interactive session.

Set-StrictMode -Version 2

$script:RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$script:TauriDir = Join-Path $script:RepoRoot 'src-tauri'
$script:BaseConfigPath = Join-Path $script:TauriDir 'tauri.conf.json'
$script:ReleaseConfigPath = Join-Path $script:TauriDir 'tauri.signed-release.conf.json'
$script:TargetDir = Join-Path $script:TauriDir 'target'
$script:CodeSigningEku = '1.3.6.1.5.5.7.3.3'

# HRESULTs returned by WinVerifyTrust that matter here.
$script:HrTrusted = '0x00000000'
$script:HrUntrustedRoot = '0x800B0109'   # CERT_E_UNTRUSTEDROOT: signature intact, root not trusted
$script:HrNoSignature = '0x800B0100'     # TRUST_E_NOSIGNATURE
$script:HrBadDigest = '0x80096010'       # TRUST_E_BAD_DIGEST: file modified after signing
$script:HrExpired = '0x800B0101'         # CERT_E_EXPIRED
$script:HrDistrust = '0x800B0111'        # TRUST_E_EXPLICIT_DISTRUST
$script:HrSubjectForm = '0x800B0003'     # TRUST_E_SUBJECT_FORM_UNKNOWN: file type cannot carry a signature

if (-not ('ZeeChatSigning.WinTrust' -as [type])) {
    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

namespace ZeeChatSigning {
    public static class WinTrust {
        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        struct WINTRUST_FILE_INFO {
            public uint cbStruct;
            public string pcwszFilePath;
            public IntPtr hFile;
            public IntPtr pgKnownSubject;
        }

        [StructLayout(LayoutKind.Sequential)]
        struct WINTRUST_DATA {
            public uint cbStruct;
            public IntPtr pPolicyCallbackData;
            public IntPtr pSIPClientData;
            public uint dwUIChoice;
            public uint fdwRevocationChecks;
            public uint dwUnionChoice;
            public IntPtr pFile;
            public uint dwStateAction;
            public IntPtr hWVTStateData;
            public IntPtr pwszURLReference;
            public uint dwProvFlags;
            public uint dwUIContext;
            public IntPtr pSignatureSettings;
        }

        [DllImport("wintrust.dll", CharSet = CharSet.Unicode)]
        static extern int WinVerifyTrust(IntPtr hwnd, ref Guid action, ref WINTRUST_DATA data);

        // Returns the raw HRESULT of an offline Authenticode check (no UI,
        // no revocation lookups). The digest is checked before the chain, so
        // CERT_E_UNTRUSTEDROOT means the file is intact but the root is untrusted.
        public static uint Verify(string path) {
            Guid action = new Guid("00AAC56B-CD44-11d0-8CC2-00C04FC295EE"); // WINTRUST_ACTION_GENERIC_VERIFY_V2
            WINTRUST_FILE_INFO fi = new WINTRUST_FILE_INFO();
            fi.cbStruct = (uint)Marshal.SizeOf(typeof(WINTRUST_FILE_INFO));
            fi.pcwszFilePath = path;
            IntPtr pFile = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(WINTRUST_FILE_INFO)));
            try {
                Marshal.StructureToPtr(fi, pFile, false);
                WINTRUST_DATA wd = new WINTRUST_DATA();
                wd.cbStruct = (uint)Marshal.SizeOf(typeof(WINTRUST_DATA));
                wd.dwUIChoice = 2;            // WTD_UI_NONE
                wd.fdwRevocationChecks = 0;   // WTD_REVOKE_NONE
                wd.dwUnionChoice = 1;         // WTD_CHOICE_FILE
                wd.pFile = pFile;
                wd.dwStateAction = 1;         // WTD_STATEACTION_VERIFY
                wd.dwProvFlags = 0x10 | 0x1000; // WTD_REVOCATION_CHECK_NONE | WTD_CACHE_ONLY_URL_RETRIEVAL
                int hr = WinVerifyTrust(IntPtr.Zero, ref action, ref wd);
                wd.dwStateAction = 2;         // WTD_STATEACTION_CLOSE
                WinVerifyTrust(IntPtr.Zero, ref action, ref wd);
                return unchecked((uint)hr);
            } finally {
                Marshal.DestroyStructure(pFile, typeof(WINTRUST_FILE_INFO));
                Marshal.FreeHGlobal(pFile);
            }
        }
    }
}
'@
}

function Write-ZeeStep([string]$Message) {
    Write-Host ''
    Write-Host "==> $Message" -ForegroundColor Cyan
}

function Write-ZeeOk([string]$Message) { Write-Host "  [ok]   $Message" -ForegroundColor Green }
function Write-ZeeWarn([string]$Message) { Write-Host "  [warn] $Message" -ForegroundColor Yellow }

function Assert-ZeeWindows {
    if ([Environment]::OSVersion.Platform -ne [PlatformID]::Win32NT) {
        throw 'Signed Windows releases can only be built on Windows.'
    }
}

# Runs a native executable and captures its exit code and combined output
# without letting stderr turn into PowerShell errors.
function Invoke-ZeeNative {
    param(
        [Parameter(Mandatory)] [string]$FilePath,
        [Parameter(Mandatory)] [string[]]$Arguments
    )
    $quoted = foreach ($a in $Arguments) {
        if ($a -match '[\s"]' -or $a -eq '') { '"' + ($a -replace '"', '\"') + '"' } else { $a }
    }
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $FilePath
    $psi.Arguments = ($quoted -join ' ')
    $psi.UseShellExecute = $false
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.CreateNoWindow = $true
    $p = [System.Diagnostics.Process]::Start($psi)
    $stdout = $p.StandardOutput.ReadToEndAsync()
    $stderr = $p.StandardError.ReadToEndAsync()
    $p.WaitForExit()
    [pscustomobject]@{
        ExitCode = $p.ExitCode
        Output   = ($stdout.Result + $stderr.Result)
    }
}

function Read-ZeeJson([string]$Path) {
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { throw "Missing config file: $Path" }
    [System.IO.File]::ReadAllText($Path) | ConvertFrom-Json
}

function Get-ZeeProp($Object, [string]$Name) {
    if ($null -eq $Object) { return $null }
    $p = $Object.PSObject.Properties[$Name]
    if ($p) { return $p.Value }
    return $null
}

# Signing settings from the release overlay plus facts from the base config.
function Get-ZeeSigningConfig {
    $base = Read-ZeeJson $script:BaseConfigPath
    $release = Read-ZeeJson $script:ReleaseConfigPath
    $win = Get-ZeeProp (Get-ZeeProp $release 'bundle') 'windows'
    $thumb = [string](Get-ZeeProp $win 'certificateThumbprint')
    $thumb = ($thumb -replace '\s', '').ToUpperInvariant()
    if ($thumb -notmatch '^[0-9A-F]{40}$') {
        throw "bundle.windows.certificateThumbprint in $($script:ReleaseConfigPath) is not a 40-character SHA-1 thumbprint."
    }
    $digest = [string](Get-ZeeProp $win 'digestAlgorithm')
    if ($digest -ne 'sha256') {
        throw "bundle.windows.digestAlgorithm in $($script:ReleaseConfigPath) must be 'sha256' (found '$digest')."
    }
    $targets = @(Get-ZeeProp (Get-ZeeProp $release 'bundle') 'targets')
    if ($targets.Count -eq 0) { $targets = @(Get-ZeeProp (Get-ZeeProp $base 'bundle') 'targets') }
    $tsUrl = [string](Get-ZeeProp $win 'timestampUrl')

    $updaterPlugin = Get-ZeeProp (Get-ZeeProp $base 'plugins') 'updater'
    $updaterArtifacts = Get-ZeeProp (Get-ZeeProp $base 'bundle') 'createUpdaterArtifacts'
    $usesUpdater = ($null -ne $updaterPlugin) -or ($updaterArtifacts -and $updaterArtifacts -ne $false)

    [pscustomobject]@{
        Thumbprint   = $thumb
        Digest       = $digest
        Targets      = $targets
        TimestampUrl = $tsUrl
        Version      = [string](Get-ZeeProp $base 'version')
        ProductName  = [string](Get-ZeeProp $base 'productName')
        MainBinary   = 'zeechat.exe'
        UsesUpdater  = [bool]$usesUpdater
    }
}

function Test-ZeeSignTool([string]$Path) {
    if ([string]::IsNullOrWhiteSpace($Path)) { return $false }
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { return $false }
    return ((Split-Path -Leaf (Split-Path -Parent $Path)) -eq 'x64')
}

# Uses the supplied SignTool if it exists, otherwise the newest installed
# Windows SDK x64 SignTool.
function Resolve-ZeeSignTool([string]$Preferred) {
    if (Test-ZeeSignTool $Preferred) { return (Resolve-Path -LiteralPath $Preferred).Path }
    if ($Preferred) { Write-ZeeWarn "SignTool not found at '$Preferred'; searching installed Windows SDKs." }

    $roots = New-Object System.Collections.Generic.List[string]
    foreach ($key in 'HKLM:\SOFTWARE\Microsoft\Windows Kits\Installed Roots',
                     'HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows Kits\Installed Roots') {
        $kits = Get-ItemProperty -LiteralPath $key -Name KitsRoot10 -ErrorAction SilentlyContinue
        if ($kits -and $kits.KitsRoot10) { $roots.Add($kits.KitsRoot10) }
    }
    $pf86 = [Environment]::GetFolderPath('ProgramFilesX86')
    if ($pf86) { $roots.Add((Join-Path $pf86 'Windows Kits\10\')) }

    $candidates = New-Object System.Collections.Generic.List[object]
    foreach ($root in ($roots | Select-Object -Unique)) {
        $bin = Join-Path $root 'bin'
        if (-not (Test-Path -LiteralPath $bin)) { continue }
        foreach ($dir in Get-ChildItem -LiteralPath $bin -Directory -ErrorAction SilentlyContinue) {
            $ver = $null
            if (-not [version]::TryParse($dir.Name, [ref]$ver)) { continue }
            $exe = Join-Path $dir.FullName 'x64\signtool.exe'
            if (Test-Path -LiteralPath $exe -PathType Leaf) {
                $candidates.Add([pscustomobject]@{ Version = $ver; Path = $exe })
            }
        }
        $legacy = Join-Path $bin 'x64\signtool.exe'
        if (Test-Path -LiteralPath $legacy -PathType Leaf) {
            $candidates.Add([pscustomobject]@{ Version = [version]'0.0'; Path = $legacy })
        }
    }
    $best = $candidates | Sort-Object Version -Descending | Select-Object -First 1
    if (-not $best) {
        throw 'No x64 signtool.exe found. Install the Windows SDK "Signing Tools for Desktop Apps" component, or pass -SignToolPath.'
    }
    return $best.Path
}

# Checks the certificate in CurrentUser\My is present, usable for code
# signing and has an accessible private key. Returns the certificate.
function Test-ZeeSigningCertificate([string]$Thumbprint) {
    $identity = [System.Security.Principal.WindowsIdentity]::GetCurrent()
    if ($identity.IsSystem) {
        throw "Running as $($identity.Name). Run the release build as the Windows user whose CurrentUser\My store holds the signing certificate."
    }
    $storePath = "Cert:\CurrentUser\My\$Thumbprint"
    if (-not (Test-Path -LiteralPath $storePath)) {
        throw ("Certificate $Thumbprint not found in Cert:\CurrentUser\My for $($identity.Name). " +
               'Run the build as the Windows account that owns the certificate (not an elevated session under another account), ' +
               'or update certificateThumbprint in src-tauri\tauri.signed-release.conf.json.')
    }
    $cert = Get-Item -LiteralPath $storePath
    $now = Get-Date
    if ($cert.NotBefore -gt $now) { throw "Certificate $Thumbprint is not valid until $($cert.NotBefore)." }
    if ($cert.NotAfter -le $now) { throw "Certificate $Thumbprint expired on $($cert.NotAfter). See docs/windows-code-signing.md to replace it." }
    if (-not $cert.HasPrivateKey) { throw "Certificate $Thumbprint has no associated private key for $($identity.Name)." }

    $ekuExt = $cert.Extensions | Where-Object { $_ -is [System.Security.Cryptography.X509Certificates.X509EnhancedKeyUsageExtension] }
    if ($ekuExt) {
        $oids = @($ekuExt.EnhancedKeyUsages | ForEach-Object { $_.Value })
        if ($oids -notcontains $script:CodeSigningEku) {
            throw "Certificate $Thumbprint does not permit code signing (no Code Signing EKU $($script:CodeSigningEku))."
        }
    }
    $kuExt = $cert.Extensions | Where-Object { $_ -is [System.Security.Cryptography.X509Certificates.X509KeyUsageExtension] }
    if ($kuExt -and -not ($kuExt.KeyUsages -band [System.Security.Cryptography.X509Certificates.X509KeyUsageFlags]::DigitalSignature)) {
        throw "Certificate $Thumbprint key usage does not include DigitalSignature."
    }

    # Opening the key proves this account can use it (not just that one exists).
    $key = $null
    try {
        $key = [System.Security.Cryptography.X509Certificates.RSACertificateExtensions]::GetRSAPrivateKey($cert)
        if (-not $key) { $key = [System.Security.Cryptography.X509Certificates.ECDsaCertificateExtensions]::GetECDsaPrivateKey($cert) }
    } catch {
        throw "The private key of certificate $Thumbprint cannot be opened by $($identity.Name): $($_.Exception.Message)"
    }
    if (-not $key) { throw "The private key of certificate $Thumbprint cannot be opened by $($identity.Name)." }
    $key.Dispose()

    if ($cert.NotAfter -lt $now.AddDays(30)) { Write-ZeeWarn "Certificate expires soon: $($cert.NotAfter)." }
    return $cert
}

# Signs one file with the same arguments the Tauri bundler uses.
function Invoke-ZeeSignFile {
    param([Parameter(Mandatory)] $Config, [Parameter(Mandatory)] [string]$SignTool, [Parameter(Mandatory)] [string]$Path)
    $signArgs = @('sign', '/fd', $Config.Digest, '/sha1', $Config.Thumbprint, '/d', $Config.ProductName)
    if ($Config.TimestampUrl) { $signArgs += @('/tr', $Config.TimestampUrl, '/td', $Config.Digest) }
    $signArgs += $Path
    $r = Invoke-ZeeNative -FilePath $SignTool -Arguments $signArgs
    if ($r.ExitCode -ne 0) { throw "Signing $Path failed (signtool exit $($r.ExitCode)):`n$($r.Output.Trim())" }
}

# Full preflight: SignTool, certificate, and a real throwaway signature
# with the same arguments Tauri uses, so problems surface before a long build.
function Invoke-ZeeSigningPreflight {
    param([Parameter(Mandatory)] $Config, [string]$SignToolPath)

    Assert-ZeeWindows
    $identity = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name

    $signtool = Resolve-ZeeSignTool $SignToolPath
    Write-ZeeOk "SignTool: $signtool"

    $cert = Test-ZeeSigningCertificate $Config.Thumbprint
    Write-ZeeOk "Certificate: $($cert.Subject) [$($cert.Thumbprint)] in CurrentUser\My of $identity"
    Write-ZeeOk "Private key accessible, Code Signing EKU present, valid until $($cert.NotAfter.ToString('yyyy-MM-dd'))"

    $tmp = Join-Path ([System.IO.Path]::GetTempPath()) ("zeechat-signcheck-" + [guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Path $tmp | Out-Null
    try {
        $probe = Join-Path $tmp 'probe.exe'
        Copy-Item -LiteralPath $signtool -Destination $probe
        Invoke-ZeeSignFile -Config $Config -SignTool $signtool -Path $probe
        $info = Get-ZeeSignatureInfo -Path $probe -SignTool $signtool -Config $Config
        if (-not $info.Pass) { throw "Test signature did not verify: $($info.Problems -join '; ')" }
        Write-ZeeOk "Test signature succeeded ($($Config.Digest), $($info.Integrity))"
    } finally {
        Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
    }

    if ($Config.TimestampUrl) {
        Write-ZeeOk "Timestamping enabled: $($Config.TimestampUrl)"
    } else {
        Write-ZeeWarn 'Timestamping is disabled: signatures stop validating when the certificate expires.'
    }
    return $signtool
}

function Format-ZeeHResult([uint32]$Hr) { '0x{0:X8}' -f $Hr }

# Authenticode facts about one file, and whether it meets the release bar:
# intact signature, expected signer, SHA-256 file digest (and a timestamp
# when timestamping is configured). Trust is reported separately: an
# untrusted root is accepted because the certificate is self-signed.
function Get-ZeeSignatureInfo {
    param(
        [Parameter(Mandatory)] [string]$Path,
        [Parameter(Mandatory)] [string]$SignTool,
        [Parameter(Mandatory)] $Config
    )
    $problems = New-Object System.Collections.Generic.List[string]
    $hr = Format-ZeeHResult ([ZeeChatSigning.WinTrust]::Verify($Path))
    switch ($hr) {
        $script:HrTrusted       { $integrity = 'intact'; $trust = 'trusted' }
        $script:HrUntrustedRoot { $integrity = 'intact'; $trust = 'untrusted root (expected, self-signed)' }
        $script:HrExpired       { $integrity = 'intact'; $trust = 'certificate expired'; $problems.Add('signing certificate expired and no valid timestamp') }
        $script:HrNoSignature   { $integrity = 'NOT SIGNED'; $trust = '-'; $problems.Add('file is not signed') }
        $script:HrBadDigest     { $integrity = 'MODIFIED after signing'; $trust = '-'; $problems.Add('signature digest does not match file contents') }
        $script:HrDistrust      { $integrity = 'intact'; $trust = 'explicitly distrusted'; $problems.Add('signer certificate is explicitly distrusted') }
        $script:HrSubjectForm   { $integrity = 'NOT SIGNABLE'; $trust = '-'; $problems.Add('file format cannot carry an Authenticode signature') }
        default                 { $integrity = "unknown ($hr)"; $trust = '-'; $problems.Add("WinVerifyTrust returned $hr") }
    }

    $sig = Get-AuthenticodeSignature -LiteralPath $Path
    $thumb = $null
    if ($sig.SignerCertificate) { $thumb = $sig.SignerCertificate.Thumbprint.ToUpperInvariant() }
    if ($thumb -and $thumb -ne $Config.Thumbprint) { $problems.Add("signed by $thumb, expected $($Config.Thumbprint)") }
    elseif (-not $thumb -and $problems.Count -eq 0) { $problems.Add('no signer certificate') }

    $v = Invoke-ZeeNative -FilePath $SignTool -Arguments @('verify', '/pa', '/v', $Path)
    $digest = $null
    $m = [regex]::Match($v.Output, 'Hash of file \(([^)]+)\)')
    if ($m.Success) { $digest = $m.Groups[1].Value.ToLowerInvariant() }
    if ($thumb -and $digest -ne $Config.Digest) { $problems.Add("file digest is '$digest', expected '$($Config.Digest)'") }

    $timestamp = 'none'
    if ($sig.TimeStamperCertificate) {
        $tm = [regex]::Match($v.Output, 'The signature is timestamped:\s*(.+)')
        if ($tm.Success) { $timestamp = $tm.Groups[1].Value.Trim() } else { $timestamp = 'present' }
    } elseif ($Config.TimestampUrl) {
        $problems.Add('timestamping is configured but the signature has no timestamp')
    }

    [pscustomobject]@{
        Path       = $Path
        HResult    = $hr
        Integrity  = $integrity
        Trust      = $trust
        Thumbprint = $thumb
        Digest     = $digest
        Timestamp  = $timestamp
        Problems   = $problems.ToArray()
        Pass       = ($problems.Count -eq 0)
    }
}

function Find-Zee7Zip {
    $candidates = New-Object System.Collections.Generic.List[string]
    foreach ($key in 'HKLM:\SOFTWARE\7-Zip', 'HKLM:\SOFTWARE\WOW6432Node\7-Zip', 'HKCU:\SOFTWARE\7-Zip') {
        $p = Get-ItemProperty -LiteralPath $key -Name Path -ErrorAction SilentlyContinue
        if ($p -and $p.Path) { $candidates.Add((Join-Path $p.Path '7z.exe')) }
    }
    foreach ($pf in [Environment]::GetFolderPath('ProgramFiles'), [Environment]::GetFolderPath('ProgramFilesX86')) {
        if ($pf) { $candidates.Add((Join-Path $pf '7-Zip\7z.exe')) }
    }
    foreach ($c in $candidates) { if (Test-Path -LiteralPath $c -PathType Leaf) { return $c } }
    return $null
}

function Expand-ZeeArchive([string]$SevenZip, [string]$Archive, [string]$Destination) {
    $r = Invoke-ZeeNative -FilePath $SevenZip -Arguments @('x', '-y', '-bd', "-o$Destination", $Archive)
    if ($r.ExitCode -ne 0) { throw "7-Zip could not extract $Archive (exit $($r.ExitCode)):`n$($r.Output.Trim())" }
}

# The terminal program's executables: where the build leaves them (signed in
# place by sign-cli-executables.ps1 before bundling) and the folder, relative
# to the install directory, they are installed to.
function Get-ZeeCliExecutables {
    @(
        (Join-Path $script:RepoRoot 'cli\dist\zeechat.exe'),
        (Join-Path $script:TargetDir 'release\zeechat-host.exe')
    )
}
$script:CliInstallSubDir = 'cli'

# Rows of an MSI table, read-only via the Windows Installer COM API.
function Get-ZeeMsiRows([string]$Msi, [string]$Query, [int]$Columns) {
    $installer = New-Object -ComObject WindowsInstaller.Installer
    $db = $null; $view = $null
    try {
        $db = $installer.GetType().InvokeMember('OpenDatabase', 'InvokeMethod', $null, $installer, @($Msi, 0))
        $view = $db.GetType().InvokeMember('OpenView', 'InvokeMethod', $null, $db, @($Query))
        [void]$view.GetType().InvokeMember('Execute', 'InvokeMethod', $null, $view, $null)
        $rows = New-Object System.Collections.Generic.List[object]
        while ($true) {
            $rec = $view.GetType().InvokeMember('Fetch', 'InvokeMethod', $null, $view, $null)
            if ($null -eq $rec) { break }
            $row = New-Object string[] $Columns
            for ($c = 1; $c -le $Columns; $c++) {
                $row[$c - 1] = $rec.GetType().InvokeMember('StringData', 'GetProperty', $null, $rec, @($c))
            }
            $rows.Add($row)
            [void][System.Runtime.InteropServices.Marshal]::ReleaseComObject($rec)
        }
        return , $rows.ToArray()
    } finally {
        if ($view) {
            [void]$view.GetType().InvokeMember('Close', 'InvokeMethod', $null, $view, $null)
            [void][System.Runtime.InteropServices.Marshal]::ReleaseComObject($view)
        }
        if ($db) { [void][System.Runtime.InteropServices.Marshal]::ReleaseComObject($db) }
        [void][System.Runtime.InteropServices.Marshal]::ReleaseComObject($installer)
        [GC]::Collect(); [GC]::WaitForPendingFinalizers()
    }
}

# Long name from an MSI FileName/DefaultDir value ("short|long", "target:source").
function Get-ZeeMsiLongName([string]$Value) { (($Value -split ':')[0] -split '\|')[-1] }

# File-table keys of a file in an MSI installed directly in INSTALLDIR
# (empty $SubDir) or in the INSTALLDIR subfolder $SubDir.
function Get-ZeeMsiFileKey([string]$Msi, [string]$FileName, [string]$SubDir = '') {
    $dirs = @{}
    foreach ($d in (Get-ZeeMsiRows $Msi 'SELECT `Directory`, `Directory_Parent`, `DefaultDir` FROM `Directory`' 3)) {
        $dirs[$d[0]] = $d
    }
    $files = Get-ZeeMsiRows $Msi ('SELECT `File`.`File`, `File`.`FileName`, `Component`.`Directory_` FROM `File`, `Component` ' +
                                  'WHERE `File`.`Component_` = `Component`.`Component`') 3
    $keys = New-Object System.Collections.Generic.List[string]
    foreach ($f in $files) {
        if ((Get-ZeeMsiLongName $f[1]) -ine $FileName) { continue }
        $dir = $f[2]
        if ($SubDir) {
            $row = $dirs[$dir]
            if (-not $row -or $row[1] -ne 'INSTALLDIR' -or (Get-ZeeMsiLongName $row[2]) -ine $SubDir) { continue }
        } elseif ($dir -ne 'INSTALLDIR') {
            continue
        }
        $keys.Add($f[0])
    }
    return $keys.ToArray()
}

# Extracts one executable from an installer without installing it: $FileName
# in the install directory, or in its subfolder $SubDir. Returns its path
# inside $WorkDir.
function Get-ZeeEmbeddedExecutable {
    param([string]$Installer, [string]$Kind, [string]$SevenZip, [string]$WorkDir, [string]$FileName, [string]$SubDir = '')
    $dest = Join-Path $WorkDir ([guid]::NewGuid().ToString('N'))
    Expand-ZeeArchive $SevenZip $Installer $dest
    if ($Kind -eq 'nsis') {
        $want = if ($SubDir) { "$SubDir\$FileName" } else { $FileName }
        $found = @(Get-ChildItem -LiteralPath $dest -Recurse -File |
                   Where-Object {
                       $rel = $_.FullName.Substring($dest.Length).TrimStart('\')
                       $rel = $rel -replace '^\$INSTDIR\\', ''
                       $rel -ieq $want
                   })
    } else {
        $keys = @(Get-ZeeMsiFileKey $Installer $FileName $SubDir)
        if ($keys.Count -eq 0) { throw "$FileName is not listed in the MSI File table." }
        foreach ($cab in @(Get-ChildItem -LiteralPath $dest -Recurse -File | Where-Object { $_.Extension -ieq '.cab' })) {
            Expand-ZeeArchive $SevenZip $cab.FullName (Join-Path $dest ('cab-' + $cab.BaseName))
        }
        $found = @(Get-ChildItem -LiteralPath $dest -Recurse -File |
                   Where-Object { $_.Extension -ne '.cab' -and ($keys -contains $_.Name -or $_.Name -ieq $FileName) })
    }
    if ($found.Count -ne 1) { throw "Expected exactly one embedded $FileName in $Installer, found $($found.Count)." }
    return $found[0].FullName
}

# Verifies this build's artifacts. With -Since, only files written at or
# after that UTC instant count; anything older is treated as stale.
function Invoke-ZeeReleaseVerification {
    param(
        [Parameter(Mandatory)] $Config,
        [Parameter(Mandatory)] [string]$SignTool,
        [Nullable[DateTime]]$Since
    )
    $releaseDir = Join-Path $script:TargetDir 'release'
    $bundleDir = Join-Path $releaseDir 'bundle'
    $cutoff = $null
    if ($Since) { $cutoff = ([DateTime]$Since).ToUniversalTime().AddSeconds(-2) }
    $results = New-Object System.Collections.Generic.List[object]
    $failures = New-Object System.Collections.Generic.List[string]

    $mainExe = Join-Path $releaseDir $Config.MainBinary
    if (-not (Test-Path -LiteralPath $mainExe -PathType Leaf)) { throw "Release executable not found: $mainExe" }
    $mainExeItem = Get-Item -LiteralPath $mainExe
    $mainExeFresh = (-not $cutoff) -or ($mainExeItem.LastWriteTimeUtc -ge $cutoff)
    $mainHash = (Get-FileHash -LiteralPath $mainExe -Algorithm SHA256).Hash

    $installers = New-Object System.Collections.Generic.List[object]
    foreach ($target in $Config.Targets) {
        if ($target -eq 'nsis') {
            $dir = Join-Path $bundleDir 'nsis'; $pattern = "*_$($Config.Version)_*-setup.exe"
        } elseif ($target -eq 'msi') {
            $dir = Join-Path $bundleDir 'msi'; $pattern = "*_$($Config.Version)_*.msi"
        } else {
            $failures.Add("Unsupported bundle target for Windows signing: $target")
            continue
        }
        $files = @(Get-ChildItem -LiteralPath $dir -Filter $pattern -File -ErrorAction SilentlyContinue)
        $fresh = @($files | Where-Object { (-not $cutoff) -or $_.LastWriteTimeUtc -ge $cutoff })
        foreach ($stale in @($files | Where-Object { $fresh -notcontains $_ })) {
            Write-ZeeWarn "Ignoring stale $target artifact from an earlier build: $($stale.FullName)"
        }
        if ($fresh.Count -eq 0) {
            $failures.Add("No $target installer for version $($Config.Version) was produced by this build in $dir")
            continue
        }
        if (-not $cutoff -and $fresh.Count -gt 1) {
            $fresh = @($fresh | Sort-Object LastWriteTimeUtc -Descending | Select-Object -First 1)
        }
        foreach ($f in $fresh) { $installers.Add([pscustomobject]@{ Kind = $target; File = $f }) }
    }

    $info = Get-ZeeSignatureInfo -Path $mainExe -SignTool $SignTool -Config $Config
    $mainNote = 'loose app executable (unpatched build output)'
    if (-not $mainExeFresh) { $mainNote += ', not rewritten this build' }
    $results.Add([pscustomobject]@{ Artifact = $mainExe; Info = $info; Note = $mainNote })
    # The terminal program's executables, signed before bundling and shipped
    # unchanged, so each embedded copy must equal its loose file.
    $cliHashes = @{}
    foreach ($cliExe in Get-ZeeCliExecutables) {
        if (-not (Test-Path -LiteralPath $cliExe -PathType Leaf)) {
            $failures.Add("Terminal executable not found: $cliExe")
            continue
        }
        $item = Get-Item -LiteralPath $cliExe
        $note = "loose terminal executable (installed as $($script:CliInstallSubDir)\$($item.Name))"
        if ($cutoff -and $item.LastWriteTimeUtc -lt $cutoff) {
            $failures.Add("$cliExe was not written by this build.")
            $note += ', not rewritten this build'
        }
        $cliHashes[$item.Name] = (Get-FileHash -LiteralPath $cliExe -Algorithm SHA256).Hash
        $results.Add([pscustomobject]@{ Artifact = $cliExe; Info = (Get-ZeeSignatureInfo -Path $cliExe -SignTool $SignTool -Config $Config); Note = $note })
    }
    foreach ($i in $installers) {
        $results.Add([pscustomobject]@{ Artifact = $i.File.FullName; Info = (Get-ZeeSignatureInfo -Path $i.File.FullName -SignTool $SignTool -Config $Config); Note = "$($i.Kind) installer" })
    }

    $sevenZip = Find-Zee7Zip
    $embeddedMatchesLoose = $false
    if (-not $sevenZip) {
        Write-ZeeWarn '7-Zip not found: skipped extracting installers to verify the embedded executable.'
    } elseif ($installers.Count -gt 0) {
        $work = Join-Path ([System.IO.Path]::GetTempPath()) ("zeechat-sigverify-" + [guid]::NewGuid().ToString('N'))
        New-Item -ItemType Directory -Path $work | Out-Null
        try {
            foreach ($i in $installers) {
                $label = "$($Config.MainBinary) inside $($i.File.Name)"
                try {
                    $embedded = Get-ZeeEmbeddedExecutable -Installer $i.File.FullName -Kind $i.Kind -SevenZip $sevenZip -WorkDir $work -FileName $Config.MainBinary
                    $einfo = Get-ZeeSignatureInfo -Path $embedded -SignTool $SignTool -Config $Config
                    # Tauri patches the bundle type into zeechat.exe and re-signs it
                    # before each bundle, so only the last bundle's copy matches the loose exe.
                    $ehash = (Get-FileHash -LiteralPath $embedded -Algorithm SHA256).Hash
                    if ($ehash -eq $mainHash) {
                        $note = 'embedded; identical to loose exe'
                        $embeddedMatchesLoose = $true
                    } else {
                        $note = 'embedded; bundle-type variant of loose exe'
                    }
                    $results.Add([pscustomobject]@{ Artifact = $label; Info = $einfo; Note = $note })
                } catch {
                    $failures.Add("Could not verify ${label}: $($_.Exception.Message)")
                }
                foreach ($name in @($cliHashes.Keys | Sort-Object)) {
                    $rel = "$($script:CliInstallSubDir)\$name"
                    $label = "$rel inside $($i.File.Name)"
                    try {
                        $embedded = Get-ZeeEmbeddedExecutable -Installer $i.File.FullName -Kind $i.Kind -SevenZip $sevenZip -WorkDir $work -FileName $name -SubDir $script:CliInstallSubDir
                        $einfo = Get-ZeeSignatureInfo -Path $embedded -SignTool $SignTool -Config $Config
                        if ((Get-FileHash -LiteralPath $embedded -Algorithm SHA256).Hash -eq $cliHashes[$name]) {
                            $note = 'embedded; identical to loose exe'
                        } else {
                            $note = 'embedded; DIFFERS from loose exe'
                            $failures.Add("$label differs from the loose $name signed by this build.")
                        }
                        $results.Add([pscustomobject]@{ Artifact = $label; Info = $einfo; Note = $note })
                    } catch {
                        $failures.Add("Could not verify ${label}: $($_.Exception.Message)")
                    }
                }
                # Tauri also installs every extra Cargo bin in the install root
                # (zeechat-host.exe next to zeechat.exe). It is not on the PATH,
                # but it ships, so it must be signed too.
                $label = "zeechat-host.exe (install root) inside $($i.File.Name)"
                try {
                    $embedded = Get-ZeeEmbeddedExecutable -Installer $i.File.FullName -Kind $i.Kind -SevenZip $sevenZip -WorkDir $work -FileName 'zeechat-host.exe'
                    $einfo = Get-ZeeSignatureInfo -Path $embedded -SignTool $SignTool -Config $Config
                    $results.Add([pscustomobject]@{ Artifact = $label; Info = $einfo; Note = 'embedded; extra Cargo bin bundled by Tauri' })
                } catch {
                    $failures.Add("Could not verify ${label}: $($_.Exception.Message)")
                }
            }
        } finally {
            Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue
        }
    }
    if ($cutoff -and -not $mainExeFresh -and -not $embeddedMatchesLoose) {
        $failures.Add("$mainExe was not written by this build and could not be matched to an installer's embedded copy.")
    }

    # Updater signatures must be made from the final, Authenticode-signed installers.
    foreach ($i in $installers) {
        $sigFile = "$($i.File.FullName).sig"
        if (Test-Path -LiteralPath $sigFile -PathType Leaf) {
            if ((Get-Item -LiteralPath $sigFile).LastWriteTimeUtc -lt $i.File.LastWriteTimeUtc) {
                $failures.Add("Updater signature is older than the signed installer: $sigFile")
            } else {
                Write-ZeeOk "Updater signature created after Authenticode signing: $sigFile"
            }
        } elseif ($Config.UsesUpdater) {
            $failures.Add("Updater is configured but no updater signature was produced for $($i.File.FullName)")
        }
    }

    Write-ZeeStep 'Signature verification'
    foreach ($r in $results) {
        $i = $r.Info
        $status = if ($i.Pass) { 'PASS' } else { 'FAIL' }
        $color = if ($i.Pass) { 'Green' } else { 'Red' }
        Write-Host ("  [{0}] {1}" -f $status, $r.Artifact) -ForegroundColor $color
        Write-Host ("         {0}" -f $r.Note)
        Write-Host ("         signer {0} | digest {1} | integrity {2} | trust {3} | timestamp {4}" -f `
            $(if ($i.Thumbprint) { $i.Thumbprint } else { '-' }), $(if ($i.Digest) { $i.Digest } else { '-' }), $i.Integrity, $i.Trust, $i.Timestamp)
        foreach ($p in $i.Problems) { Write-Host "         problem: $p" -ForegroundColor Red }
        if (-not $i.Pass) { $failures.Add("$($r.Artifact): $($i.Problems -join '; ')") }
    }
    foreach ($f in $failures) { Write-Host "  [FAIL] $f" -ForegroundColor Red }
    return ($failures.Count -eq 0)
}
