[CmdletBinding()]
param(
  [int]$CheckIntervalSeconds = 15,
  [int]$StackRefreshSeconds = 120,
  [int]$PluginLaunchCooldownSeconds = 60,
  [string]$PluginName = "Figma API Plugin",
  [switch]$Once,
  [switch]$NoUiAutomation,
  [switch]$SkipInitialStackCheck,
  [switch]$ForcePluginReload
)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
$runDir = Join-Path $root ".run"
$logFile = Join-Path $runDir "watchdog.log"
New-Item -ItemType Directory -Force -Path $runDir | Out-Null

function Write-WatchLog([string]$message) {
  $line = "{0:o} {1}" -f (Get-Date), $message
  Add-Content -LiteralPath $logFile -Value $line -Encoding UTF8
}

if (-not $Once) {
  $mutex = [Threading.Mutex]::new($false, "Local\FigmaApiWatchdog")
  if (-not $mutex.WaitOne(0)) {
    Write-WatchLog "Another watchdog instance is already running; exiting."
    exit 0
  }
}

Add-Type @"
using System;
using System.Text;
using System.Runtime.InteropServices;
public static class FigmaWatchWin {
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc callback, IntPtr lParam);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int count);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int command);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern IntPtr SetFocus(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint attach, uint attachTo, bool value);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr after, int x, int y, int cx, int cy, uint flags);
  [DllImport("user32.dll")] public static extern void keybd_event(byte virtualKey, byte scanCode, uint flags, UIntPtr extraInfo);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern bool PostMessage(IntPtr hWnd, uint message, IntPtr wParam, IntPtr lParam);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();

  public static void TapKey(byte virtualKey) {
    keybd_event(virtualKey, 0, 0, UIntPtr.Zero);
    keybd_event(virtualKey, 0, 2, UIntPtr.Zero);
  }

  public static void SendCtrlKey(byte virtualKey) {
    keybd_event(0x11, 0, 0, UIntPtr.Zero);
    TapKey(virtualKey);
    keybd_event(0x11, 0, 2, UIntPtr.Zero);
  }

  public static void SendCtrlAltKey(byte virtualKey) {
    keybd_event(0x11, 0, 0, UIntPtr.Zero);
    keybd_event(0x12, 0, 0, UIntPtr.Zero);
    TapKey(virtualKey);
    keybd_event(0x12, 0, 2, UIntPtr.Zero);
    keybd_event(0x11, 0, 2, UIntPtr.Zero);
  }

  public static void SendText(IntPtr target, string value) {
    foreach (char character in value) {
      PostMessage(target, 0x0102, (IntPtr)character, IntPtr.Zero); // WM_CHAR
    }
  }

  public static bool ForceForeground(IntPtr target) {
    IntPtr foreground = GetForegroundWindow();
    uint foregroundPid;
    uint targetPid;
    uint foregroundThread = foreground == IntPtr.Zero ? 0 : GetWindowThreadProcessId(foreground, out foregroundPid);
    uint targetThread = GetWindowThreadProcessId(target, out targetPid);
    uint currentThread = GetCurrentThreadId();
    bool attachedForeground = false;
    bool attachedTarget = false;

    try {
      if (foregroundThread != 0 && foregroundThread != currentThread) {
        attachedForeground = AttachThreadInput(currentThread, foregroundThread, true);
      }
      if (targetThread != 0 && targetThread != currentThread) {
        attachedTarget = AttachThreadInput(currentThread, targetThread, true);
      }

      ShowWindow(target, 9);
      BringWindowToTop(target);
      SetForegroundWindow(target);
      SetFocus(target);
      return GetForegroundWindow() == target;
    } finally {
      if (attachedTarget) AttachThreadInput(currentThread, targetThread, false);
      if (attachedForeground) AttachThreadInput(currentThread, foregroundThread, false);
    }
  }
}
"@

