# NetPulse for Windows - uninstaller. Removes the background task, the service and shortcuts.
# Your measurements in %LOCALAPPDATA%\NetPulse are kept unless you add -RemoveData.
param([switch]$RemoveData)
Unregister-ScheduledTask -TaskName 'NetPulse monitor' -Confirm:$false -ErrorAction SilentlyContinue
Remove-Item (Join-Path ([Environment]::GetFolderPath('Startup')) 'NetPulse service.lnk') -ErrorAction SilentlyContinue
Remove-Item (Join-Path ([Environment]::GetFolderPath('Desktop')) 'NetPulse.url') -ErrorAction SilentlyContinue
Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" | Where-Object { $_.CommandLine -match 'NetPulse.*server\.ps1' } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
if ($RemoveData) { Remove-Item (Join-Path $env:LOCALAPPDATA 'NetPulse') -Recurse -Force -ErrorAction SilentlyContinue; 'Data removed.' }
'NetPulse removed. (If you installed the app from the browser, remove it from Start like any app.)'
