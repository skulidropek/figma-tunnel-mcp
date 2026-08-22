' Starts the complete Figma HTTP/CLI gateway on demand, hidden.
' This file is not installed in Windows Startup.
Dim shell, fso, here, utility, command
Set shell = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
here = fso.GetParentFolderName(WScript.ScriptFullName)
utility = here & "\figma-cli-up.ps1"
command = "powershell.exe -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File """ & utility & """"
shell.Run command, 0, False
