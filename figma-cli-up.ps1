# User-facing launcher for the HTTP/CLI Figma gateway.
# The legacy implementation filename is kept temporarily for compatibility.
[CmdletBinding()]
param([switch]$SkipWatchdog)

& (Join-Path $PSScriptRoot "figma-mcp-up.ps1") @PSBoundParameters
exit $LASTEXITCODE
