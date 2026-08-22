# Starts Figma with background throttling disabled.
# Launches Figma in the background for use with the local API bridge:
#   * with Chromium flags that disable render throttling (so image export /
#     export_node_as_image works even when Figma is minimized / not focused),
#   * then minimizes the window so it never steals focus from your work.
#
# Use this instead of the normal Figma shortcut when you want the AI to be able
# to render/export images from Figma in the background.
#
# Windows only. No administrator rights are needed: these are Chromium launch
# flags, not elevated Windows privileges.

Add-Type @"
using System; using System.Runtime.InteropServices;
public class FB {
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int n);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
}
"@
# Send window to the BOTTOM of the z-order without activating it.
# NOTE: we intentionally do NOT minimize — a minimized Figma window gets its
# renderer suspended (image export becomes flaky) even with the flags below.
# "Open but behind everything, unfocused" keeps rendering reliable while staying
# out of the way and never stealing focus.
$HWND_BOTTOM   = [IntPtr]1
$SWP_NOSIZE    = 0x0001
$SWP_NOMOVE    = 0x0002
$SWP_NOACTIVATE= 0x0010

$flags = @(
  "--disable-renderer-backgrounding",
  "--disable-backgrounding-occluded-windows",
  "--disable-background-timer-throttling",
  "--disable-features=CalculateNativeWinOcclusion"
)

# 1. Find the current Figma.exe (newest app-* folder) — robust to updates.
$exe = Get-ChildItem "$env:LOCALAPPDATA\Figma\app-*\Figma.exe" -ErrorAction SilentlyContinue |
       Sort-Object FullName -Descending | Select-Object -First 1
if (-not $exe) { Write-Error "Figma.exe not found under %LOCALAPPDATA%\Figma"; exit 1 }

# 2. Launch with the flags if the main Figma process is not already running.
# Ignore short-lived helper processes from a previous session.
$mainFigma = Get-CimInstance Win32_Process -Filter "Name = 'Figma.exe'" -ErrorAction SilentlyContinue |
             Where-Object { $_.CommandLine -notmatch '--type=' } |
             Select-Object -First 1
if (-not $mainFigma) {
  Start-Process -FilePath $exe.FullName -ArgumentList $flags
} else {
  # Chromium flags can only be applied when the main process starts. Do not
  # terminate an existing Figma session automatically: it may contain active
  # work. A fresh utility launch (with Figma closed) gets the reliable mode.
  if ($mainFigma -and $mainFigma.CommandLine -notmatch '--disable-renderer-backgrounding') {
    Write-Warning "Figma is already running without anti-throttle flags. Close Figma once and run the utility again for reliable background mode."
  }
}

# 3. Wait for the window, then push it to the back (not minimized), up to ~40s.
$deadline = (Get-Date).AddSeconds(40)
while ((Get-Date) -lt $deadline) {
  $p = Get-Process -Name Figma -ErrorAction SilentlyContinue |
       Where-Object { $_.MainWindowTitle -ne "" } | Select-Object -First 1
  if ($p) {
    Start-Sleep -Milliseconds 800
    [FB]::SetWindowPos($p.MainWindowHandle, $HWND_BOTTOM, 0, 0, 0, 0,
                       ($SWP_NOSIZE -bor $SWP_NOMOVE -bor $SWP_NOACTIVATE)) | Out-Null
    break
  }
  Start-Sleep -Milliseconds 500
}
