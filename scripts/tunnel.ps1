[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)]
  [ValidateSet("state", "ensure", "start", "restart", "stop")]
  [string]$Action
)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
$runDir = Join-Path $root ".run"
$enabledFile = Join-Path $runDir "tunnel-enabled.txt"
$shareIdFile = Join-Path $runDir "share-id.txt"
$tunnelUrlFile = Join-Path $root "tunnel-url.txt"
$shareUrlFile = Join-Path $root "share-url.txt"
$tunnelOut = Join-Path $runDir "tunnel.out.log"
$tunnelErr = Join-Path $runDir "tunnel.err.log"
New-Item -ItemType Directory -Force -Path $runDir | Out-Null

function Write-TextFile([string]$Path, [string]$Value) {
  Set-Content -LiteralPath $Path -Value $Value -Encoding ASCII
}

function Read-TextFile([string]$Path) {
  if (-not (Test-Path -LiteralPath $Path)) { return "" }
  $value = Get-Content -LiteralPath $Path -Raw -ErrorAction SilentlyContinue
  if ($null -eq $value) { return "" }
  return ([string]$value).Trim()
}

function Get-ManagedTunnelProcesses {
  return @(
    Get-CimInstance Win32_Process -Filter "Name = 'cloudflared.exe'" -ErrorAction SilentlyContinue |
      Where-Object {
        $_.CommandLine -and (
          $_.CommandLine -match '--url\s+http://(localhost|127\.0\.0\.1):8765(?:\s|$)' -or
          $_.CommandLine -match '--url=http://(localhost|127\.0\.0\.1):8765(?:\s|$)'
        )
      }
  )
}

function Find-TunnelUrl {
  $logs = ""
  if (Test-Path -LiteralPath $tunnelErr) { $logs += Read-TextFile $tunnelErr }
  if (Test-Path -LiteralPath $tunnelOut) { $logs += "`n" + (Read-TextFile $tunnelOut) }
  $match = [regex]::Match($logs, 'https://[a-z0-9-]+\.trycloudflare\.com')
  if ($match.Success) { return $match.Value }

  $saved = Read-TextFile $tunnelUrlFile
  if ($saved -match '^https://[a-z0-9-]+\.trycloudflare\.com$') { return $saved }
  return $null
}

function Save-PublicUrls([string]$Url) {
  if (-not $Url) { return }
  Write-TextFile $tunnelUrlFile $Url
  $shareId = Read-TextFile $shareIdFile
  if ($shareId -match '^[A-Za-z0-9_-]{16,128}$') {
    Write-TextFile $shareUrlFile "$Url/s/$shareId"
  }
}

function Stop-ManagedTunnel {
  $processes = Get-ManagedTunnelProcesses
  foreach ($process in $processes) {
    Stop-Process -Id $process.ProcessId -Force -ErrorAction SilentlyContinue
  }
  for ($attempt = 0; $attempt -lt 20 -and (Get-ManagedTunnelProcesses).Count -gt 0; $attempt++) {
    Start-Sleep -Milliseconds 200
  }
}

function Start-ManagedTunnel {
  $cloudflared = (Get-Command cloudflared -ErrorAction SilentlyContinue).Source
  if (-not $cloudflared) { throw "cloudflared not found in PATH" }

  Remove-Item -LiteralPath $tunnelOut -Force -ErrorAction SilentlyContinue
  Remove-Item -LiteralPath $tunnelErr -Force -ErrorAction SilentlyContinue
  Start-Process -FilePath $cloudflared -ArgumentList "tunnel", "--url", "http://localhost:8765" `
    -WorkingDirectory $root -WindowStyle Hidden `
    -RedirectStandardOutput $tunnelOut -RedirectStandardError $tunnelErr

  $url = $null
  for ($attempt = 0; $attempt -lt 60 -and -not $url; $attempt++) {
    Start-Sleep -Milliseconds 500
    $logs = ""
    if (Test-Path -LiteralPath $tunnelErr) { $logs += Read-TextFile $tunnelErr }
    if (Test-Path -LiteralPath $tunnelOut) { $logs += "`n" + (Read-TextFile $tunnelOut) }
    $match = [regex]::Match($logs, 'https://[a-z0-9-]+\.trycloudflare\.com')
    if ($match.Success) { $url = $match.Value }
  }

  if (-not $url) { throw "Cloudflare tunnel URL was not created within 30 seconds." }
  Save-PublicUrls $url
  return $url
}

if (-not (Test-Path -LiteralPath $enabledFile)) {
  Write-TextFile $enabledFile "true"
}

switch ($Action) {
  "start" {
    Write-TextFile $enabledFile "true"
    $running = (Get-ManagedTunnelProcesses).Count -gt 0
    $url = if ($running) { Find-TunnelUrl } else { $null }
    if (-not $running -or -not $url) {
      Stop-ManagedTunnel
      $url = Start-ManagedTunnel
    }
  }
  "restart" {
    Write-TextFile $enabledFile "true"
    Stop-ManagedTunnel
    $url = Start-ManagedTunnel
  }
  "stop" {
    Write-TextFile $enabledFile "false"
    Stop-ManagedTunnel
  }
  "ensure" {
    $enabled = (Read-TextFile $enabledFile) -ne "false"
    if ($enabled) {
      $running = (Get-ManagedTunnelProcesses).Count -gt 0
      $url = if ($running) { Find-TunnelUrl } else { $null }
      if (-not $running -or -not $url) {
        Stop-ManagedTunnel
        $url = Start-ManagedTunnel
      }
    }
  }
}

$enabled = (Read-TextFile $enabledFile) -ne "false"
$processes = Get-ManagedTunnelProcesses
$running = $processes.Count -gt 0
$url = if ($running) { Find-TunnelUrl } else { $null }
if ($url) { Save-PublicUrls $url }

[ordered]@{
  action = $Action
  state = if ($running) { "running" } elseif ($enabled) { "offline" } else { "stopped" }
  enabled = $enabled
  running = $running
  url = $url
  process_count = $processes.Count
  checked_at = (Get-Date).ToUniversalTime().ToString("o")
} | ConvertTo-Json -Compress
