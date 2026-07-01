# figma-mcp-up.ps1 - bring the whole bridge stack up, idempotently.
#
#   * relay        - `bun socket` on ws://localhost:3055 (started if not listening)
#   * Figma        - launched with anti-throttle flags + sent to back (Start-FigmaBg.ps1)
#   * tunnel       - `cloudflared tunnel --url http://localhost:3055`
#                    (started if missing; restarted if stuck in the reconnect-fail loop)
#
# Prints the current public URL and writes it to tunnel-url.txt next to this script.
# Safe to run any number of times - it only starts what's missing.
#
# Note: the Figma plugin itself can't be auto-run. If Figma was just launched,
# run it once: Plugins -> Development -> Cursor MCP Plugin (channel stays "figma").

$ErrorActionPreference = "Stop"
$root    = $PSScriptRoot
$runDir  = Join-Path $root ".run"
New-Item -ItemType Directory -Force -Path $runDir | Out-Null
$relayOut = Join-Path $runDir "relay.out.log"
$relayErr = Join-Path $runDir "relay.err.log"
$tunOut   = Join-Path $runDir "tunnel.out.log"
$tunErr   = Join-Path $runDir "tunnel.err.log"
$urlFile  = Join-Path $root  "tunnel-url.txt"

function Test-Port($p) { [bool](Get-NetTCPConnection -LocalPort $p -State Listen -ErrorAction SilentlyContinue) }
function Read-All($f)  { if (Test-Path $f) { Get-Content $f -Raw -ErrorAction SilentlyContinue } else { "" } }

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
  if (-not (Get-Process -Name cloudflared -ErrorAction SilentlyContinue)) { return $false }
  $tail = @()
  if (Test-Path $tunErr) { $tail += Get-Content $tunErr -Tail 15 -ErrorAction SilentlyContinue }
  if (Test-Path $tunOut) { $tail += Get-Content $tunOut -Tail 15 -ErrorAction SilentlyContinue }
  if (-not $tail) { return $false }
  $hasReg  = [bool]($tail | Select-String -Pattern "Registered tunnel connection" -SimpleMatch)
  $failing = @($tail | Select-String -Pattern "Retrying connection" -SimpleMatch).Count -ge 3
  return ($hasReg -and -not $failing)
}

$url = $null
if (Tunnel-Healthy) {
  Write-Host "tunnel: already healthy"
} else {
  Get-Process -Name cloudflared -ErrorAction SilentlyContinue | Stop-Process -Force
  Start-Sleep -Milliseconds 500
  Remove-Item $tunOut, $tunErr -ErrorAction SilentlyContinue
  $cf = (Get-Command cloudflared -ErrorAction SilentlyContinue).Source
  if (-not $cf) { Write-Error "cloudflared not found in PATH"; exit 1 }
  Start-Process -FilePath $cf -ArgumentList "tunnel","--url","http://localhost:3055" `
    -WindowStyle Hidden -RedirectStandardOutput $tunOut -RedirectStandardError $tunErr
  Write-Host "tunnel: starting..."
  for ($i = 0; $i -lt 50 -and -not $url; $i++) {
    Start-Sleep -Milliseconds 500
    $m = [regex]::Match((Read-All $tunErr) + "`n" + (Read-All $tunOut), 'https://[a-z0-9-]+\.trycloudflare\.com')
    if ($m.Success) { $url = $m.Value }
  }
}

if (-not $url) {
  $m = [regex]::Match((Read-All $tunErr) + "`n" + (Read-All $tunOut), 'https://[a-z0-9-]+\.trycloudflare\.com')
  if ($m.Success) { $url = $m.Value }
}

if ($url) {
  Set-Content -Path $urlFile -Value $url -Encoding ascii
  $host2 = $url -replace '^https://',''
  $wss   = 'wss://' + $host2
  Write-Host ""
  Write-Host "  URL:  $url"
  Write-Host "  WSS:  $wss"
  Write-Host "  (saved to $urlFile)"
  Write-Host ""
  Write-Host "  remote MCP client:  bunx cursor-talk-to-figma-mcp@latest --server=$host2"
  Write-Host "  save images:        node figma-save.mjs --server=$host2 <nodeId> [<nodeId> ...]"
} else {
  Write-Warning "tunnel URL not found yet - check $tunErr"
}
