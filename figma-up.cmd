@echo off
setlocal
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0figma-cli-up.ps1" %*
exit /b %errorlevel%
