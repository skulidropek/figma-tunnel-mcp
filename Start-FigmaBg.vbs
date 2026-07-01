' Start-FigmaBg.vbs
' Runs Start-FigmaBg.ps1 (in the same folder) hidden, with no console flash.
' Make a desktop shortcut to this file (target: wscript.exe "path\Start-FigmaBg.vbs")
' and use it to launch Figma in the background for the MCP bridge.

Dim sh, fso, here, ps1
Set sh  = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
here = fso.GetParentFolderName(WScript.ScriptFullName)
ps1  = here & "\Start-FigmaBg.ps1"
sh.Run "powershell.exe -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File """ & ps1 & """", 0, False
