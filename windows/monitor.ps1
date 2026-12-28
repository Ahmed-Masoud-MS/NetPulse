# NetPulse monitor - started every 2 minutes by the "NetPulse monitor" scheduled task; how often it really
# measures is your setting on the Data page (config.json).
# Each run:
#   1. ~100 s of 1-per-second pings to the router and the internet (no speed test, almost no traffic)
#      -> catches every drop, how long it lasted, and whether the router or the provider was at fault.
#      During the same window: CPU load, CPU speed (throttling) and bandwidth are sampled every 5 s.
#   2. Now and then: a short speed check (one download, max 15 MB and 5 s).
#   3. Snapshot: connections per app, data used, DNS, link, remote session, RAM, top apps, GPU/board temperature.
# Writes one JSON line to netwatch.jsonl and rebuilds data.json for the app.
param([int]$PingSeconds = 100)
. (Join-Path $PSScriptRoot 'netpulse-lib.ps1')      # shared: paths, Send-Toast, Invoke-NetScan, Test-PendingRestart, ...
$dir   = $NP_Data
. (Join-Path $PSScriptRoot 'usage-lib.ps1')        # settings + data usage
$jsonl = Join-Path $dir 'netwatch.jsonl'
$state = Join-Path $dir 'state.json'

# ---------- your collection settings (Data page) ----------
$cfg = Get-NpConfig
if (-not $PSBoundParameters.ContainsKey('PingSeconds')) {
    if (Test-NpPaused $cfg) { exit 0 }
    $us = $null; $uf = Join-Path $dir 'usage-state.json'; if (Test-Path $uf) { try { $us = [datetime]((Get-Content $uf -Raw | ConvertFrom-Json).last) } catch {} }
    if (-not $us -or ((Get-Date) - $us).TotalMinutes -ge ($cfg.usageEvery - 1)) {
        Start-Process "$env:SystemRoot\System32\conhost.exe" -ArgumentList "--headless powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$(Join-Path $PSScriptRoot 'usage-sync.ps1')`"" -WindowStyle Hidden
    }
    if ($cfg.interval -gt 2 -and (Test-Path $state)) { try { if (((Get-Date) - [datetime]((Get-Content $state -Raw | ConvertFrom-Json).time)).TotalMinutes -lt ($cfg.interval - 2)) { exit 0 } } catch {} }
}

# the default route Windows really uses: only adapters that are up, lowest total metric (ignores stale routes on unplugged ports)
$upNames = @(Get-NetAdapter -ErrorAction SilentlyContinue | Where-Object Status -eq 'Up' | ForEach-Object Name)
$route = Get-NetRoute -DestinationPrefix '0.0.0.0/0' -ErrorAction SilentlyContinue | Where-Object { $upNames -contains $_.InterfaceAlias } |
    Sort-Object { $_.RouteMetric + $_.InterfaceMetric } | Select-Object -First 1
$gw    = if ($route) { $route.NextHop } else { '192.168.1.1' }
$alias = if ($route) { $route.InterfaceAlias } else { 'Ethernet' }
$cores = [int](Get-CimInstance Win32_ComputerSystem).NumberOfLogicalProcessors

