#!/usr/bin/env pwsh
# Remove Weft from this laptop: stop Station, unregister its Task Scheduler task (and the 0.2
# relay task), remove the Control Center shortcuts, the extension code and the how-to-use skill.
# ~/.weft (configuration, phone access policy, pairing keys, logs) is kept; delete it yourself if
# you also want that gone.
$ErrorActionPreference = "Stop"
$dest = Join-Path $env:USERPROFILE ".copilot\extensions\weft"
$skill = Join-Path $env:USERPROFILE ".copilot\skills\weft-how-to-use"

# 1. Stop Station through the installed CLI (also ends its worker), when it is still installed.
$cli = Join-Path $dest 'weft.mjs'
if ((Test-Path -LiteralPath $cli) -and (Get-Command node -ErrorAction SilentlyContinue)) {
  try { & node $cli stop *> $null } catch { Write-Host "Station did not stop cleanly; removing its task anyway." -ForegroundColor Yellow }
}

# 2. Unregister this user's Station task(s) Weft-station-<hash> and any 0.2 Weft-relay-<hash> task.
$currentUserSid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
function Get-OwnerSid([string]$userId) {
  if ($userId -match '^S-\d+-') { return $userId }
  try { return ([Security.Principal.NTAccount]$userId).Translate([Security.Principal.SecurityIdentifier]).Value } catch { return $null }
}
$tasks = @(Get-ScheduledTask -TaskPath '\' -ErrorAction SilentlyContinue | Where-Object {
  ($_.TaskName -like 'Weft-station-*' -or $_.TaskName -like 'Weft-relay-*') -and
  (Get-OwnerSid ([string]$_.Principal.UserId)) -eq $currentUserSid
})
foreach ($task in $tasks) {
  if ([string]$task.State -eq 'Running') { Stop-ScheduledTask -TaskName $task.TaskName -TaskPath '\' -ErrorAction SilentlyContinue }
  Unregister-ScheduledTask -TaskName $task.TaskName -TaskPath '\' -Confirm:$false
  Write-Host "Removed scheduled task $($task.TaskName)" -ForegroundColor Green
}

# 3. Control Center shortcuts that point at this installation.
$shell = New-Object -ComObject WScript.Shell
foreach ($directory in @([Environment]::GetFolderPath('Desktop'), [Environment]::GetFolderPath('Programs'))) {
  $link = Join-Path $directory 'Weft Control Center.lnk'
  if (Test-Path -LiteralPath $link) {
    $shortcut = $shell.CreateShortcut($link)
    $target = Join-Path $dest 'weft.cmd'
    if ($shortcut.TargetPath -eq $env:ComSpec -and $shortcut.Arguments -eq ('/c ""' + $target + '" ui"')) {
      Remove-Item -LiteralPath $link
    }
  }
}

# 4. Installed code and skill.
foreach ($path in @($dest, $skill)) {
  if (Test-Path -LiteralPath $path) {
    Remove-Item -Recurse -Force -LiteralPath $path
    Write-Host "Removed $path" -ForegroundColor Green
  } else {
    Write-Host "Nothing to remove at $path" -ForegroundColor Yellow
  }
}
Write-Host "Kept $(Join-Path $env:USERPROFILE '.weft') (configuration, pairing keys, logs). Delete it to remove that data too."
