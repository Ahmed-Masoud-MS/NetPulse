# Puts the Ethernet adapter on standard / recommended settings and refreshes the connection.
# Needs admin (run elevated). The connection drops for ~10-20 seconds while the adapter restarts.
$a = 'Ethernet'
Start-Transcript -Path (Join-Path $env:LOCALAPPDATA 'NetPulse\fix-network.log') -Force | Out-Null

"=== BEFORE ==="
Get-NetAdapter -Name $a | Format-Table Name, Status, LinkSpeed -AutoSize

# Power-saving features on Realtek cards can cause short link drops and slow re-negotiation
foreach ($p in 'Energy-Efficient Ethernet', 'Advanced EEE', 'Green Ethernet', 'Power Saving Mode') {
    try { Set-NetAdapterAdvancedProperty -Name $a -DisplayName $p -DisplayValue 'Disabled' -NoRestart -ErrorAction Stop; "Set: $p = Disabled" }
    catch { "Skipped: $p ($($_.Exception.Message))" }
}
# Standard: let the card and router agree on the fastest speed
try { Set-NetAdapterAdvancedProperty -Name $a -DisplayName 'Speed & Duplex' -DisplayValue 'Auto Negotiation' -NoRestart -ErrorAction Stop; "Set: Speed & Duplex = Auto Negotiation" }
catch { "Skipped: Speed & Duplex ($($_.Exception.Message))" }
# Stop Windows from switching the card off to save power
try { Set-NetAdapterPowerManagement -Name $a -AllowComputerToTurnOffDevice Disabled -NoRestart -ErrorAction Stop; "Set: Allow computer to turn off this device = Disabled" }
catch { "Skipped: power management ($($_.Exception.Message))" }

"=== REFRESH ==="
ipconfig /flushdns
Restart-NetAdapter -Name $a -Confirm:$false
for ($i = 0; $i -lt 40; $i++) { Start-Sleep -Seconds 1; if ((Get-NetAdapter -Name $a).Status -eq 'Up') { break } }
Start-Sleep -Seconds 4
ipconfig /renew $a | Select-String 'IPv4|Gateway|Default'

"=== AFTER ==="
Get-NetAdapter -Name $a | Format-Table Name, Status, LinkSpeed -AutoSize
Get-NetAdapterAdvancedProperty -Name $a | Where-Object DisplayName -match 'Speed|Energy|Green|Power|EEE|Flow' | Format-Table DisplayName, DisplayValue -AutoSize
Test-Connection 8.8.8.8 -Count 4 -ErrorAction SilentlyContinue | Format-Table Address, ResponseTime, StatusCode -AutoSize
Stop-Transcript | Out-Null