# ---------- helpers ----------
$pinger = New-Object System.Net.NetworkInformation.Ping
function Get-PingMs([string]$target, [int]$timeout) {
    try { $r = $pinger.Send($target, $timeout); if ($r.Status -eq 'Success') { return [int]$r.RoundtripTime } } catch {}
    return $null
}
function Get-Stats($list) {
    $o = [ordered]@{ avg = $null; max = $null; jit = $null }
    if ($list.Count -eq 0) { return $o }
    $m = $list | Measure-Object -Average -Maximum
    $j = 0.0; for ($i = 1; $i -lt $list.Count; $i++) { $j += [math]::Abs($list[$i] - $list[$i - 1]) }
    $o.avg = [math]::Round([double]$m.Average, 1); $o.max = [int]$m.Maximum
    $o.jit = if ($list.Count -gt 1) { [math]::Round($j / ($list.Count - 1), 1) } else { 0.0 }
    $o
}
function Get-Bytes { $s = Get-NetAdapterStatistics -Name $alias -ErrorAction SilentlyContinue; if ($s) { @([double]$s.ReceivedBytes, [double]$s.SentBytes) } else { $null } }
function Get-Cpu {
    $c = Get-CimInstance Win32_PerfFormattedData_Counters_ProcessorInformation -Filter "Name='_Total'" -ErrorAction SilentlyContinue
    if ($c) { @([double]$c.PercentProcessorTime, [double]$c.PercentProcessorPerformance) } else { $null }
}
function Get-ProcCpuMs { $h = @{}; foreach ($p in Get-Process) { $t = $p.TotalProcessorTime; if ($t) { $h[$p.Id] = @($p.ProcessName, [double]$t.TotalMilliseconds) } }; $h }
function Round1($v) { if ($null -eq $v) { $null } else { [math]::Round([double]$v, 1) } }
function Get-WifiInfo([string]$ifName) {
    # parses "netsh wlan show interfaces" for the adapter that carries the internet
    $out = netsh wlan show interfaces 2>$null; if (-not $out) { return $null }
    $blocks = New-Object System.Collections.Generic.List[hashtable]; $cur = $null
    foreach ($line in $out) {
        if ($line -match '^\s*([^:]+?)\s+:\s(.*)$') {
            $k = $matches[1].Trim(); $v = $matches[2].Trim()
            if ($k -eq 'Name') { $cur = @{}; $blocks.Add($cur) }
            if ($cur) { $cur[$k] = $v }
        }
    }
    $b = $blocks | Where-Object { $_['Name'] -eq $ifName } | Select-Object -First 1
    if (-not $b -or $b['State'] -ne 'connected') { return $null }
    $num = { param($s) $d = 0.0; if ([double]::TryParse(("$s" -replace '%', ''), [Globalization.NumberStyles]::Float, [Globalization.CultureInfo]::InvariantCulture, [ref]$d)) { $d } else { $null } }
    $w = [ordered]@{}
    $w.ssid = $b['SSID']; $w.bssid = $b['AP BSSID']; $w.band = $b['Band']; $w.ch = & $num $b['Channel']; $w.radio = $b['Radio type']
    $w.rx = & $num $b['Receive rate (Mbps)']; $w.tx = & $num $b['Transmit rate (Mbps)']; $w.signal = & $num $b['Signal']; $w.rssi = & $num $b['Rssi']
    $w
}
$nic0 = Get-NetAdapter -Name $alias -ErrorAction SilentlyContinue
$isWifi = [bool]($nic0 -and "$($nic0.MediaType) $($nic0.PhysicalMediaType)" -match '802\.11|Wireless')
$sigS = New-Object System.Collections.Generic.List[double]; $roams = 0; $lastBssid = $null
$runStart = Get-Date
$events = New-Object System.Collections.Generic.List[string]     # human-readable lines for events.log

# ---------- 1. ping loop (+ CPU and bandwidth sampling) ----------
$gwTimes  = New-Object System.Collections.Generic.List[int]
$netTimes = New-Object System.Collections.Generic.List[int]
$outages  = New-Object System.Collections.Generic.List[object]
$cpuS     = New-Object System.Collections.Generic.List[double]
$perfS    = New-Object System.Collections.Generic.List[double]
$samples = 0; $gwFail = 0; $netFail = 0; $spikes = 0; $longest = 0.0
$curStart = $null; $curRouter = $false
$rxPeak = 0.0; $txPeak = 0.0; $lastB = Get-Bytes; $lastBT = Get-Date
$proc0 = Get-ProcCpuMs; $procT0 = Get-Date

