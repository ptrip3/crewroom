@echo off
rem Opens crewroom as its own app window (Edge in app mode: no tabs or address bar), starting the hub first if
rem it is not running. A hub that finds its port taken just exits, so this is safe to run any time.
rem scripts\add-start-menu.ps1 puts a "Crewroom" shortcut to this in the Start menu.
powershell -NoProfile -WindowStyle Hidden -Command "if (-not (Get-NetTCPConnection -LocalPort 3000 -State Listen -ErrorAction SilentlyContinue)) { Start-Process node -ArgumentList '\"%~dp0..\src\hub.js\"' -WorkingDirectory '%~dp0..' -WindowStyle Hidden; Start-Sleep 2 }"
set "EDGE=%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe"
if not exist "%EDGE%" set "EDGE=%ProgramFiles%\Microsoft\Edge\Application\msedge.exe"
if not exist "%EDGE%" (start "" http://127.0.0.1:3000 & exit /b)
start "" "%EDGE%" --app=http://127.0.0.1:3000 --window-size=1400,900