function Get-FigmaEditorWindow {
  $figmaPids = @(Get-Process -Name Figma -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Id)
  if ($figmaPids.Count -eq 0) { return $null }

  $windows = [Collections.Generic.List[object]]::new()
  [FigmaWatchWin]::EnumWindows({
    param($handle, $lParam)
    $processId = [uint32]0
    [FigmaWatchWin]::GetWindowThreadProcessId($handle, [ref]$processId)
    if ($figmaPids -contains [int]$processId) {
      $title = [Text.StringBuilder]::new(512)
      [void][FigmaWatchWin]::GetWindowText($handle, $title, $title.Capacity)
      $value = $title.ToString().Trim()
      if ($value) {
        $windows.Add([pscustomobject]@{
          Handle = $handle
          ProcessId = [int]$processId
          Title = $value
        })
      }
    }
    return $true
  }, [IntPtr]::Zero) | Out-Null

  # Plugins require an editor file. Feed/community/file-browser windows are skipped.
  return $windows |
    Where-Object {
      $_.Title -match '\s+[–-]\s+Figma$' -and
      $_.Title -notmatch '^(Feed|Community|Plugins|Recents|Drafts)\s*[–-]\s*Figma$' -and
      $_.Title -notmatch '^Figma$'
    } |
    Select-Object -First 1
}

function Get-FigmaBridgeStatus([int]$timeoutMs = 3500) {
  $node = (Get-Command node -ErrorAction SilentlyContinue).Source
  if (-not $node) {
    return [pscustomobject]@{ state = "node_missing"; ready = $false; detail = "node not found in PATH" }
  }

  $output = & $node (Join-Path $root "src/api/health.mjs") "--timeout=$timeoutMs" "--json" 2>$null | Select-Object -Last 1
  if (-not $output) {
    return [pscustomobject]@{ state = "probe_failed"; ready = $false; detail = "health probe returned no JSON" }
  }

  try { return $output | ConvertFrom-Json }
  catch { return [pscustomobject]@{ state = "probe_failed"; ready = $false; detail = $output } }
}

function Keep-FigmaEditorWindowRunning {
  $window = Get-FigmaEditorWindow
  if (-not $window) { return }

  $handle = [IntPtr]$window.Handle
  if ([FigmaWatchWin]::IsIconic($handle)) {
    # A minimized Chromium window can suspend its renderer even with launch
    # flags. Restore without activation, then keep it behind other windows.
    [void][FigmaWatchWin]::ShowWindow($handle, 4) # SW_SHOWNOACTIVATE
    [void][FigmaWatchWin]::SetWindowPos($handle, [IntPtr]1, 0, 0, 0, 0, 0x13)
    Write-WatchLog "Restored minimized Figma editor without activating it."
  }
}

function Ensure-FigmaStack {
  try {
    # -SkipWatchdog prevents the idempotent stack refresh from trying to launch
    # a second copy of this process.
    $output = & (Join-Path $root "scripts/start.ps1") -SkipWatchdog 2>&1 | Out-String
    $summary = ($output -split "`r?`n" | Where-Object { $_ -match '^(relay|figma|plugin|tunnel):' }) -join '; '
    Write-WatchLog ("Stack check completed" + $(if ($summary) { ": $summary" } else { "" }))
  } catch {
    Write-WatchLog "Stack check failed: $($_.Exception.Message)"
  }
}

function Wait-FigmaBridgeReady([int]$attempts = 5) {
  for ($i = 0; $i -lt $attempts; $i++) {
    Start-Sleep -Seconds 2
    $status = Get-FigmaBridgeStatus 1800
    if ($status.state -eq "ready") { return $true }
  }
  return $false
}