$sw = [Diagnostics.Stopwatch]::StartNew()
while ($sw.Elapsed.TotalSeconds -lt $PingSeconds) {
    $tick = $sw.ElapsedMilliseconds; $samples++
    $g = Get-PingMs $gw 800
    $n = Get-PingMs '8.8.8.8' 1500
    if ($null -eq $n) { $n = Get-PingMs '1.1.1.1' 1500 }      # confirm with a second server before calling it "down"
    if ($null -ne $g) { $gwTimes.Add($g) } else { $gwFail++ }
    if ($null -ne $n) { $netTimes.Add($n); if ($n -gt 150) { $spikes++ } } else { $netFail++ }

    if ($null -eq $n) {
        if ($null -eq $curStart) { $curStart = Get-Date; $curRouter = $false }
        if ($null -eq $g) { $curRouter = $true }
    } elseif ($null -ne $curStart) {
        $secs = [math]::Round(((Get-Date) - $curStart).TotalSeconds)
        if ($secs -ge 3) { $outages.Add([ordered]@{ start = $curStart.ToString('yyyy-MM-dd HH:mm:ss'); secs = [int]$secs; router = $curRouter }) }
        if ($secs -gt $longest) { $longest = [double]$secs }
        $curStart = $null
    }

    if ($isWifi -and $samples % 15 -eq 1) {                     # Wi-Fi signal every ~15 s, and access-point switches
        $wi = Get-WifiInfo $alias
        if ($wi -and $null -ne $wi.signal) {
            $sigS.Add($wi.signal)
            if ($lastBssid -and $wi.bssid -and $wi.bssid -ne $lastBssid) { $roams++ }
            if ($wi.bssid) { $lastBssid = $wi.bssid }
        }
    }
    if ($samples % 5 -eq 0) {
        $c = Get-Cpu; if ($c) { $cpuS.Add($c[0]); $perfS.Add($c[1]) }
        if ($lastB) {                                           # 5-second bandwidth peak (real usage, not a test)
            $b = Get-Bytes; $bt = Get-Date; $dt = ($bt - $lastBT).TotalSeconds
            if ($b -and $dt -gt 0) {
                $rxPeak = [math]::Max($rxPeak, [double](($b[0] - $lastB[0]) * 8 / $dt / 1e6))
                $txPeak = [math]::Max($txPeak, [double](($b[1] - $lastB[1]) * 8 / $dt / 1e6))
                $lastB = $b; $lastBT = $bt
            }
        }
    }
    $wait = 1000 - ($sw.ElapsedMilliseconds - $tick); if ($wait -gt 0) { Start-Sleep -Milliseconds $wait }
}
if ($null -ne $curStart) {                                       # still down when the window ended
    $secs = [math]::Round(((Get-Date) - $curStart).TotalSeconds)
    $outages.Add([ordered]@{ start = $curStart.ToString('yyyy-MM-dd HH:mm:ss'); secs = [int]$secs; router = $curRouter; ongoing = $true })
    if ($secs -gt $longest) { $longest = [double]$secs }
}
$gs = Get-Stats $gwTimes; $ns = Get-Stats $netTimes

# ---------- 2. light speed check (how often: your setting; ONE download, max 15 MB and 5 seconds) ----------
# A full speed test fills the line and interrupts calls and remote sessions, so this is deliberately short.
$st0 = $null; if (Test-Path $state) { try { $st0 = Get-Content $state -Raw | ConvertFrom-Json } catch {} }
$lastSpeed = [datetime]::MinValue
if ($st0 -and $st0.lastSpeed) { try { $lastSpeed = [datetime]$st0.lastSpeed } catch {} }
$speed = $null; $speedBytes = 0.0
$lineBusy = $rxPeak -gt 8                       # someone is already downloading: result would be wrong and disruptive
# Game running (eFootball etc.): skip, and leave lastSpeed alone so the check runs on the first run after the game closes.
$gaming = [bool](Get-Process -Name 'PesConsole*', 'eFootball*' -ErrorAction SilentlyContinue)
if ($cfg.speedEvery -gt 0 -and ((Get-Date) - $lastSpeed).TotalMinutes -ge ($cfg.speedEvery - 1) -and -not $lineBusy -and -not $gaming -and $netFail -lt ($samples / 4)) {
    foreach ($srv in @(@('Cloudflare', 'https://speed.cloudflare.com/__down?bytes=15000000'),
                       @('Hetzner DE', 'https://fsn1-speed.hetzner.com/100MB.bin'))) {
        $o = & curl.exe -s -o NUL --max-time 5 -w '%{size_download} %{time_total} %{time_starttransfer} %{http_code}' $srv[1] 2>$null
        $parts = "$o".Trim().Split(' ')
        if ($parts.Count -ge 4 -and [double]$parts[0] -gt 500000) {
            $bytes = [double]$parts[0]; $speedBytes += $bytes
            $secs = [double]$parts[1] - [double]$parts[2]; if ($secs -le 0) { $secs = [double]$parts[1] }
            $speed = [ordered]@{}
            $speed.down = [math]::Round($bytes * 8 / $secs / 1e6, 1); $speed.server = $srv[0]; $speed.ping = $ns.avg
            break
        } elseif ($parts.Count -ge 1 -and $parts[0] -match '^\d') { $speedBytes += [double]$parts[0] }
    }
    $lastSpeed = Get-Date                       # also after a failure, so it never retries every run
}

