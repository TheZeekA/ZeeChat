param(
  [Parameter(Mandatory=$true)][ValidateSet("click","keys","move","dblclick","scroll")][string]$Action,
  [int]$X = 0, [int]$Y = 0, [string]$Keys = "", [int]$Delta = 0, [string]$Title = "ZeeChat"
)
Add-Type -AssemblyName System.Windows.Forms
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class U {
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint f, uint dx, uint dy, uint data, UIntPtr extra);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L, T, R, B; }
}
"@
[U]::SetProcessDPIAware() | Out-Null
$p = Get-Process | Where-Object { $_.MainWindowTitle -eq $Title } | Select-Object -First 1
if (-not $p) { Write-Error "no window titled $Title"; exit 1 }
[U]::SetForegroundWindow($p.MainWindowHandle) | Out-Null
Start-Sleep -Milliseconds 200
$r = New-Object U+RECT
[U]::GetWindowRect($p.MainWindowHandle, [ref]$r) | Out-Null
$ax = $r.L + $X; $ay = $r.T + $Y
switch ($Action) {
  "move" { [U]::SetCursorPos($ax, $ay) | Out-Null }
  "click" {
    [U]::SetCursorPos($ax, $ay) | Out-Null; Start-Sleep -Milliseconds 120
    [U]::mouse_event(0x0002, 0, 0, 0, [UIntPtr]::Zero); Start-Sleep -Milliseconds 60
    [U]::mouse_event(0x0004, 0, 0, 0, [UIntPtr]::Zero)
  }
  "dblclick" {
    [U]::SetCursorPos($ax, $ay) | Out-Null; Start-Sleep -Milliseconds 120
    foreach ($i in 1..2) { [U]::mouse_event(0x0002,0,0,0,[UIntPtr]::Zero); Start-Sleep -Milliseconds 40; [U]::mouse_event(0x0004,0,0,0,[UIntPtr]::Zero); Start-Sleep -Milliseconds 60 }
  }
  "scroll" {
    [U]::SetCursorPos($ax, $ay) | Out-Null; Start-Sleep -Milliseconds 120
    [U]::mouse_event(0x0800, 0, 0, [uint32]$Delta, [UIntPtr]::Zero)
  }
  "keys" { [System.Windows.Forms.SendKeys]::SendWait($Keys) }
}
Start-Sleep -Milliseconds 400
Write-Output "$Action ok at $X,$Y (abs $ax,$ay)"
