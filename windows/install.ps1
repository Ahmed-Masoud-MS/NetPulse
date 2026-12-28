# NetPulse for Windows - installer (safe to run again any time, e.g. after updating the files).
# Run:  powershell -ExecutionPolicy Bypass -File "<this folder>\install.ps1"
# Sets up:
#   - "NetPulse monitor" scheduled task: measures every 2 minutes while you're signed in
#   - "NetPulse service" at sign-in: the local app at http://localhost:8686 (this PC only)
#   - Desktop shortcut "NetPulse"
# The app runs from this folder, so keep it where it is. Measurements stay on this PC in %LOCALAPPDATA%\NetPulse.
$ErrorActionPreference = 'Stop'
$win  = $PSScriptRoot
$app  = Split-Path $win -Parent
$data = Join-Path $env:LOCALAPPDATA 'NetPulse'
New-Item -ItemType Directory -Force -Path $data | Out-Null
Write-Host "NetPulse app : $app"
Write-Host "NetPulse data: $data"

# if this folder is in OneDrive, keep the files downloaded so the service can always read them
try { attrib +P -U "$app" /S /D 2>$null | Out-Null } catch {}

$conhost = "$env:SystemRoot\System32\conhost.exe"
function Get-PsArgs($script) { "--headless powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$script`"" }

# 1. background monitor (every 2 minutes)
Unregister-ScheduledTask -TaskName 'NetPulse monitor' -Confirm:$false -ErrorAction SilentlyContinue
$action   = New-ScheduledTaskAction -Execute $conhost -Argument (Get-PsArgs (Join-Path $win 'monitor.ps1'))
$trigger  = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 2)
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -ExecutionTimeLimit (New-TimeSpan -Minutes 3) -MultipleInstances IgnoreNew
Register-ScheduledTask -TaskName 'NetPulse monitor' -Action $action -Trigger $trigger -Settings $settings -Description "NetPulse: measures connection, Wi-Fi and PC health every 2 minutes. App: $app" | Out-Null
Write-Host 'OK  Scheduled task "NetPulse monitor" (every 2 minutes)'

# 2. local service at sign-in (Startup folder) + start it now
$ws = New-Object -ComObject WScript.Shell
$startup = Join-Path ([Environment]::GetFolderPath('Startup')) 'NetPulse service.lnk'
$lnk = $ws.CreateShortcut($startup)
$lnk.TargetPath = $conhost; $lnk.Arguments = Get-PsArgs (Join-Path $win 'server.ps1'); $lnk.WindowStyle = 7
$lnk.Description = 'Starts the NetPulse local service (http://localhost:8686)'; $lnk.IconLocation = Join-Path $app 'web\favicon.ico'; $lnk.Save()
Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" | Where-Object { $_.CommandLine -match 'server\.ps1' -and $_.CommandLine -match 'NetPulse' } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
Start-Sleep -Seconds 1
Start-Process $conhost -ArgumentList (Get-PsArgs (Join-Path $win 'server.ps1')) -WindowStyle Hidden
Write-Host 'OK  NetPulse service (starts at sign-in, running now)'

# 3. desktop shortcut
$desk = [Environment]::GetFolderPath('Desktop')
Set-Content (Join-Path $desk 'NetPulse.url') "[InternetShortcut]`r`nURL=http://localhost:8686/`r`nIconFile=$(Join-Path $app 'web\favicon.ico')`r`nIconIndex=0" -Encoding ASCII
Write-Host 'OK  Desktop shortcut "NetPulse"'

# 4. first measurement + data file now, so the app has something to show
Start-Process $conhost -ArgumentList ((Get-PsArgs (Join-Path $win 'monitor.ps1')) + ' -PingSeconds 10') -WindowStyle Hidden
Write-Host ''
Write-Host 'Done. Open http://localhost:8686 (or the NetPulse desktop shortcut) and click "Install app" to add it to Start.'