# ---------- Windows Wi-Fi disconnects since the last run (with Windows' own reason) ----------
$lastWlan = $runStart.AddSeconds(-20)
if ($st0 -and $st0.lastWlan) { try { $lastWlan = [datetime]$st0.lastWlan } catch {} }
$wlanQueryAt = Get-Date
$wlanEvents = @(Get-WinEvent -FilterHashtable @{ LogName = 'Microsoft-Windows-WLAN-AutoConfig/Operational'; Id = 8003, 8002; StartTime = $lastWlan } -ErrorAction SilentlyContinue |
    Where-Object { $_.TimeCreated -le $wlanQueryAt } | Sort-Object TimeCreated | ForEach-Object {
        $reason = (($_.Message -split "`n") | Where-Object { $_ -match '^\s*(Failure )?Reason\s*:' } | Select-Object -First 1) -replace '^\s*(Failure )?Reason\s*:\s*', ''
        $e = [ordered]@{}; $e.t = $_.TimeCreated.ToString('yyyy-MM-dd HH:mm:ss'); $e.kind = $(if ($_.Id -eq 8002) { 'connect failed' } else { 'disconnected' }); $e.reason = "$reason".Trim(); $e })

# ---------- 3. snapshot ----------
$now = Get-Date
$tcp = @(Get-NetTCPConnection -ErrorAction SilentlyContinue)
$udp = @(Get-NetUDPEndpoint -ErrorAction SilentlyContinue)
$timeWait = @($tcp | Where-Object State -eq 'TimeWait')

function Get-TopApps($items, $n) {
    $sum = @{}
    foreach ($grp in ($items | Group-Object OwningProcess)) {
        $name = (Get-Process -Id $grp.Name -ErrorAction SilentlyContinue).ProcessName
        if (-not $name) { $name = 'pid' + $grp.Name }
        $sum[$name] = [int]$sum[$name] + $grp.Count                 # same app, several processes -> add together
    }
    $o = [ordered]@{}
    $sum.GetEnumerator() | Sort-Object Value -Descending | Select-Object -First $n | ForEach-Object { $o[$_.Key] = $_.Value }
    $o
}
$tcpApps = Get-TopApps ($tcp | Where-Object State -ne 'TimeWait') 6
$udpApps = Get-TopApps $udp 4
$twTo = ($timeWait | Group-Object RemoteAddress | Sort-Object Count -Descending | Select-Object -First 3 |
    ForEach-Object { "$($_.Name)=$($_.Count)" }) -join ', '

# bandwidth average + data used since the previous run (the speed check's own download is left out)
$rx = $null; $tx = $null; $rxMB = $null; $txMB = $null; $cur = Get-Bytes
if ($cur -and $st0 -and $st0.time -and (-not $st0.iface -or $st0.iface -eq $alias)) {      # never compare counters of two different adapters
    try {
        $dt = ($now - [datetime]$st0.time).TotalSeconds
        if ($dt -gt 30 -and $dt -lt 5400 -and $cur[0] -ge [double]$st0.rx -and $cur[1] -ge [double]$st0.tx) {
            $dRx = [math]::Max(0.0, ($cur[0] - [double]$st0.rx) - $speedBytes); $dTx = $cur[1] - [double]$st0.tx
            $rx = [math]::Round($dRx * 8 / $dt / 1e6, 2); $tx = [math]::Round($dTx * 8 / $dt / 1e6, 2)
            $rxMB = [math]::Round($dRx / 1e6, 2); $txMB = [math]::Round($dTx / 1e6, 2)
        }
    } catch {}
}
if ($cur) { [ordered]@{ time = $now.ToString('o'); rx = $cur[0]; tx = $cur[1]; lastSpeed = $lastSpeed.ToString('o'); lastWlan = $wlanQueryAt.ToString('o'); iface = $alias } | ConvertTo-Json | Set-Content $state }

