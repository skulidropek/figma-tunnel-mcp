# figma-mcp-up.ps1 - legacy filename; brings the HTTP/CLI Figma stack up.
#
#   * relay        - `bun socket` on ws://localhost:3055 (started if not listening)
#                     localhost-only internal transport for the Figma plugin
#   * HTTP gateway - http://127.0.0.1:8765 for curl/GET/POST agent access
#   * Figma        - launched with anti-throttle flags + sent to back (Start-FigmaBg.ps1)
#   * tunnel       - `cloudflared tunnel --url http://localhost:8765`
#                    (started if missing; restarted if stuck in the reconnect-fail loop)
#
# Prints the current public URL and writes it to tunnel-url.txt next to this script.
# Safe to run any number of times - it only starts what's missing.
#
# Figma does not expose a supported plugin-on-app-start hook. FigmaMcpWatchdog.ps1
# bridges that gap by using Figma's official "Run last plugin" shortcut after an
# editor file is open. Run Cursor MCP Plugin once during initial bootstrap so it
# becomes the last plugin; after that this utility starts the watchdog and it can
# relaunch the plugin automatically. Nothing is registered in Windows Startup.

[CmdletBinding()]
param([switch]$SkipWatchdog)

$ErrorActionPreference = "Stop"
$root    = $PSScriptRoot
$runDir  = Join-Path $root ".run"
New-Item -ItemType Directory -Force -Path $runDir | Out-Null
$relayOut = Join-Path $runDir "relay.out.log"
$relayErr = Join-Path $runDir "relay.err.log"
$tunOut   = Join-Path $runDir "tunnel.out.log"
$tunErr   = Join-Path $runDir "tunnel.err.log"
$httpOut  = Join-Path $runDir "http.out.log"
$httpErr  = Join-Path $runDir "http.err.log"
$urlFile  = Join-Path $root  "tunnel-url.txt"
$shareIdFile = Join-Path $runDir "share-id.txt"
$shareUrlFile = Join-Path $root "share-url.txt"
$tunnelEnabledFile = Join-Path $runDir "tunnel-enabled.txt"

function Test-Port($p) { [bool](Get-NetTCPConnection -LocalPort $p -State Listen -ErrorAction SilentlyContinue) }
function Read-All($f)  { if (Test-Path $f) { Get-Content $f -Raw -ErrorAction SilentlyContinue } else { "" } }

if (-not (Test-Path -LiteralPath $shareIdFile)) {
  $bytes = New-Object byte[] 24
  $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
  try { $rng.GetBytes($bytes) } finally { $rng.Dispose() }
  $generatedShareId = [Convert]::ToBase64String($bytes).TrimEnd("=").Replace("+", "-").Replace("/", "_")
  Set-Content -LiteralPath $shareIdFile -Value $generatedShareId -Encoding ASCII
}
$shareId = (Get-Content -LiteralPath $shareIdFile -Raw).Trim()
if ($shareId -notmatch '^[A-Za-z0-9_-]{16,128}$') { Write-Error "Invalid share id in $shareIdFile"; exit 1 }
if (-not (Test-Path -LiteralPath $tunnelEnabledFile)) {
  Set-Content -LiteralPath $tunnelEnabledFile -Value "true" -Encoding ASCII
}

Add-Type @"
using System; using System.Runtime.InteropServices;
public class UpWin {
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int n);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr a, int x, int y, int cx, int cy, uint f);
}
"@

