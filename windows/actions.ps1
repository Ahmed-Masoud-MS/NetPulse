# NetPulse - runs ONE quick fix or deep dive from the fixed list in actions-lib.ps1, in its own background process,
# and writes the result to jobs\<job>.json for the Tools page. Steps that need admin show a Windows prompt first.
param([Parameter(Mandatory)][ValidatePattern('^[a-z-]{3,20}$')][string]$Id, [Parameter(Mandatory)][ValidatePattern('^[0-9a-f]{32}$')][string]$Job)
. (Join-Path $PSScriptRoot 'netpulse-lib.ps1')
. (Join-Path $PSScriptRoot 'usage-lib.ps1')
. (Join-Path $PSScriptRoot 'actions-lib.ps1')
$jobs = Join-Path $NP_Data 'jobs'; $file = Join-Path $jobs "$Job.json"
$def = $NP_Actions | Where-Object { $_.id -eq $Id } | Select-Object -First 1
if (-not $def) { exit 1 }

function Save-Job($o) { [IO.File]::WriteAllText("$file.tmp", (ConvertTo-Json -InputObject $o -Depth 5 -Compress), (New-Object System.Text.UTF8Encoding $false)); Move-Item "$file.tmp" $file -Force }
function New-Row($label, $value, $detail, $sev, $share) { [ordered]@{ label = "$label"; value = "$value"; detail = "$detail"; sev = $(if ($sev) { $sev } else { 'info' }); share = $share } }
function New-Result([bool]$ok, [string]$message, $rows, $next) { [ordered]@{ state = 'done'; id = $Id; title = $def.title; ok = $ok; message = $message; rows = [object[]]@($rows | Where-Object { $_ }); next = $next; t = (Get-Date).ToString('yyyy-MM-ddTHH:mm:ss') } }
function Format-Size([double]$b) { if ($b -ge 1e9) { '{0:N1} GB' -f ($b / 1e9) } elseif ($b -ge 1e6) { '{0:N0} MB' -f ($b / 1e6) } else { '{0:N0} KB' -f ($b / 1e3) } }
function Get-FolderSize([string]$p) { if (-not (Test-Path -LiteralPath $p)) { return 0 }; $m = Get-ChildItem -LiteralPath $p -Recurse -Force -File -ErrorAction SilentlyContinue | Measure-Object Length -Sum; [double]$m.Sum }
function Invoke-Admin([string]$body) {
    # runs $body as administrator (Windows asks first) and brings back what it printed
    $out = Join-Path $jobs "$Job.txt"
    $cmd = "`$ErrorActionPreference='Continue'; `$ok=`$true; try { `$r = & { $body } 2>&1 | Out-String -Width 300 } catch { `$ok=`$false; `$r=`$_.Exception.Message }; [IO.File]::WriteAllText('$($out -replace "'", "''")', `$r); if (`$ok) { exit 0 } else { exit 1 }"
    $r = Invoke-Elevated $cmd
    $txt = ''; if (Test-Path $out) { $txt = ([IO.File]::ReadAllText($out)) -replace "`0", ''; Remove-Item $out -Force -ErrorAction SilentlyContinue }
    [ordered]@{ ok = ($r -eq $true); cancelled = ($null -eq $r); text = $txt.Trim() }
}
function Complete-Admin($r, [string]$good, [string]$bad, $next) {
    if ($r.cancelled) { return New-Result $false 'Cancelled. This one needs admin permission: click Yes on the Windows prompt.' }
    if ($r.ok) { return New-Result $true $good $null $next }
    $why = ($r.text -split "`r?`n" | Where-Object { $_.Trim() } | Select-Object -First 1)
    New-Result $false ("$bad$(if ($why) { " Windows said: $why" })")
}
function Get-LiveAlias { $r = Get-UpRoute; if ($r) { $r.InterfaceAlias } }
$TempRoot = [IO.Path]::GetFullPath($env:TEMP).TrimEnd('\')
function Get-OldTemp { $cut = (Get-Date).AddDays(-3); Get-ChildItem -LiteralPath $TempRoot -Recurse -Force -File -ErrorAction SilentlyContinue | Where-Object { $_.LastWriteTime -lt $cut -and $_.CreationTime -lt $cut -and -not ($_.Attributes -band [IO.FileAttributes]::ReparsePoint) } }

$actions = @{
    # ---------------- internet
    'reconnect' = { $r = Invoke-WifiReconnect; New-Result $r.ok $r.message }
    'flushdns'  = { $r = Invoke-FlushDns; New-Result $r.ok $r.message }
    'fastdns'   = { $r = Set-FastDns $true; New-Result $r.ok $r.message }
    'autodns'   = { $r = Set-FastDns $false; New-Result $r.ok $r.message }
    'renewip'   = {
        $a = Get-LiveAlias; if (-not $a) { return New-Result $false 'No active network connection to renew.' }
        $q = $a -replace '"', ''
        $r = Invoke-Admin "ipconfig /release `"$q`" | Out-Null; Start-Sleep 1; ipconfig /renew `"$q`" | Out-Null; if (`$LASTEXITCODE) { throw 'the router did not hand out an address' }"
        Start-Sleep -Seconds 2
        $ip = (Get-NetIPAddress -InterfaceAlias $a -AddressFamily IPv4 -ErrorAction SilentlyContinue | Select-Object -First 1).IPAddress
        Complete-Admin $r "Done. This PC's address is $ip." 'The address could not be renewed.'
    }
    'adapterreset' = {
        $a = Get-LiveAlias; if (-not $a) { $a = (Get-NetAdapter -Physical -ErrorAction SilentlyContinue | Where-Object Status -ne 'Disabled' | Select-Object -First 1).Name }
        if (-not $a) { return New-Result $false 'No network adapter found.' }
        $r = Invoke-Admin "Restart-NetAdapter -Name '$($a -replace "'", "''")' -Confirm:`$false -ErrorAction Stop"
        if ($r.ok) { $p = New-Object System.Net.NetworkInformation.Ping; for ($i = 0; $i -lt 25; $i++) { Start-Sleep 1; try { if ($p.Send('1.1.1.1', 1000).Status -eq 'Success') { return New-Result $true "$a restarted. Back online after about $($i + 1) seconds." } } catch {} }
            return New-Result $false "$a restarted, but the internet is not back yet. Give it a moment, then check the router." }
        Complete-Admin $r '' 'The adapter could not be restarted.'
    }
    'moreports' = {
        $r = Invoke-Admin "foreach (`$v in 'ipv4','ipv6') { foreach (`$p in 'tcp','udp') { netsh int `$v set dynamicport `$p start=20000 num=45535 | Out-Null } }"
        if ($r.ok -and (Get-PortCount 'udp') -lt 30000) { return New-Result $false 'Windows did not accept the new port range.' }
        Complete-Admin $r 'Done. Apps can now use 45,535 ports instead of 16,384, so "ports ran out" errors should stop. No restart needed.' 'The port range could not be changed.'
    }
    'defaultports' = { Complete-Admin (Invoke-Admin "foreach (`$v in 'ipv4','ipv6') { foreach (`$p in 'tcp','udp') { netsh int `$v set dynamicport `$p start=49152 num=16384 | Out-Null } }") 'Back to the standard Windows port range (16,384).' 'The port range could not be changed.' }
    'usbawake' = { foreach ($m in '/setacvalueindex', '/setdcvalueindex') { powercfg $m SCHEME_CURRENT $NP_UsbSub $NP_UsbSet 0 2>&1 | Out-Null }; powercfg /setactive SCHEME_CURRENT 2>&1 | Out-Null
        if (Get-UsbSleepOn) { New-Result $false 'Windows did not accept the change. Your power plan may be managed by your company.' } else { New-Result $true 'Done. USB devices, including USB Wi-Fi adapters, now stay awake.' } }
    'usbsleep' = { foreach ($m in '/setacvalueindex', '/setdcvalueindex') { powercfg $m SCHEME_CURRENT $NP_UsbSub $NP_UsbSet 1 2>&1 | Out-Null }; powercfg /setactive SCHEME_CURRENT 2>&1 | Out-Null
        New-Result (Get-UsbSleepOn) 'USB power saving is back to the Windows default. If a USB Wi-Fi adapter starts lagging, turn this fix on again.' }
    'netreset' = { Complete-Admin (Invoke-Admin 'netsh winsock reset | Out-Null; netsh int ip reset | Out-Null; ipconfig /flushdns | Out-Null') 'Network settings were reset. Restart the PC to finish.' 'The network settings could not be reset.' }

    # ---------------- windows
    'explorer' = {
        $s = (Get-Process -Id $PID).SessionId
        Get-Process explorer -ErrorAction SilentlyContinue | Where-Object SessionId -eq $s | Stop-Process -Force
        Start-Sleep -Seconds 2
        if (-not (Get-Process explorer -ErrorAction SilentlyContinue | Where-Object SessionId -eq $s)) { Start-Process explorer.exe }
        New-Result $true 'The taskbar, Start menu and File Explorer were restarted.'
    }
    'audio'   = { Complete-Admin (Invoke-Admin 'Restart-Service AudioEndpointBuilder -Force -ErrorAction Stop; Start-Service Audiosrv -ErrorAction Stop') 'Sound was restarted. If you still hear nothing, check the selected speaker in the taskbar.' 'The sound service could not be restarted.' }
    'printer' = { Complete-Admin (Invoke-Admin 'Stop-Service Spooler -Force -ErrorAction Stop; Remove-Item "$env:windir\System32\spool\PRINTERS\*" -Force -ErrorAction SilentlyContinue; Start-Service Spooler -ErrorAction Stop') 'The print queue is empty and printing was restarted. Print your document again.' 'The print queue could not be cleared.' }
    'clock'   = { Complete-Admin (Invoke-Admin 'Start-Service w32time -ErrorAction Stop; w32tm /resync /force | Out-Null; if ($LASTEXITCODE) { throw "no time server answered" }') "The clock was synced: $(Get-Date -Format 'h:mm:ss tt')." 'The clock could not be synced.' }
    'onedrive' = {
        $exe = @("$env:ProgramFiles\Microsoft OneDrive\OneDrive.exe", "$env:LOCALAPPDATA\Microsoft\OneDrive\OneDrive.exe", "${env:ProgramFiles(x86)}\Microsoft OneDrive\OneDrive.exe") | Where-Object { Test-Path $_ } | Select-Object -First 1
        if (-not $exe) { return New-Result $false 'OneDrive was not found on this PC.' }
        Start-Process $exe '/shutdown' -Wait -ErrorAction SilentlyContinue; Start-Sleep -Seconds 4; Start-Process $exe '/background'; Start-Sleep -Seconds 4
        $up = [bool](Get-Process OneDrive -ErrorAction SilentlyContinue)
        New-Result $up $(if ($up) { 'OneDrive was restarted and is checking your files again.' } else { 'OneDrive was closed but did not start again. Open it from the Start menu.' })
    }
    'teamscache' = {
        $c = Join-Path $env:LOCALAPPDATA 'Packages\MSTeams_8wekyb3d8bbwe\LocalCache\Microsoft\MSTeams'
        if (-not (Test-Path $c)) { return New-Result $false 'The new Teams app was not found on this PC.' }
        $before = Get-FolderSize $c; $was = [bool](Get-Process ms-teams -ErrorAction SilentlyContinue)
        Get-Process ms-teams -ErrorAction SilentlyContinue | Stop-Process -Force; Start-Sleep -Seconds 3
        Get-ChildItem -LiteralPath $c -Force | Where-Object Name -ne 'Backgrounds' | Remove-Item -Recurse -Force -ErrorAction SilentlyContinue      # keeps your own backgrounds
        $freed = [math]::Max(0, $before - (Get-FolderSize $c))
        if ($was) { Start-Process 'explorer.exe' 'shell:AppsFolder\MSTeams_8wekyb3d8bbwe!MSTeams' }
        New-Result $true "Teams cache cleared ($(Format-Size $freed)).$(if ($was) { ' Teams is opening again; the first start is slower than usual.' })"
    }
    'temppreview' = {
        $m = Get-OldTemp | Measure-Object Length -Sum
        if (-not $m.Count -or $m.Sum -lt 1MB) { return New-Result $true 'Nothing worth cleaning: there are almost no old temporary files.' }
        New-Result $true "$('{0:N0}' -f $m.Count) temporary files older than 3 days take up $(Format-Size $m.Sum). Files in use are skipped." $null ([ordered]@{ id = 'tempclean'; label = "Delete $(Format-Size $m.Sum)" })
    }
    'tempclean' = {
        $freed = 0.0; $n = 0
        foreach ($f in @(Get-OldTemp)) {
            if (-not $f.FullName.StartsWith($TempRoot + '\', [StringComparison]::OrdinalIgnoreCase)) { continue }
            $len = $f.Length; try { [IO.File]::Delete($f.FullName); $freed += $len; $n++ } catch {}
        }
        New-Result $true "Deleted $('{0:N0}' -f $n) old temporary files and freed $(Format-Size $freed)."
    }
    'wupdate' = {
        if (Test-PendingRestart) { return New-Result $false 'An update is already waiting for a restart. Restart the PC first; that usually fixes it.' $null ([ordered]@{ id = 'open-update'; label = 'Open Windows Update' }) }
        $r = Invoke-Admin 'Stop-Service wuauserv,bits -Force -ErrorAction Stop; $d="$env:windir\SoftwareDistribution"; Remove-Item "$d.netpulse-old" -Recurse -Force -ErrorAction SilentlyContinue; try { Rename-Item $d "SoftwareDistribution.netpulse-old" -ErrorAction Stop } finally { Start-Service bits,wuauserv -ErrorAction SilentlyContinue }'
        Complete-Admin $r 'Windows Update was repaired. Open it and press "Check for updates".' 'Windows Update could not be repaired.' ([ordered]@{ id = 'open-update'; label = 'Open Windows Update' })
    }
    'sysrepair' = {
        if (Test-PendingRestart) { return New-Result $false 'Windows is waiting for a restart. Restart first, then run this again.' }
        $r = Invoke-Admin 'DISM.exe /Online /Cleanup-Image /RestoreHealth | Out-Null; "DISM=$LASTEXITCODE"; sfc.exe /scannow | Out-Null; "SFC=$LASTEXITCODE"; $l = Get-Content "$env:windir\Logs\CBS\CBS.log" -Tail 4000 -ErrorAction SilentlyContinue; "CANNOT=" + @($l | Select-String "Cannot repair member file").Count'
        if (-not $r.ok) { return Complete-Admin $r '' 'The repair could not run.' }
        $dism = $r.text -match 'DISM=0'; $cant = if ($r.text -match 'CANNOT=(\d+)') { [int]$matches[1] } else { 0 }
        if ($dism -and -not $cant) { New-Result $true 'System files were checked and repaired where needed. Restart when convenient.' }
        else { New-Result $false "The repair finished with problems$(if ($cant) { " ($cant files could not be repaired)" }). Restart and run it once more." }
    }

    # ---------------- deep dives (read only)
    'hogs' = {
        Initialize-UsageApi; $now = [DateTimeOffset]::Now; $sum = @{}
        foreach ($p in (Get-NetProfiles | Where-Object { "$($_.GetNetworkConnectivityLevel())" -ne 'None' })) { foreach ($x in (Get-UsageApps $p $now.AddHours(-1) $now)) { $k = ConvertTo-AppKey $x.AttributionId; if (-not $sum[$k]) { $sum[$k] = @(0.0, 0.0) }; $sum[$k] = @(($sum[$k][0] + $x.BytesReceived), ($sum[$k][1] + $x.BytesSent)) } }
        $top = @($sum.GetEnumerator() | Sort-Object { $_.Value[0] + $_.Value[1] } -Descending | Where-Object { $_.Value[0] + $_.Value[1] -gt 1e5 } | Select-Object -First 10)
        if (-not $top) { return New-Result $true 'Almost nothing used the internet in the last hour.' }
        $tot = ($sum.Values | ForEach-Object { $_[0] + $_[1] } | Measure-Object -Sum).Sum
        $rows = foreach ($t in $top) { $b = $t.Value[0] + $t.Value[1]; $r = New-Row $t.Key (Format-Size $b) "$(Format-Size $t.Value[0]) down, $(Format-Size $t.Value[1]) up" 'info' ([math]::Round($b * 100 / $tot)); $r.app = $true; $r }
        New-Result $true "$(Format-Size $tot) used in the last hour." $rows
    }
    'slow' = {
        $cores = [math]::Max(1, [Environment]::ProcessorCount); $a = @{}; foreach ($p in Get-Process) { if ($p.TotalProcessorTime) { $a[$p.Id] = $p.TotalProcessorTime.TotalMilliseconds } }
        $sw = [Diagnostics.Stopwatch]::StartNew(); Start-Sleep -Seconds 4; $ms = $sw.ElapsedMilliseconds * $cores; $cpu = @{}; $mem = @{}
        foreach ($p in Get-Process) { $mem[$p.ProcessName] = [double]$mem[$p.ProcessName] + $p.WorkingSet64; if ($a.ContainsKey($p.Id) -and $p.TotalProcessorTime) { $cpu[$p.ProcessName] = [double]$cpu[$p.ProcessName] + ($p.TotalProcessorTime.TotalMilliseconds - $a[$p.Id]) * 100 / $ms } }
        $os = Get-CimInstance Win32_OperatingSystem; $ram = [math]::Round(100 - [double]$os.FreePhysicalMemory * 100 / $os.TotalVisibleMemorySize)
        $all = Get-CimInstance Win32_PerfFormattedData_PerfOS_Processor -Filter "Name='_Total'"; $busy = [int]$all.PercentProcessorTime
        $dsk = Get-CimInstance Win32_PerfFormattedData_PerfDisk_PhysicalDisk -Filter "Name='_Total'"; $idle = [int]$dsk.PercentIdleTime; $diskBusy = [math]::Max(0, [math]::Min(100, 100 - $idle))
        $rows = @(
            New-Row 'Processor' "$busy%" 'in use right now' $(if ($busy -ge 90) { 'crit' } elseif ($busy -ge 70) { 'warn' } else { 'good' })
            New-Row 'Memory' "$ram%" 'in use right now' $(if ($ram -ge 92) { 'crit' } elseif ($ram -ge 85) { 'warn' } else { 'good' })
            New-Row 'Disk' "$diskBusy%" 'busy right now' $(if ($diskBusy -ge 90) { 'crit' } elseif ($diskBusy -ge 70) { 'warn' } else { 'good' })
        )
        foreach ($e in ($cpu.GetEnumerator() | Where-Object { $_.Value -ge 1 } | Sort-Object Value -Descending | Select-Object -First 4)) { $r = New-Row $e.Key ('{0:N0}% CPU' -f $e.Value) 'processor' 'info'; $r.app = $true; $rows += $r }
        foreach ($e in ($mem.GetEnumerator() | Sort-Object Value -Descending | Select-Object -First 4)) { $r = New-Row $e.Key (Format-Size $e.Value) 'memory' 'info'; $r.app = $true; $rows += $r }
        $up = ((Get-Date) - $os.LastBootUpTime).TotalDays
        $msg = if ($busy -ge 80) { 'The processor is the bottleneck.' } elseif ($ram -ge 88) { 'Memory is nearly full, which makes everything slower.' } elseif ($diskBusy -ge 85) { 'The disk is the bottleneck.' } else { 'Nothing is overloaded at the moment.' }
        if ($up -gt 7) { $msg += " The PC has been on for $([math]::Round($up)) days; a restart often helps." }
        New-Result $true $msg $rows
    }
    'route' = {
        $gw = (Get-UpRoute).NextHop; $pinger = New-Object System.Net.NetworkInformation.Ping; $buf = New-Object byte[] 32; $rows = @(); $prev = 0.0; $worst = $null; $silent = 0
        for ($ttl = 1; $ttl -le 18; $ttl++) {
            $o = New-Object System.Net.NetworkInformation.PingOptions $ttl, $true; $t = @(); $addr = $null; $reached = $false
            for ($i = 0; $i -lt 3; $i++) { $sw = [Diagnostics.Stopwatch]::StartNew(); try { $r = $pinger.Send('1.1.1.1', 900, $buf, $o); if ("$($r.Status)" -in 'TtlExpired', 'Success') { $t += $sw.Elapsed.TotalMilliseconds; $addr = "$($r.Address)"; $reached = "$($r.Status)" -eq 'Success' } } catch {} }
            if (-not $t) { $silent++; if ($silent -ge 4) { break }; continue }
            $silent = 0; $ms = [math]::Round(($t | Measure-Object -Minimum).Minimum, 1)
            $private = $addr -match '^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)'
            $where = if ($addr -eq $gw) { 'Your router' } elseif ($reached) { 'Destination (Cloudflare)' } elseif ($private -or $rows.Count -le 2) { 'Your internet provider' } else { 'Wider internet' }
            $add = [math]::Max(0, $ms - $prev); if (-not $worst -or $add -gt $worst.add) { $worst = @{ add = $add; where = $where } }
            $rows += New-Row "$ttl. $where" "$ms ms" "$addr, adds $([math]::Round($add)) ms" $(if ($add -ge 60) { 'crit' } elseif ($add -ge 25) { 'warn' } else { 'good' }); $prev = [math]::Max($prev, $ms)
            if ($reached) { break }
        }
        if (-not $rows) { return New-Result $false 'No answer from any hop. The internet may be down.' }
        New-Result $true "Most of the delay ($([math]::Round($worst.add)) ms) is added at: $($worst.where)." $rows
    }
    'wifichan' = {
        $me = Get-WifiInfo (Get-LiveAlias); if (-not $me) { return New-Result $false 'This PC is not on Wi-Fi.' }
        $nets = @(); $ssid = ''; $sig = 0
        foreach ($l in (netsh wlan show networks mode=bssid 2>$null)) {
            if ($l -match '^\s*SSID \d+\s*:\s*(.*)$') { $ssid = $matches[1].Trim() } elseif ($l -match '^\s*Signal\s*:\s*(\d+)%') { $sig = [int]$matches[1] }
            elseif ($l -match '^\s*Channel\s*:\s*(\d+)') { $nets += [pscustomobject]@{ ssid = $(if ($ssid) { $ssid } else { '(hidden network)' }); sig = $sig; ch = [int]$matches[1] } }
        }
        if (-not $nets) { return New-Result $false 'Windows did not share the list of nearby networks. Turn on Location in Windows settings, then try again.' }
        # 5 GHz routers use blocks of 4 channels; 2.4 GHz channels overlap with 2 neighbours either side
        $blocks = @{ '36-48' = 36..48; '52-64' = 52..64; '100-112' = 100..112; '116-128' = 116..128; '132-144' = 132..144; '149-161' = 149..161 }
        $is5 = $me.ch -gt 14; $others = @($nets | Where-Object { $_.ssid -ne $me.ssid -and (($_.ch -gt 14) -eq $is5) })
        if ($is5) { $mine = ($blocks.GetEnumerator() | Where-Object { $_.Value -contains [int]$me.ch } | Select-Object -First 1).Key; $near = @($others | Where-Object { $blocks[$mine] -contains $_.ch })
            $best = @('149-161', '36-48', '52-64', '100-112') | ForEach-Object { $b = $_; [pscustomobject]@{ n = $b; load = ($others | Where-Object { $blocks[$b] -contains $_.ch } | Measure-Object sig -Sum).Sum } } | Sort-Object { [int]$_.load } | Select-Object -First 1; $bestName = ($best.n -split '-')[0]; $same = $best.n -eq $mine }
        else { $near = @($others | Where-Object { [math]::Abs($_.ch - $me.ch) -le 3 })
            $best = 1, 6, 11 | ForEach-Object { $c = $_; [pscustomobject]@{ n = $c; load = ($others | Where-Object { [math]::Abs($_.ch - $c) -le 3 } | Measure-Object sig -Sum).Sum } } | Sort-Object { [int]$_.load } | Select-Object -First 1; $bestName = $best.n; $same = [math]::Abs($best.n - $me.ch) -le 1 }
        $rows = @(New-Row "Your network ($($me.ssid))" "channel $($me.ch)" "$($me.signal)% signal, $($me.band)" 'good')
        foreach ($n in ($near | Sort-Object sig -Descending | Select-Object -First 8)) { $rows += New-Row $n.ssid "channel $($n.ch)" "$($n.sig)% signal, shares your channel space" $(if ($n.sig -ge 50) { 'warn' } else { 'info' }) }
        $strong = @($near | Where-Object sig -ge 50).Count
        $msg = if (-not @($nets | Where-Object { $_.ssid -ne $me.ssid }).Count) { 'Windows is only showing your own network right now, so neighbours cannot be judged. Click the Wi-Fi icon in the taskbar, wait 5 seconds, then scan again.' } elseif (-not $near) { 'Your channel is clear. Nobody nearby is sharing it.' } elseif ($same) { "$($near.Count) nearby network(s) share your channel space, but you are already on the quietest option." } else { "$($near.Count) nearby network(s) share your channel space$(if ($strong) { ", $strong of them strong" }). In your router's Wi-Fi settings, try channel $bestName if it is offered." }
        New-Result $true $msg $rows
    }
    'ports' = {
        $by = @{}; foreach ($c in (Get-NetTCPConnection -ErrorAction SilentlyContinue)) { $by[[int]$c.OwningProcess] = [int]$by[[int]$c.OwningProcess] + 1 }; foreach ($c in (Get-NetUDPEndpoint -ErrorAction SilentlyContinue)) { $by[[int]$c.OwningProcess] = [int]$by[[int]$c.OwningProcess] + 1 }
        $names = @{}; foreach ($p in Get-Process) { $names[$p.Id] = $p.ProcessName }; $sum = @{}; foreach ($k in $by.Keys) { $n = if ($k -eq 0) { 'Closed, waiting to be released' } elseif ($names[$k]) { $names[$k] } else { 'Windows' }; $sum[$n] = [int]$sum[$n] + $by[$k] }
        $tot = ($sum.Values | Measure-Object -Sum).Sum; $lim = Get-PortCount 'udp'
        $err = @(Get-WinEvent -FilterHashtable @{ LogName = 'System'; ProviderName = 'Tcpip'; Id = 4231, 4266; StartTime = (Get-Date).AddDays(-7) } -ErrorAction SilentlyContinue)
        $rows = @($sum.GetEnumerator() | Sort-Object Value -Descending | Select-Object -First 8 | ForEach-Object { $r = New-Row $_.Key $_.Value 'connections' $(if ($_.Value -gt 4000) { 'crit' } elseif ($_.Value -gt 1500) { 'warn' } else { 'info' }) ([math]::Round($_.Value * 100 / $tot)); $r.app = $true; $r })
        $next = if ($err.Count -and $lim -lt 30000) { [ordered]@{ id = 'moreports'; label = 'Give apps more ports' } }
        New-Result $true "$('{0:N0}' -f $tot) connections open now; the limit is $('{0:N0}' -f $lim) per type. $(if ($err.Count) { "Windows ran out of ports $($err.Count) time(s) in the last 7 days, most recently $($err[0].TimeCreated.ToString('MMM d, h:mm tt', [Globalization.CultureInfo]::InvariantCulture))." } else { 'No "ports ran out" errors in the last 7 days.' })" $rows $next
    }
    'space' = {
        $rb = 0.0; try { $sh = New-Object -ComObject Shell.Application; foreach ($i in $sh.Namespace(10).Items()) { $rb += [double]$i.ExtendedProperty('Size') } } catch {}
        $dl = try { (New-Object -ComObject Shell.Application).Namespace('shell:Downloads').Self.Path } catch { Join-Path $env:USERPROFILE 'Downloads' }
        $list = @(
            @('Downloads folder', (Get-FolderSize $dl), 'Yours to sort through'), @('Recycle Bin', $rb, 'Empty it to free this space'), @('Temporary files', (Get-FolderSize $env:TEMP), 'Use "Clean temporary files"')
            @('Windows Update downloads', (Get-FolderSize "$env:windir\SoftwareDistribution\Download"), 'Cleaned by Windows over time'), @('Teams cache', (Get-FolderSize "$env:LOCALAPPDATA\Packages\MSTeams_8wekyb3d8bbwe\LocalCache"), 'Use "Clear Teams cache"')
            @('Edge cache', (Get-FolderSize "$env:LOCALAPPDATA\Microsoft\Edge\User Data\Default\Cache"), 'Clear it in Edge settings'), @('Chrome cache', (Get-FolderSize "$env:LOCALAPPDATA\Google\Chrome\User Data\Default\Cache"), 'Clear it in Chrome settings')
            , @('Old Windows version', (Get-FolderSize "$env:SystemDrive\Windows.old"), 'Remove it in Storage settings')
        ) | Where-Object { $_[1] -gt 50MB } | Sort-Object { $_[1] } -Descending
        $mx = if ($list) { @($list)[0][1] } else { 1 }
        $rows = @(foreach ($l in $list) { New-Row $l[0] (Format-Size $l[1]) $l[2] $(if ($l[1] -gt 20GB) { 'warn' } else { 'info' }) ([math]::Round($l[1] * 100 / $mx)) })
        $d = Get-CimInstance Win32_LogicalDisk -Filter "DeviceID='$env:SystemDrive'"
        New-Result $true "$env:SystemDrive has $(Format-Size $d.FreeSpace) free of $(Format-Size $d.Size)." $rows ([ordered]@{ id = 'open-storage'; label = 'Open Storage settings' })
    }
    'errors' = {
        $since = (Get-Date).AddDays(-7); $inv = [Globalization.CultureInfo]::InvariantCulture; $rows = @()
        $app = @(Get-WinEvent -FilterHashtable @{ LogName = 'Application'; Id = 1000, 1002; StartTime = $since } -ErrorAction SilentlyContinue | Where-Object { $_.ProviderName -in 'Application Error', 'Application Hang' })
        foreach ($g in ($app | Group-Object { "$($_.Properties[0].Value)|$($_.Id)" } | Sort-Object Count -Descending | Select-Object -First 8)) { $n, $i = $g.Name -split '\|'; $r = New-Row ($n -replace '\.exe$', '') "$($g.Count)x" "$(if ($i -eq '1002') { 'stopped responding' } else { 'crashed' }), last $($g.Group[0].TimeCreated.ToString('MMM d, h:mm tt', $inv))" $(if ($g.Count -ge 5) { 'crit' } else { 'warn' }); $r.app = $true; $rows += $r }
        $sys = @(@(41, 'Microsoft-Windows-Kernel-Power', 'PC shut down without warning'), @(1001, 'Microsoft-Windows-WER-SystemErrorReporting', 'Blue screen'), @(7, 'disk', 'Disk read error'), @(153, 'disk', 'Disk slow to answer'), @(@(4231, 4266), 'Tcpip', 'Ran out of network ports'))
        foreach ($s in $sys) { $e = @(Get-WinEvent -FilterHashtable @{ LogName = 'System'; ProviderName = $s[1]; Id = $s[0]; StartTime = $since } -ErrorAction SilentlyContinue); if ($e.Count) { $rows += New-Row $s[2] "$($e.Count)x" "last $($e[0].TimeCreated.ToString('MMM d, h:mm tt', $inv))" 'crit' } }
        New-Result $true $(if ($rows) { "$(@($rows).Count) thing(s) worth knowing from the last 7 days." } else { 'No crashes, freezes or serious errors in the last 7 days.' }) $rows
    }
    'startup' = {
        $off = @{}; foreach ($k in 'HKCU', 'HKLM') { foreach ($s in 'Run', 'Run32', 'StartupFolder') { $p = "${k}:\Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\$s"; if (Test-Path $p) { $i = Get-Item $p; foreach ($n in $i.GetValueNames()) { $v = $i.GetValue($n); if ($v -is [byte[]] -and $v.Count -and ($v[0] -band 1)) { $off[($n -replace '\.lnk$', '')] = $true } } } } }
        $items = @(Get-CimInstance Win32_StartupCommand -ErrorAction SilentlyContinue | Where-Object { $_.User -notmatch 'SERVICE|\.DEFAULT' } | ForEach-Object { $_.Name -replace '\.lnk$', '' } | Sort-Object -Unique)
        $on = @($items | Where-Object { -not $off[$_] })
        $rows = @($on | ForEach-Object { New-Row $_ 'On' 'starts when you sign in' 'info' }) + @($items | Where-Object { $off[$_] } | ForEach-Object { New-Row $_ 'Off' 'switched off' 'good' })
        New-Result $true "$($on.Count) apps start with Windows$(if ($on.Count -gt 10) { '. Switching off the ones you do not need makes sign-in faster' })." $rows ([ordered]@{ id = 'open-startup'; label = 'Choose startup apps' })
    }
    'open-startup' = { Start-Process 'ms-settings:startupapps'; New-Result $true 'Opened Startup apps in Windows settings.' }
    'open-storage' = { Start-Process 'ms-settings:storagesense'; New-Result $true 'Opened Storage in Windows settings.' }
    'open-update'  = { Start-Process 'ms-settings:windowsupdate'; New-Result $true 'Opened Windows Update.' }
}

try { $res = & $actions[$Id] | Select-Object -Last 1; if (-not $res) { $res = New-Result $false 'Nothing came back from this check.' } }
catch { $res = New-Result $false "Something went wrong: $($_.Exception.Message)"; Add-Content (Join-Path $NP_Data 'errors.log') "$(Get-Date -Format s) action $Id line $($_.InvocationInfo.ScriptLineNumber): $_" }
Save-Job $res
if ($NP_Actions | Where-Object { $_.id -eq $Id -and $_.group -ne 'Deep dives' -and $_.id -notlike 'open-*' -and $_.id -ne 'temppreview' }) { Add-Content (Join-Path $NP_Data 'events.log') "$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')  QUICK FIX         $($def.title): $($res.message)" }