# DNS lookup time through the router
$dnsMs = $null
try {
    $t = [Diagnostics.Stopwatch]::StartNew()
    $null = Resolve-DnsName -Name 'www.microsoft.com' -Server $gw -Type A -DnsOnly -QuickTimeout -ErrorAction Stop
    $dnsMs = [int]$t.ElapsedMilliseconds
} catch {}

# remote session (Windows App / Remote Desktop client)
$rdpIds = @(Get-Process -Name msrdc, mstsc, msrdcw -ErrorAction SilentlyContinue | ForEach-Object Id)
$vm = 0
if ($rdpIds.Count) {
    $vm = @($tcp | Where-Object { $_.State -eq 'Established' -and $rdpIds -contains $_.OwningProcess }).Count +
          @($udp | Where-Object { $rdpIds -contains $_.OwningProcess }).Count
}
$nic = Get-NetAdapter -Name $alias -ErrorAction SilentlyContinue

# ---------- PC health: CPU, RAM, top apps, temperatures ----------
$sys = [ordered]@{}
if ($cpuS.Count) { $sys.cpuAvg = Round1 ($cpuS | Measure-Object -Average).Average; $sys.cpuMax = Round1 ($cpuS | Measure-Object -Maximum).Maximum }
if ($perfS.Count) { $sys.perfAvg = Round1 ($perfS | Measure-Object -Average).Average; $sys.perfMin = Round1 ($perfS | Measure-Object -Minimum).Minimum }
$os = Get-CimInstance Win32_OperatingSystem -ErrorAction SilentlyContinue
if ($os) {
    $totKB = [double]$os.TotalVisibleMemorySize; $freeKB = [double]$os.FreePhysicalMemory
    $sys.ramTotalGB = Round1 ($totKB / 1MB); $sys.ramUsedGB = Round1 (($totKB - $freeKB) / 1MB)
    $sys.ramPct = Round1 (($totKB - $freeKB) * 100 / $totKB)
}
# top apps by CPU over the ping window (apps you run; protected system processes can't be read without admin)
$proc1 = Get-ProcCpuMs; $wallMs = ((Get-Date) - $procT0).TotalMilliseconds * [math]::Max(1, $cores)
$cpuBy = @{}
foreach ($id in $proc1.Keys) {
    if ($proc0.ContainsKey($id)) {
        $d = $proc1[$id][1] - $proc0[$id][1]
        if ($d -gt 0) { $nm = $proc1[$id][0]; $cpuBy[$nm] = [double]$cpuBy[$nm] + $d }
    }
}
$topCpu = [ordered]@{}
$cpuBy.GetEnumerator() | Sort-Object Value -Descending | Select-Object -First 6 | ForEach-Object {
    $pct = [math]::Round($_.Value * 100 / $wallMs, 1); if ($pct -ge 0.1) { $topCpu[$_.Key] = $pct } }
$sys.topCpu = $topCpu
$topRam = [ordered]@{}
Get-Process | Group-Object ProcessName | ForEach-Object { [pscustomobject]@{ n = $_.Name; mb = ($_.Group | Measure-Object WorkingSet64 -Sum).Sum / 1MB } } |
    Sort-Object mb -Descending | Select-Object -First 6 | ForEach-Object { $topRam[$_.n] = [int]$_.mb }
$sys.topRam = $topRam
# motherboard thermal sensor (ACPI zone TZ00, tenths of Kelvin)
$tz = Get-CimInstance Win32_PerfFormattedData_Counters_ThermalZoneInformation -ErrorAction SilentlyContinue | Sort-Object Name | Select-Object -First 1
if ($tz -and $tz.HighPrecisionTemperature) { $sys.boardC = Round1 ([double]$tz.HighPrecisionTemperature / 10 - 273.15) }
# NVIDIA GPU
$smi = 'C:\Windows\System32\nvidia-smi.exe'
if (Test-Path $smi) {
    $g = (& $smi --query-gpu=temperature.gpu,utilization.gpu,memory.used,memory.total,power.draw,fan.speed --format=csv,noheader,nounits 2>$null | Select-Object -First 1)
    if ($g) {
        $v = "$g".Split(',') | ForEach-Object { $_.Trim() }
        $num = { param($s) $d = 0.0; if ([double]::TryParse($s, [Globalization.NumberStyles]::Float, [Globalization.CultureInfo]::InvariantCulture, [ref]$d)) { $d } else { $null } }
        $gpu = [ordered]@{}
        $gpu.temp = & $num $v[0]; $gpu.util = & $num $v[1]; $gpu.memUsed = & $num $v[2]; $gpu.memTotal = & $num $v[3]
        $gpu.power = & $num $v[4]; $gpu.fan = & $num $v[5]
        $sys.gpu = $gpu
    }
}
$cDrive = Get-CimInstance Win32_LogicalDisk -Filter "DeviceID='C:'" -ErrorAction SilentlyContinue
if ($cDrive) { $sys.diskFreeGB = [int]([double]$cDrive.FreeSpace / 1GB) }

