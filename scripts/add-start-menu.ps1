# Adds a "Crewroom" shortcut to the current user's Start menu that runs crewroom-app.cmd (the app window).
# Run again to refresh it; delete it from the Start menu folder to remove it.
$target = Join-Path $PSScriptRoot 'crewroom-app.cmd'
$edge = @("${env:ProgramFiles(x86)}\Microsoft\Edge\Application\msedge.exe", "$env:ProgramFiles\Microsoft\Edge\Application\msedge.exe") | Where-Object { Test-Path $_ } | Select-Object -First 1
$link = Join-Path ([Environment]::GetFolderPath('Programs')) 'Crewroom.lnk'
$shell = New-Object -ComObject WScript.Shell
$s = $shell.CreateShortcut($link)
$s.TargetPath = $target
$s.WorkingDirectory = Split-Path $PSScriptRoot -Parent
$s.WindowStyle = 7
$s.Description = 'Crewroom: the agents workspace'
if ($edge) { $s.IconLocation = "$edge,0" }
$s.Save()
Write-Output "Shortcut: $link"