function Invoke-RunLastFigmaPlugin($window) {
  if (-not $window) { return $false }

  $previous = [FigmaWatchWin]::GetForegroundWindow()
  $handle = [IntPtr]$window.Handle
  $wasForeground = ($previous -eq $handle)
  [void][FigmaWatchWin]::ShowWindow($handle, 9) # SW_RESTORE

  [void][FigmaWatchWin]::ForceForeground($handle)
  Start-Sleep -Milliseconds 700

  if ([FigmaWatchWin]::GetForegroundWindow() -ne $handle) {
    Write-WatchLog "Skipped plugin shortcut because Figma did not receive foreground focus."
    return $false
  }

  # Official Windows shortcut: Run last plugin = Alt+Ctrl+P.
  [FigmaWatchWin]::SendCtrlAltKey(0x50) # P
  Write-WatchLog "Sent Run last plugin shortcut to '$($window.Title)'."

  $ready = Wait-FigmaBridgeReady

  if (-not $ready) {
    # "Last plugin" may point at something else on a new installation. Figma's
    # Actions menu can find installed/development plugins by name. This is still
    # guarded by an exact foreground-window check before any keys are sent.
    [void][FigmaWatchWin]::ForceForeground($handle)
    Start-Sleep -Milliseconds 400
    if ([FigmaWatchWin]::GetForegroundWindow() -eq $handle) {
      [FigmaWatchWin]::TapKey(0x1B) # Escape
      Start-Sleep -Milliseconds 300
      [FigmaWatchWin]::SendCtrlKey(0x4B) # K: open Actions
      Start-Sleep -Milliseconds 700
      [FigmaWatchWin]::SendCtrlKey(0x41) # A: clear any remembered query
      [FigmaWatchWin]::TapKey(0x08) # Backspace
      [FigmaWatchWin]::SendText($handle, $PluginName)
      Start-Sleep -Milliseconds 1400
      [FigmaWatchWin]::TapKey(0x0D) # Enter
      Write-WatchLog "Searched Figma Actions for plugin '$PluginName' and pressed Enter."
      $ready = Wait-FigmaBridgeReady
    } else {
      Write-WatchLog "Skipped Actions fallback because Figma lost foreground focus."
    }
  }

  if (-not $wasForeground -and $previous -ne [IntPtr]::Zero -and [FigmaWatchWin]::IsWindow($previous)) {
    [void][FigmaWatchWin]::ForceForeground($previous)
  }

  if (-not $wasForeground) {
    # Keep Figma open but behind other windows; minimizing suspends rendering.
    $HWND_BOTTOM = [IntPtr]1
    $SWP_NOSIZE = 0x0001
    $SWP_NOMOVE = 0x0002
    $SWP_NOACTIVATE = 0x0010
    [void][FigmaWatchWin]::SetWindowPos($handle, $HWND_BOTTOM, 0, 0, 0, 0, ($SWP_NOSIZE -bor $SWP_NOMOVE -bor $SWP_NOACTIVATE))
  }

  Write-WatchLog $(if ($ready) { "Plugin became ready after shortcut." } else { "Plugin is still offline after shortcut; will retry after cooldown." })
  return $ready
}

$lastStackCheck = if ($SkipInitialStackCheck) { Get-Date } else { [DateTime]::MinValue }
$lastPluginLaunch = [DateTime]::MinValue
$pluginLaunchFailures = 0
$lastState = $null

Write-WatchLog "Watchdog started (once=$Once, uiAutomation=$(-not $NoUiAutomation), skipInitialStackCheck=$SkipInitialStackCheck)."

try {
  do {
    if (((Get-Date) - $lastStackCheck).TotalSeconds -ge $StackRefreshSeconds) {
      Ensure-FigmaStack
      $lastStackCheck = Get-Date
    }

    $status = Get-FigmaBridgeStatus
    Keep-FigmaEditorWindowRunning
    if ($status.state -ne $lastState) {
      Write-WatchLog "Bridge state: $($status.state) - $($status.detail)"
      $lastState = $status.state
    }

    if ($status.state -eq "ready") {
      $pluginLaunchFailures = 0
    }

    $effectiveLaunchCooldown = [Math]::Min(
      1800,
      $PluginLaunchCooldownSeconds * [Math]::Pow(2, [Math]::Min(5, $pluginLaunchFailures))
    )

    if (
      -not $NoUiAutomation -and
      ($status.state -eq "plugin_offline" -or ($ForcePluginReload -and $status.state -eq "ready")) -and
      ((Get-Date) - $lastPluginLaunch).TotalSeconds -ge $effectiveLaunchCooldown
    ) {
      $window = Get-FigmaEditorWindow
      if ($window) {
        $lastPluginLaunch = Get-Date
        $launched = Invoke-RunLastFigmaPlugin $window
        $ForcePluginReload = $false
        if ($launched) { $pluginLaunchFailures = 0 }
        else { $pluginLaunchFailures = [Math]::Min(5, $pluginLaunchFailures + 1) }
      }
    }

    if ($Once) { break }
    Start-Sleep -Seconds ([Math]::Max(5, $CheckIntervalSeconds))
  } while ($true)
} finally {
  Write-WatchLog "Watchdog stopped."
  if ($mutex) {
    try { $mutex.ReleaseMutex() } catch {}
    $mutex.Dispose()
  }
}