# ---------- record ----------
$ping = [ordered]@{}
$ping.samples = $samples
$ping.gwLoss = [math]::Round($gwFail * 100.0 / [math]::Max(1, $samples), 1); $ping.gwAvg = $gs.avg; $ping.gwMax = $gs.max
$ping.netLoss = [math]::Round($netFail * 100.0 / [math]::Max(1, $samples), 1); $ping.netAvg = $ns.avg; $ping.netMax = $ns.max; $ping.netJit = $ns.jit
$ping.spikes = $spikes; $ping.longestDown = [int]$longest; $ping.outages = [object[]]$outages.ToArray()

$rec = [ordered]@{}
$rec.t = $now.ToString('yyyy-MM-dd HH:mm:ss'); $rec.v = 3
$rec.tcp = $tcp.Count; $rec.udp = $udp.Count; $rec.tw = $timeWait.Count
$rec.tcpApps = $tcpApps; $rec.udpApps = $udpApps; $rec.twTo = $twTo
$rec.ping = $ping
$rec.dns = $dnsMs
$rec.rx = $rx; $rec.tx = $tx; $rec.rxMB = $rxMB; $rec.txMB = $txMB
$rec.rxPeak = [math]::Round($rxPeak, 1); $rec.txPeak = [math]::Round($txPeak, 1)
$rec.speed = $speed
$rec.link = if ($nic) { "$($nic.LinkSpeed)" } else { $null }
$rec.vm = $vm
$rec.vmApp = [bool](Get-Process -Name Windows365 -ErrorAction SilentlyContinue)   # Windows App open (session may or may not be connected)
$rec.sys = $sys
$rec.conn = $(if ($isWifi) { 'wifi' } else { 'wired' })
if ($isWifi) {
    $wf = Get-WifiInfo $alias
    if (-not $wf) { $wf = [ordered]@{} }
    if ($sigS.Count) { $wf.sigAvg = Round1 ($sigS | Measure-Object -Average).Average; $wf.sigMin = [int]($sigS | Measure-Object -Minimum).Minimum }
    $wf.roams = $roams
    $wf.events = [object[]]$wlanEvents
    $rec.wifi = $wf
}

# ---------- PC health alerts (Windows notifications, even when NetPulse is closed) ----------
$alertsOn = $true; $cfgFile = Join-Path $dir 'alerts-config.json'
if (Test-Path $cfgFile) { try { $alertsOn = [bool]((Get-Content $cfgFile -Raw | ConvertFrom-Json).enabled) } catch {} }
$asFile = Join-Path $dir 'alert-state.json'
$as = @{ sent = @{}; ramHigh = 0; cpuHigh = 0; throttle = 0; pendingSince = $null; lastScan = $null }
if (Test-Path $asFile) {
    try {
        $j = Get-Content $asFile -Raw | ConvertFrom-Json
        if ($j.sent) { foreach ($p in $j.sent.PSObject.Properties) { $as.sent[$p.Name] = $p.Value } }
        foreach ($k in 'ramHigh', 'cpuHigh', 'throttle', 'pendingSince', 'lastScan') { if ($null -ne $j.$k) { $as[$k] = $j.$k } }
    } catch {}
}
$fired = New-Object System.Collections.Generic.List[object]
function Invoke-Alert([string]$key, [string]$title, [string]$body, [int]$cooldownMin) {
    $last = $as.sent[$key]
    if ($last) { try { if (((Get-Date) - [datetime]$last).TotalMinutes -lt $cooldownMin) { return } } catch {} }
    $shown = $false; if ($alertsOn) { $shown = Send-Toast $title $body }
    $as.sent[$key] = (Get-Date).ToString('o')
    $fired.Add([ordered]@{ key = $key; title = $title; body = $body; shown = $shown })
}
$linkWord = $(if ($isWifi) { 'Wi-Fi link' } else { 'local link' })
if ($outages.Count) {
    $lr = $outages | Sort-Object { $_.secs } -Descending | Select-Object -First 1
    Invoke-Alert 'drop' 'Internet dropped' ("{0} drop{1} in the last 2 minutes, longest {2}s. Cause: {3}." -f $outages.Count, $(if ($outages.Count -gt 1) { 's' }), $lr.secs,
        $(if ($lr.router) { "$linkWord (router not answering)" } else { 'internet provider (router was fine)' })) 20
}
if ($wlanEvents.Count) { Invoke-Alert 'wifidisc' 'Wi-Fi disconnected' ("Windows says: {0}" -f $wlanEvents[-1].reason) 20 }
if ($isWifi -and $sigS.Count) { $mn = [int]($sigS | Measure-Object -Minimum).Minimum
    if ($mn -lt 45) { Invoke-Alert 'wifiweak' 'Weak Wi-Fi signal' "Signal dropped to $mn%. Move the Wi-Fi adapter higher or closer to the router." 120 } }