# ---------- 1) relay ----------
$relayStarted = $false
if (Test-Port 3055) {
  Write-Host "relay:  already running (:3055)"
} else {
  $relayStarted = $true
  $bun = (Get-Command bun -ErrorAction SilentlyContinue).Source
  if (-not $bun) { Write-Error "bun not found in PATH"; exit 1 }
  Start-Process -FilePath $bun -ArgumentList "socket" -WorkingDirectory $root `
    -WindowStyle Hidden -RedirectStandardOutput $relayOut -RedirectStandardError $relayErr
  for ($i = 0; $i -lt 30 -and -not (Test-Port 3055); $i++) { Start-Sleep -Milliseconds 400 }
  Write-Host ("relay:  started (:3055 listening = {0})" -f (Test-Port 3055))
}

# ---------- 1b) HTTP/CLI gateway ----------
function Test-HttpGateway {
  try {
    $response = Invoke-WebRequest -UseBasicParsing -Uri "http://127.0.0.1:8765/llms.txt" -TimeoutSec 3
    return ($response.StatusCode -eq 200 -and $response.Content -match "Figma CLI HTTP Gateway")
  } catch { return $false }
}

if (Test-Port 8765) {
  if (-not (Test-HttpGateway)) {
    Write-Error "Port 8765 is occupied by another service. Stop it before starting the Figma CLI gateway."
    exit 1
  }
  Write-Host "http:   already running (:8765)"
} else {
  $node = (Get-Command node -ErrorAction SilentlyContinue).Source
  if (-not $node) { Write-Error "node not found in PATH"; exit 1 }
  Remove-Item $httpOut, $httpErr -ErrorAction SilentlyContinue
  Start-Process -FilePath $node -ArgumentList (Join-Path $root "figma-http-server.mjs") `
    -WorkingDirectory $root -WindowStyle Hidden `
    -RedirectStandardOutput $httpOut -RedirectStandardError $httpErr
  for ($i = 0; $i -lt 30 -and -not (Test-HttpGateway); $i++) { Start-Sleep -Milliseconds 400 }
  if (-not (Test-HttpGateway)) {
    Write-Error "HTTP gateway did not become ready; check $httpErr"
    exit 1
  }
  Write-Host "http:   started (:8765)"
}

# ---------- 2) Figma in background ----------
try {
  & (Join-Path $root "Start-FigmaBg.ps1")
  Write-Host "figma:  ensured (background, sent to back)"
} catch {
  Write-Host "figma:  skipped ($($_.Exception.Message))"
}

# If the relay was just (re)started, an already-running plugin is now pointing at a
# dead socket. Its auto-reconnect timer is suspended while Figma is in the background,
# so briefly bring Figma to the front to let the plugin reconnect, then send it back.
# (No-op on warm runs where the relay was already listening.)
if ($relayStarted) {
  $fp = Get-Process -Name Figma -ErrorAction SilentlyContinue |
        Where-Object { $_.MainWindowTitle -ne "" } | Select-Object -First 1
  if ($fp) {
    $fh = $fp.MainWindowHandle
    [UpWin]::ShowWindow($fh, 9) | Out-Null
    [UpWin]::SetForegroundWindow($fh) | Out-Null
    Write-Host "plugin: waking Figma briefly so the plugin reconnects..."
    Start-Sleep -Seconds 5
    [UpWin]::SetWindowPos($fh, [IntPtr]1, 0, 0, 0, 0, 0x13) | Out-Null  # HWND_BOTTOM, NOSIZE|NOMOVE|NOACTIVATE
  }
}

# ---------- 3) tunnel ----------
function Tunnel-Healthy {
  $gatewayTunnel = Get-CimInstance Win32_Process -Filter "Name = 'cloudflared.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -match '--url\s+http://(localhost|127\.0\.0\.1):8765(?:\s|$)' } |
    Select-Object -First 1
  if (-not $gatewayTunnel) { return $false }
  $tail = @()
  if (Test-Path $tunErr) { $tail += Get-Content $tunErr -Tail 15 -ErrorAction SilentlyContinue }
  if (Test-Path $tunOut) { $tail += Get-Content $tunOut -Tail 15 -ErrorAction SilentlyContinue }
  if (-not $tail) { return $false }
  $hasReg  = [bool]($tail | Select-String -Pattern "Registered tunnel connection" -SimpleMatch)
  $failing = @($tail | Select-String -Pattern "Retrying connection" -SimpleMatch).Count -ge 3
  return ($hasReg -and -not $failing)
}

$url = $null
$tunnelEnabled = ((Get-Content -LiteralPath $tunnelEnabledFile -Raw -ErrorAction SilentlyContinue).Trim() -ne "false")
if (-not $tunnelEnabled) {
  Write-Host "tunnel: disabled in the Figma plugin"
} elseif (Tunnel-Healthy) {
  Write-Host "tunnel: already healthy"
} else {
  # Stop only tunnels owned by this utility, including the previous
  # relay-direct target. Leave unrelated cloudflared processes alone.
  Get-CimInstance Win32_Process -Filter "Name = 'cloudflared.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -match '--url\s+http://(localhost|127\.0\.0\.1):(3055|8765)(?:\s|$)' } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  Start-Sleep -Milliseconds 500
  Remove-Item $tunOut, $tunErr -ErrorAction SilentlyContinue
  $cf = (Get-Command cloudflared -ErrorAction SilentlyContinue).Source
  if (-not $cf) { Write-Error "cloudflared not found in PATH"; exit 1 }
  Start-Process -FilePath $cf -ArgumentList "tunnel","--url","http://localhost:8765" `
    -WindowStyle Hidden -RedirectStandardOutput $tunOut -RedirectStandardError $tunErr
  Write-Host "tunnel: starting..."
  for ($i = 0; $i -lt 50 -and -not $url; $i++) {
    Start-Sleep -Milliseconds 500
    $m = [regex]::Match((Read-All $tunErr) + "`n" + (Read-All $tunOut), 'https://[a-z0-9-]+\.trycloudflare\.com')
    if ($m.Success) { $url = $m.Value }
  }
}

