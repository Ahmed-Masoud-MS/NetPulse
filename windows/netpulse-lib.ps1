# NetPulse shared functions - dot-sourced by server.ps1 (NetPulse service) and monitor.ps1 (background monitor).
# Measurements stay on this PC in %LOCALAPPDATA%\NetPulse, separate from the app files.
$NP_App  = Split-Path $PSScriptRoot -Parent
$NP_Web  = Join-Path $NP_App 'web'
$NP_Data = Join-Path $env:LOCALAPPDATA 'NetPulse'
if (-not (Test-Path $NP_Data)) { New-Item -ItemType Directory -Path $NP_Data -Force | Out-Null }
$NP_Root = $NP_Data

function Get-UpRoute {
    # the default route Windows really uses: adapters that are up, lowest total metric (ignores stale routes on unplugged ports)
    $up = @(Get-NetAdapter -ErrorAction SilentlyContinue | Where-Object Status -eq 'Up' | ForEach-Object Name)
    Get-NetRoute -DestinationPrefix '0.0.0.0/0' -ErrorAction SilentlyContinue | Where-Object { $up -contains $_.InterfaceAlias } |
        Sort-Object { $_.RouteMetric + $_.InterfaceMetric } | Select-Object -First 1
}

function Get-WlanBlocks {
    $out = netsh wlan show interfaces 2>$null; $blocks = New-Object System.Collections.Generic.List[hashtable]; $cur = $null
    foreach ($line in $out) {
        if ($line -match '^\s*([^:]+?)\s+:\s(.*)$') {
            $k = $matches[1].Trim(); $v = $matches[2].Trim()
            if ($k -eq 'Name') { $cur = @{}; $blocks.Add($cur) }
            if ($cur) { $cur[$k] = $v }
        }
    }
    , $blocks
}
function ConvertTo-Num($s) { $d = 0.0; if ([double]::TryParse(("$s" -replace '%', ''), [Globalization.NumberStyles]::Float, [Globalization.CultureInfo]::InvariantCulture, [ref]$d)) { $d } else { $null } }
function Get-WifiInfo([string]$ifName) {
    $b = (Get-WlanBlocks) | Where-Object { $_['Name'] -eq $ifName } | Select-Object -First 1
    if (-not $b -or $b['State'] -ne 'connected') { return $null }
    $w = [ordered]@{}
    $w.ssid = $b['SSID']; $w.profile = $b['Profile']; $w.bssid = $b['AP BSSID']; $w.band = $b['Band']; $w.ch = ConvertTo-Num $b['Channel']; $w.radio = $b['Radio type']
    $w.rx = ConvertTo-Num $b['Receive rate (Mbps)']; $w.tx = ConvertTo-Num $b['Transmit rate (Mbps)']; $w.signal = ConvertTo-Num $b['Signal']; $w.rssi = ConvertTo-Num $b['Rssi']
    $w
}