if ($ping.netLoss -ge 10) { Invoke-Alert 'loss' 'Unstable internet' ("{0}% of pings were lost in the last 2 minutes." -f $ping.netLoss) 30 }
if ($sys.ramPct -ge 90) { $as.ramHigh = [int]$as.ramHigh + 1 } else { $as.ramHigh = 0 }
if ($as.ramHigh -ge 3) { $tr = $sys.topRam.GetEnumerator() | Select-Object -First 1
    Invoke-Alert 'ram' 'Memory almost full' ("{0}% of memory in use for 6+ minutes. Biggest user: {1} ({2:N0} MB)." -f $sys.ramPct, $tr.Key, $tr.Value) 60 }
if ($sys.cpuAvg -ge 90) { $as.cpuHigh = [int]$as.cpuHigh + 1 } else { $as.cpuHigh = 0 }
if ($as.cpuHigh -ge 2) { $tc = $sys.topCpu.GetEnumerator() | Select-Object -First 1
    Invoke-Alert 'cpu' 'CPU maxed out' ("CPU at {0}% for 4+ minutes{1}." -f $sys.cpuAvg, $(if ($tc) { ". Busiest: $($tc.Key)" })) 60 }
if ($sys.gpu -and $sys.gpu.temp -ge 83) { Invoke-Alert 'gpuhot' 'Graphics card is hot' ("GPU at {0} $([char]0xB0)C. Check the fans and airflow." -f $sys.gpu.temp) 60 }
if ($sys.cpuMax -gt 60 -and $null -ne $sys.perfMin -and $sys.perfMin -lt 90) { $as.throttle = [int]$as.throttle + 1 } else { $as.throttle = 0 }
if ($as.throttle -ge 3) { Invoke-Alert 'throttle' 'CPU is slowing down' 'The CPU keeps dropping below its normal speed under load, a sign of heat or power limits. Clean dust from the fans.' 180 }
foreach ($dk in (Get-CimInstance Win32_LogicalDisk -Filter 'DriveType=3' -ErrorAction SilentlyContinue)) {
    $fg = [math]::Round($dk.FreeSpace / 1GB)
    if ($fg -lt 10 -or ($dk.FreeSpace / $dk.Size) -lt 0.08) { Invoke-Alert ('disk_' + $dk.DeviceID.TrimEnd(':')) "Disk $($dk.DeviceID) almost full" "Only $fg GB free. Free up some space." 720 }
}
if ($tcp.Count -gt 8000 -or $udp.Count -gt 8000) { Invoke-Alert 'ports' 'Too many connections' ("TCP {0} / UDP {1}. The internet may stop soon; see Top apps in NetPulse." -f $tcp.Count, $udp.Count) 30 }
if (Test-PendingRestart) {
    if (-not $as.pendingSince) { $as.pendingSince = (Get-Date).ToString('o') }
    elseif (((Get-Date) - [datetime]$as.pendingSince).TotalDays -ge 3) { Invoke-Alert 'restart' 'Restart needed' 'A Windows update has been waiting for a restart for 3+ days.' 1440 }
} else { $as.pendingSince = $null }
# devices on the network: scan as often as you chose, alert on new ones
if ($cfg.scanEvery -gt 0 -and (-not $as.lastScan -or ((Get-Date) - [datetime]$as.lastScan).TotalMinutes -ge ($cfg.scanEvery - 1))) {
    $scan = $null; try { $scan = Invoke-NetScan } catch {}
    $as.lastScan = (Get-Date).ToString('o')
    if ($scan) {
        $rec.devicesOnline = @($scan.devices | Where-Object { $_.online }).Count
        foreach ($nd in $scan.newDevices) {
            Invoke-Alert ('newdev_' + $nd.mac) 'New device on your network' ("{0} ({1}){2}" -f $(if ($nd.host) { $nd.host } else { 'Unknown device' }), $nd.ip, $(if ($nd.private) { ', private address: likely a phone or laptop' })) 1000000
        }
    }
}
$rec.alerts = [object[]]$fired.ToArray()
ConvertTo-Json -InputObject $as -Depth 4 | Set-Content $asFile