if ($tunnelEnabled -and -not $url) {
  $m = [regex]::Match((Read-All $tunErr) + "`n" + (Read-All $tunOut), 'https://[a-z0-9-]+\.trycloudflare\.com')
  if ($m.Success) { $url = $m.Value }
}

if ($url) {
  Set-Content -Path $urlFile -Value $url -Encoding ascii
  $shareUrl = "$url/s/$shareId"
  Set-Content -Path $shareUrlFile -Value $shareUrl -Encoding ascii
  Write-Host ""
  Write-Host "  SHARE: $shareUrl"
  Write-Host "  DOCS:  $url/llms.txt"
  Write-Host "  API:   $url/openapi.json"
  Write-Host "  (saved to $shareUrlFile)"
  Write-Host ""
  Write-Host "  agent CLI: curl -fsSL '$shareUrl'"
} elseif ($tunnelEnabled) {
  Write-Warning "tunnel URL not found yet - check $tunErr"
}

# ---------- 4) plugin bootstrap + watchdog ----------
# Start these only as part of this utility. Nothing is tied to Windows sign-in.
# On a cold launch, run one foreground bootstrap pass so this command does not
# return before it has actually tried to open the plugin and verify the bridge.
# The hidden long-running watchdog then keeps the same connection healthy.
if (-not $SkipWatchdog) {
  $watchdogScript = Join-Path $root "FigmaMcpWatchdog.ps1"
  if (-not (Test-Path -LiteralPath $watchdogScript)) {
    Write-Warning "plugin: watchdog script not found: $watchdogScript"
  } else {
    function Get-PluginBridgeStatus {
      $node = (Get-Command node -ErrorAction SilentlyContinue).Source
      if (-not $node) { return $null }
      $line = & $node (Join-Path $root "figma-health.mjs") "--timeout=2500" "--json" 2>$null | Select-Object -Last 1
      if (-not $line) { return $null }
      try { return ($line | ConvertFrom-Json) } catch { return $null }
    }

    function Wait-PluginBridge([int]$Seconds = 12) {
      $deadline = (Get-Date).AddSeconds($Seconds)
      do {
        $status = Get-PluginBridgeStatus
        if ($status -and $status.ready) { return $status }
        Start-Sleep -Milliseconds 750
      } while ((Get-Date) -lt $deadline)
      return $status
    }

    $watchdogs = @(
      Get-CimInstance Win32_Process -ErrorAction SilentlyContinue |
        Where-Object {
          $_.Name -in @("powershell.exe", "pwsh.exe") -and
          $_.CommandLine -and
          $_.CommandLine.IndexOf($watchdogScript, [StringComparison]::OrdinalIgnoreCase) -ge 0
        }
    )

    $powershell = Join-Path $env:WINDIR "System32\WindowsPowerShell\v1.0\powershell.exe"
    $pluginStatus = Wait-PluginBridge 2

    if ($pluginStatus -and $pluginStatus.ready) {
      Write-Host ("plugin: connected to '{0}'" -f $pluginStatus.document.name)
    } elseif ($watchdogs.Count -eq 0) {
      Write-Host "plugin: opening in Figma and waiting for connection..."
      & $powershell -NoProfile -ExecutionPolicy Bypass -File $watchdogScript `
        -Once -SkipInitialStackCheck | Out-Null
      $pluginStatus = Wait-PluginBridge 12
      if ($pluginStatus -and $pluginStatus.ready) {
        Write-Host ("plugin: connected to '{0}'" -f $pluginStatus.document.name)
      } else {
        Write-Warning "plugin: automatic launch was attempted, but no open Figma editor file answered yet"
      }
    } else {
      Write-Host "plugin: watchdog already running; waiting for connection..."
      $pluginStatus = Wait-PluginBridge 12
      if ($pluginStatus -and $pluginStatus.ready) {
        Write-Host ("plugin: connected to '{0}'" -f $pluginStatus.document.name)
      } else {
        Write-Warning "plugin: still waiting for an open Figma editor file"
      }
    }

    if ($watchdogs.Count -eq 0) {
      $watchdogArgs = "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$watchdogScript`" -SkipInitialStackCheck"
      Start-Process -FilePath $powershell -ArgumentList $watchdogArgs `
        -WorkingDirectory $root -WindowStyle Hidden
      Write-Host "plugin: background watchdog started"
    } else {
      Write-Host "plugin: background watchdog already running"
    }
  }
}