function Send-Toast([string]$title, [string]$body) {
    # Windows notification (shown under "Windows PowerShell"); clicking it opens NetPulse
    try {
        $null = [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime]
        $null = [Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime]
        $t = [Security.SecurityElement]::Escape($title); $b = [Security.SecurityElement]::Escape($body)
        $xml = New-Object Windows.Data.Xml.Dom.XmlDocument
        $xml.LoadXml("<toast activationType=`"protocol`" launch=`"http://localhost:8686/`"><visual><binding template=`"ToastGeneric`"><text>NetPulse: $t</text><text>$b</text></binding></visual></toast>")
        $toast = New-Object Windows.UI.Notifications.ToastNotification $xml
        [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\WindowsPowerShell\v1.0\powershell.exe').Show($toast)
        return $true
    } catch { return $false }
}

function Test-PendingRestart {
    (Test-Path 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\WindowsUpdate\Auto Update\RebootRequired') -or
    (Test-Path 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Component Based Servicing\RebootPending')
}

# ---------------- devices on the network ----------------
function Invoke-NetScan {
    $file = Join-Path $NP_Root 'devices.json'
    $route = Get-UpRoute; if (-not $route) { return $null }
    $alias = $route.InterfaceAlias; $gw = $route.NextHop
    $ipObj = Get-NetIPAddress -InterfaceAlias $alias -AddressFamily IPv4 -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $ipObj) { return $null }
    $myIp = $ipObj.IPAddress; $base = ($myIp -split '\.')[0..2] -join '.'

    # 1. ping every address once (in parallel) so each device answers ARP, even if it ignores pings
    $tasks = New-Object 'System.Collections.Generic.List[System.Threading.Tasks.Task]'
    foreach ($i in 1..254) { $p = New-Object System.Net.NetworkInformation.Ping; $tasks.Add($p.SendPingAsync("$base.$i", 700)) }
    try { [void][System.Threading.Tasks.Task]::WaitAll($tasks.ToArray(), 4000) } catch {}
    $alive = @{}
    for ($i = 0; $i -lt $tasks.Count; $i++) { $t = $tasks[$i]; if ($t.Status -eq 'RanToCompletion' -and $t.Result.Status -eq 'Success') { $alive["$base.$($i + 1)"] = [int]$t.Result.RoundtripTime } }
    Start-Sleep -Milliseconds 400

    # 2. read who answered (IP + MAC)
    $neigh = @(Get-NetNeighbor -InterfaceAlias $alias -AddressFamily IPv4 -ErrorAction SilentlyContinue | Where-Object {
        $_.IPAddress -like "$base.*" -and $_.IPAddress -notmatch '\.(0|255)$' -and $_.State -in 'Reachable', 'Stale', 'Delay', 'Probe', 'Permanent' -and
        $_.LinkLayerAddress -and $_.LinkLayerAddress -notmatch '^(00-00-00-00-00-00|FF-FF-FF-FF-FF-FF)$' })

    # 3. names (reverse DNS / NetBIOS), in parallel
    $nameTasks = @{}
    foreach ($n in $neigh) { try { $nameTasks[$n.IPAddress] = [System.Net.Dns]::GetHostEntryAsync($n.IPAddress) } catch {} }
    if ($nameTasks.Count) { try { [void][System.Threading.Tasks.Task]::WaitAll([System.Threading.Tasks.Task[]]@($nameTasks.Values), 3000) } catch {} }

    # 4. Wi-Fi access points we can see (to recognise extenders by their MAC)
    $aps = @{}; $ssid = $null
    foreach ($line in (netsh wlan show networks mode=bssid 2>$null)) {
        if ($line -match '^\s*SSID \d+\s*:\s*(.*)$') { $ssid = $matches[1].Trim() }
        elseif ($line -match '^\s*BSSID \d+\s*:\s*([0-9a-fA-F:]{17})') { $aps[$matches[1].ToUpper().Replace(':', '-')] = $ssid }
    }

    # 5. merge with what we knew before (keeps your names and first-seen dates)
    $known = @{}; $baseline = -not (Test-Path $file)
    if (-not $baseline) { try { $old = Get-Content $file -Raw | ConvertFrom-Json; foreach ($d in $old.devices) { $known[$d.mac] = $d } } catch {} }
    $now = (Get-Date).ToString('yyyy-MM-dd HH:mm:ss')
    $seen = @{}; $newOnes = New-Object System.Collections.Generic.List[object]
    $myMac = (Get-NetAdapter -Name $alias).MacAddress
    $entries = @($neigh | ForEach-Object { [pscustomobject]@{ ip = $_.IPAddress; mac = $_.LinkLayerAddress.ToUpper(); state = "$($_.State)" } }) + @([pscustomobject]@{ ip = $myIp; mac = $myMac.ToUpper(); state = 'Self' })
    foreach ($e in $entries) {
        if ($seen.ContainsKey($e.mac)) { continue }
        $prev = $known[$e.mac]
        $host_ = $null; $nt = $nameTasks[$e.ip]
        if ($nt -and $nt.Status -eq 'RanToCompletion' -and $nt.Result.HostName -and $nt.Result.HostName -ne $e.ip) { $host_ = ($nt.Result.HostName -split '\.')[0] }
        if ($e.state -eq 'Self') { $host_ = $env:COMPUTERNAME }
        $first2 = $e.mac.Substring(1, 1)
        $role = if ($e.state -eq 'Self') { 'This PC' } elseif ($e.ip -eq $gw) { 'Router' } elseif ($aps.ContainsKey($e.mac)) { "Wi-Fi extender / access point ($($aps[$e.mac]))" } else { $null }
        $d = [ordered]@{
            mac = $e.mac; ip = $e.ip; host = $(if ($host_) { $host_ } elseif ($prev) { $prev.host } else { $null })
            label = $(if ($prev) { $prev.label } else { $null }); role = $role
            private = ('2', '6', 'A', 'E' -contains $first2)
            online = ($e.state -ne 'Stale' -or $alive.ContainsKey($e.ip))
            rtt = $alive[$e.ip]
            firstSeen = $(if ($prev -and $prev.firstSeen) { $prev.firstSeen } else { $now })
            lastSeen = $now
        }
        if (-not $prev -and -not $baseline -and $e.state -ne 'Self') { $newOnes.Add($d) }
        $seen[$e.mac] = $d
    }
    foreach ($k in $known.Keys) { if (-not $seen.ContainsKey($k)) { $o = $known[$k]; $o.online = $false; $seen[$k] = $o } }   # remember devices that left
    $result = [ordered]@{ scannedAt = $now; subnet = "$base.0/24"; devices = [object[]]@($seen.Values) }
    [IO.File]::WriteAllText($file, (ConvertTo-Json -InputObject $result -Depth 4 -Compress), (New-Object System.Text.UTF8Encoding $false))
    $result.newDevices = [object[]]$newOnes.ToArray()
    $result
}
function Set-DeviceLabel([string]$mac, [string]$label) {
    $file = Join-Path $NP_Root 'devices.json'; if (-not (Test-Path $file)) { return $false }
    $data = Get-Content $file -Raw | ConvertFrom-Json
    $hit = $false
    foreach ($d in $data.devices) { if ($d.mac -eq $mac) { $d.label = $(if ($label) { $label } else { $null }); $hit = $true } }
    if ($hit) { [IO.File]::WriteAllText($file, (ConvertTo-Json -InputObject $data -Depth 4 -Compress), (New-Object System.Text.UTF8Encoding $false)) }
    $hit
}

# ---------------- quick fixes ----------------
function Invoke-Elevated([string]$command) {
    # runs a command as administrator: Windows shows a UAC prompt. $true = done, $false = failed, $null = cancelled by the user
    $enc = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($command))
    try { $p = Start-Process powershell.exe -Verb RunAs -WindowStyle Hidden -Wait -PassThru -ArgumentList "-NoProfile -NonInteractive -EncodedCommand $enc" -ErrorAction Stop; return ($p.ExitCode -eq 0) }
    catch { return $null }
}
function Invoke-FlushDns {
    $o = ipconfig /flushdns 2>&1 | Out-String
    if ($o -match 'Successfully') { return [ordered]@{ ok = $true; message = 'DNS cache cleared. Websites will be looked up fresh.' } }
    $r = Invoke-Elevated 'ipconfig /flushdns | Out-Null; exit $LASTEXITCODE'
    if ($null -eq $r) { return [ordered]@{ ok = $false; message = 'Cancelled. Clearing the DNS cache needs admin permission (click Yes on the Windows prompt).' } }
    [ordered]@{ ok = [bool]$r; message = $(if ($r) { 'DNS cache cleared. Websites will be looked up fresh.' } else { 'Could not clear the DNS cache.' }) }
}
function Get-DnsMode {
    $route = Get-UpRoute; if (-not $route) { return $null }
    $srv = @((Get-DnsClientServerAddress -InterfaceAlias $route.InterfaceAlias -AddressFamily IPv4 -ErrorAction SilentlyContinue).ServerAddresses)
    [ordered]@{ adapter = $route.InterfaceAlias; servers = $srv; fast = ($srv -contains '1.1.1.1' -or $srv -contains '8.8.8.8') }
}
function Set-FastDns([bool]$fast) {
    $route = Get-UpRoute; if (-not $route) { return [ordered]@{ ok = $false; message = 'No active network connection.' } }
    $a = $route.InterfaceAlias -replace "'", "''"
    $cmd = if ($fast) { "try { Set-DnsClientServerAddress -InterfaceAlias '$a' -ServerAddresses ('1.1.1.1','8.8.8.8','2606:4700:4700::1111','2001:4860:4860::8888') -ErrorAction Stop; Clear-DnsClientCache; exit 0 } catch { exit 1 }" }
           else { "try { Set-DnsClientServerAddress -InterfaceAlias '$a' -ResetServerAddresses -ErrorAction Stop; Clear-DnsClientCache; exit 0 } catch { exit 1 }" }
    $r = Invoke-Elevated $cmd
    if ($null -eq $r) { return [ordered]@{ ok = $false; message = 'Cancelled. Changing DNS needs admin permission (click Yes on the Windows prompt).' } }
    if (-not $r) { return [ordered]@{ ok = $false; message = 'Windows could not change the DNS setting.' } }
    [ordered]@{ ok = $true; message = $(if ($fast) { 'Now using fast DNS (Cloudflare 1.1.1.1 and Google 8.8.8.8) on ' + $route.InterfaceAlias + '. New websites should open faster.' } else { 'DNS is back to automatic (from your router).' }) }
}
function Measure-Dns([string]$server) {
    # looks up a made-up name so no cache can answer: measures a real, fresh lookup
    $name = "np$(Get-Random -Maximum 99999999).microsoft.com"
    $sw = [Diagnostics.Stopwatch]::StartNew()
    try { $null = Resolve-DnsName $name -Type A -Server $server -DnsOnly -QuickTimeout -ErrorAction Stop } catch { if ($_.Exception.Message -notmatch 'does not exist') { return $null } }
    [int]$sw.ElapsedMilliseconds
}
function Invoke-WifiReconnect {
    $wifiBlock = (Get-WlanBlocks) | Where-Object { $_['State'] -eq 'connected' } | Select-Object -First 1
    if (-not $wifiBlock) { return [ordered]@{ ok = $false; message = 'This PC is not connected over Wi-Fi, so there is nothing to reconnect.' } }
    $if = $wifiBlock['Name']; $wlanProfile = $wifiBlock['Profile']
    netsh wlan disconnect interface="$if" | Out-Null
    Start-Sleep -Seconds 2
    netsh wlan connect name="$wlanProfile" interface="$if" | Out-Null
    $p = New-Object System.Net.NetworkInformation.Ping
    for ($i = 0; $i -lt 20; $i++) {
        Start-Sleep -Seconds 1
        try { if ($p.Send('8.8.8.8', 1000).Status -eq 'Success') { $w = Get-WifiInfo $if
            return [ordered]@{ ok = $true; message = "Reconnected to $wlanProfile in about $($i + 3) seconds$(if ($w) { " ($($w.signal)% signal, $($w.band))" })." } } } catch {}
    }
    [ordered]@{ ok = $false; message = "Reconnect started, but the internet isn't back yet. Give it a few more seconds, or check the router." }
}

# ---------------- health check ----------------
function Get-HealthCheck {
    $res = New-Object System.Collections.Generic.List[object]
    function Add-Result($area, $name, $sev, $detail, $fix) { $res.Add([ordered]@{ area = $area; name = $name; sev = $sev; detail = $detail; fix = $fix }) }
    $pinger = New-Object System.Net.NetworkInformation.Ping
    function Get-PingSet($target, $n) {
        $t = New-Object System.Collections.Generic.List[int]; $lost = 0
        for ($i = 0; $i -lt $n; $i++) { try { $r = $pinger.Send($target, 1000); if ($r.Status -eq 'Success') { $t.Add([int]$r.RoundtripTime) } else { $lost++ } } catch { $lost++ }; Start-Sleep -Milliseconds 100 }
        $avg = if ($t.Count) { [math]::Round(($t | Measure-Object -Average).Average, 1) } else { $null }
        $jit = 0.0; for ($i = 1; $i -lt $t.Count; $i++) { $jit += [math]::Abs($t[$i] - $t[$i - 1]) }; if ($t.Count -gt 1) { $jit = [math]::Round($jit / ($t.Count - 1), 1) }
        [ordered]@{ loss = [math]::Round($lost * 100 / $n); avg = $avg; max = $(if ($t.Count) { ($t | Measure-Object -Maximum).Maximum } else { $null }); jit = $jit }
    }

    $route = Get-UpRoute
    if (-not $route) { Add-Result 'Internet' 'Connection' 'crit' 'No active network connection.' 'reconnect'; return , $res }
    $alias = $route.InterfaceAlias; $gw = $route.NextHop; $nic = Get-NetAdapter -Name $alias

    # connection type & duplicates
    $withRoute = @(Get-NetAdapter | Where-Object Status -eq 'Up' | Where-Object { Get-NetRoute -InterfaceAlias $_.Name -DestinationPrefix '0.0.0.0/0' -ErrorAction SilentlyContinue })
    if ($withRoute.Count -gt 1) { Add-Result 'Internet' 'One connection at a time' 'warn' "Both $(($withRoute | ForEach-Object Name) -join ' and ') are connected. Windows may switch between them and drop. Unplug the one you don't use." $null }
    else { Add-Result 'Internet' 'One connection at a time' 'good' "Using only $alias ($($nic.InterfaceDescription))." $null }

    $w = Get-WifiInfo $alias
    if ($w) {
        $sev = if ($w.signal -ge 70) { 'good' } elseif ($w.signal -ge 50) { 'warn' } else { 'crit' }
        Add-Result 'Internet' 'Wi-Fi signal' $sev "$($w.signal)% on $($w.band) channel $($w.ch), $($w.rx) Mbps link to $($w.ssid)$(if ($sev -ne 'good') { '. Move the adapter higher or closer to the router.' })" $(if ($sev -ne 'good') { 'reconnect' })
        if ($nic.InterfaceDescription -match 'USB') {
            $q = powercfg /query SCHEME_CURRENT 2a737441-1930-4402-8d77-b2bebba308a3 48e6b7a6-50f5-4782-a5d4-53bb8f07e226 2>$null | Select-String 'Current AC Power Setting Index:\s*0x([0-9a-f]+)'
            $on = $q -and [Convert]::ToInt32($q.Matches[0].Groups[1].Value, 16) -ne 0
            Add-Result 'Internet' 'USB Wi-Fi power saving' $(if ($on) { 'warn' } else { 'good' }) $(if ($on) { 'USB selective suspend is ON. It can make the USB Wi-Fi adapter lag and drop.' } else { 'USB selective suspend is off, so the Wi-Fi adapter stays fully awake.' }) $null
        }
    } else { Add-Result 'Internet' 'Connection type' 'good' "Cable connection ($($nic.LinkSpeed))." $null }

    $r = Get-PingSet $gw 10
    $sev = if ($r.loss -eq 0 -and $r.avg -lt 10) { 'good' } elseif ($r.loss -le 10 -and $r.avg -lt 40) { 'warn' } else { 'crit' }
    Add-Result 'Internet' 'Router' $sev $(if ($null -eq $r.avg) { "The router ($gw) is not answering." } else { "Router answers in $($r.avg) ms (worst $($r.max) ms), $($r.loss)% lost." }) $(if ($sev -ne 'good') { 'reconnect' })

    $r = Get-PingSet '8.8.8.8' 10
    if ($r.loss -eq 100) { $r = Get-PingSet '1.1.1.1' 5 }
    $sev = if ($r.loss -eq 0 -and $r.avg -lt 100 -and $r.jit -lt 20) { 'good' } elseif ($r.loss -le 10 -and $r.avg -lt 200) { 'warn' } else { 'crit' }
    Add-Result 'Internet' 'Internet' $sev $(if ($null -eq $r.avg) { 'The internet is not reachable right now.' } else { "Ping $($r.avg) ms, jitter $($r.jit) ms, $($r.loss)% lost." }) $null

    $mode = Get-DnsMode; $dnsSrv = if ($mode -and $mode.servers.Count) { $mode.servers[0] } else { $gw }
    $cur = Measure-Dns $dnsSrv; $pub = Measure-Dns '1.1.1.1'
    if ($null -eq $cur) { Add-Result 'Internet' 'DNS (website lookups)' 'crit' "Website names could not be looked up through $dnsSrv." $(if ($mode.fast) { 'flushdns' } else { 'fastdns' }) }
    elseif ($cur -lt 150 -or ($pub -and $cur -le $pub * 2)) { Add-Result 'Internet' 'DNS (website lookups)' 'good' "New websites are looked up in $cur ms$(if ($mode.fast) { ' (fast DNS)' } else { ' (through your router)' })." $null }
    else { Add-Result 'Internet' 'DNS (website lookups)' 'warn' "New websites take $cur ms to look up through your router; fast DNS takes $(if ($pub) { "$pub ms" } else { 'much less' }). Switching DNS makes new sites open faster." 'fastdns' }

    $tcp = @(Get-NetTCPConnection -ErrorAction SilentlyContinue).Count; $udp = @(Get-NetUDPEndpoint -ErrorAction SilentlyContinue).Count; $mx = [math]::Max($tcp, $udp)
    Add-Result 'This PC' 'Network connections' $(if ($mx -lt 5000) { 'good' } elseif ($mx -lt 12000) { 'warn' } else { 'crit' }) "$tcp TCP and $udp UDP open (limit about 16,000 each)." $null

    $mon = Join-Path $NP_Root 'netwatch.jsonl'
    $age = if (Test-Path $mon) { ((Get-Date) - (Get-Item $mon).LastWriteTime).TotalMinutes } else { 999 }
    Add-Result 'This PC' 'NetPulse monitor' $(if ($age -lt 5) { 'good' } else { 'crit' }) $(if ($age -lt 5) { "Running; last check $([math]::Round($age)) min ago." } else { 'The background monitor has not written data for a while.' }) $null

    $os = Get-CimInstance Win32_OperatingSystem
    $ram = [math]::Round(([double]$os.TotalVisibleMemorySize - [double]$os.FreePhysicalMemory) * 100 / [double]$os.TotalVisibleMemorySize)
    Add-Result 'This PC' 'Memory' $(if ($ram -lt 85) { 'good' } elseif ($ram -lt 93) { 'warn' } else { 'crit' }) "$ram% of memory in use$(if ($ram -ge 85) { '. Close apps you are not using.' })." $null
    $c = Get-CimInstance Win32_PerfFormattedData_Counters_ProcessorInformation -Filter "Name='_Total'" -ErrorAction SilentlyContinue
    if ($c) { $cpu = [int]$c.PercentProcessorTime; Add-Result 'This PC' 'CPU' $(if ($cpu -lt 80) { 'good' } elseif ($cpu -lt 95) { 'warn' } else { 'crit' }) "$cpu% busy right now." $null }

    $smi = 'C:\Windows\System32\nvidia-smi.exe'
    if (Test-Path $smi) { $g = & $smi --query-gpu=temperature.gpu --format=csv,noheader,nounits 2>$null | Select-Object -First 1
        if ($g) { $gt = [int]"$g".Trim(); Add-Result 'This PC' 'Graphics card temperature' $(if ($gt -lt 75) { 'good' } elseif ($gt -lt 84) { 'warn' } else { 'crit' }) "$gt $([char]0xB0)C." $null } }

    foreach ($d in (Get-CimInstance Win32_LogicalDisk -Filter 'DriveType=3')) {
        $free = [math]::Round($d.FreeSpace / 1GB); $pct = [math]::Round($d.FreeSpace * 100 / $d.Size)
        Add-Result 'This PC' "Disk $($d.DeviceID)" $(if ($free -ge 20 -and $pct -ge 10) { 'good' } elseif ($free -ge 8) { 'warn' } else { 'crit' }) "$free GB free of $([math]::Round($d.Size / 1GB)) GB ($pct%)." $null
    }
    $pd = Get-PhysicalDisk -ErrorAction SilentlyContinue | Where-Object HealthStatus -ne 'Healthy'
    Add-Result 'This PC' 'Drive health' $(if ($pd) { 'crit' } else { 'good' }) $(if ($pd) { "Windows reports a problem with: $(($pd | ForEach-Object FriendlyName) -join ', '). Back up your files." } else { 'All drives report healthy.' }) $null

    $boot = $os.LastBootUpTime; $days = [math]::Round(((Get-Date) - $boot).TotalDays, 1)
    if (Test-PendingRestart) { Add-Result 'This PC' 'Windows Update' 'warn' "An update is waiting for a restart (last restart $days days ago). Restart when convenient." $null }
    else { Add-Result 'This PC' 'Windows Update' 'good' "No restart pending. Last restart $days days ago." $null }
    , $res
}