Add-Content -Path $jsonl -Value (ConvertTo-Json -InputObject $rec -Depth 6 -Compress)

# ---------- plain-text event log (events.log) ----------
$linkName = $(if ($isWifi) { 'Wi-Fi link (PC to router)' } else { 'local link (cable to router)' })
foreach ($o in $outages) { $events.Add(("{0}  INTERNET DOWN     {1,4}s  cause: {2}" -f $o.start, $o.secs, $(if ($o.router) { $linkName } else { 'internet provider (router was fine)' }))) }
foreach ($e in $wlanEvents) { $events.Add(("{0}  WI-FI {1}  reason: {2}" -f $e.t, $e.kind.ToUpper(), $e.reason)) }
if ($roams) { $events.Add(("{0}  WI-FI ROAMED      switched access point {1}x" -f $rec.t, $roams)) }
if ($speed) { $events.Add(("{0}  SPEED CHECK       {1} Mbps ({2})" -f $rec.t, $speed.down, $speed.server)) }
if ($ping.netLoss -ge 5) { $events.Add(("{0}  HIGH PACKET LOSS  {1}% (router loss {2}%)" -f $rec.t, $ping.netLoss, $ping.gwLoss)) }
if ($tcp.Count -gt 5000 -or $udp.Count -gt 5000) { $events.Add(("{0}  CONNECTIONS HIGH  TCP {1} UDP {2}" -f $rec.t, $tcp.Count, $udp.Count)) }
foreach ($a in $fired) { $events.Add(("{0}  ALERT             {1}: {2}" -f $rec.t, $a.title, $a.body)) }
if ($events.Count) {
    $evLog = Join-Path $dir 'events.log'
    Add-Content -Path $evLog -Value ($events | Sort-Object)
    if ((Get-Item $evLog).Length -gt 2MB) { Move-Item $evLog "$evLog.old" -Force }
}

# When connection usage is high, save a full snapshot so we can see exactly what was open
if ($tcp.Count -gt 5000 -or $udp.Count -gt 5000) {
    $snap = Join-Path $dir ("snapshot-" + $now.ToString('yyyyMMdd-HHmmss') + ".txt")
    "TCP by process:" | Out-File $snap
    Get-TopApps $tcp 20 | Out-File $snap -Append
    "`nUDP by process:" | Out-File $snap -Append
    Get-TopApps $udp 20 | Out-File $snap -Append
    "`nTop remote addresses (all TCP):" | Out-File $snap -Append
    $tcp | Group-Object RemoteAddress | Sort-Object Count -Descending | Select-Object -First 20 |
        ForEach-Object { "$($_.Name)  $($_.Count)" } | Out-File $snap -Append
}

# Keep the log small (about a week fits easily)
if ((Get-Item $jsonl).Length -gt 8MB) { Move-Item $jsonl "$jsonl.old" -Force }

# Refresh the app's data file
try { & (Join-Path $PSScriptRoot 'build-data.ps1') } catch { Add-Content (Join-Path $dir 'errors.log') "$($now.ToString('s')) dashboard: $_" }
