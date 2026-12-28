# NetPulse - copies Windows' own data-usage history into NetPulse and keeps it for as long as you choose
# (Windows itself forgets after 60 days). Started by monitor.ps1 every few minutes; -Full re-reads all 60 days.
#   usage-hours.tsv     hour, network, type, MB down, MB up
#   usage-appday.tsv    day,  app, network, MB down, MB up
#   usage-apphour.tsv   hour, app, network, MB down, MB up   (last 8 days)
#   usage.json          the same, packed for the Data page
param([switch]$Full)
. (Join-Path $PSScriptRoot 'netpulse-lib.ps1')
. (Join-Path $PSScriptRoot 'usage-lib.ps1')
$mutex = New-Object Threading.Mutex($false, 'NetPulseUsageSync')
try { if (-not $mutex.WaitOne(0)) { exit 0 } } catch [Threading.AbandonedMutexException] {}
try {
    $cfg = Get-NpConfig
    $inv = [Globalization.CultureInfo]::InvariantCulture
    $utf8 = New-Object System.Text.UTF8Encoding $false
    $fH = Join-Path $NP_Data 'usage-hours.tsv'; $fD = Join-Path $NP_Data 'usage-appday.tsv'; $fA = Join-Path $NP_Data 'usage-apphour.tsv'
    $fJson = Join-Path $NP_Data 'usage.json'; $fState = Join-Path $NP_Data 'usage-state.json'

    function Read-Tsv($file, [int]$keyCols) {
        $h = @{}
        if (Test-Path $file) { foreach ($l in [IO.File]::ReadAllLines($file)) { $p = $l.Split("`t"); if ($p.Count -ge $keyCols + 2) { $h[($p[0..($keyCols - 1)] -join "`t")] = @([double]::Parse($p[$keyCols], $inv), [double]::Parse($p[$keyCols + 1], $inv)) } } }
        $h
    }
    function Save-Tsv($file, $h) {
        $sb = New-Object Text.StringBuilder
        foreach ($k in ($h.Keys | Sort-Object)) { [void]$sb.Append($k).Append("`t").Append($h[$k][0].ToString('0.###', $inv)).Append("`t").Append($h[$k][1].ToString('0.###', $inv)).Append("`n") }
        [IO.File]::WriteAllText("$file.tmp", $sb.ToString(), $utf8); Move-Item "$file.tmp" $file -Force
    }
    $hours = Read-Tsv $fH 3; $appDay = Read-Tsv $fD 3; $appHour = Read-Tsv $fA 3
    $st = $null; if (Test-Path $fState) { try { $st = Get-Content $fState -Raw | ConvertFrom-Json } catch {} }
    if (-not $st -or -not $hours.Count) { $Full = $true }

    $now = [DateTimeOffset]::Now
    $thisHour = New-Object DateTimeOffset ($now.Year, $now.Month, $now.Day, $now.Hour, 0, 0, $now.Offset)
    $today = New-Object DateTimeOffset ($now.Year, $now.Month, $now.Day, 0, 0, 0, $now.Offset)
    $oldest = $today.AddDays(-59)
    # from: a little before the last sync, so late figures are corrected too
    $from = $oldest
    if (-not $Full) { $l = [DateTimeOffset]::Parse($st.last, $inv); $from = (New-Object DateTimeOffset ($l.Year, $l.Month, $l.Day, $l.Hour, 0, 0, $l.Offset)).AddHours(-3); if ($from -lt $oldest) { $from = $oldest } }

    # which networks: all of them on a full read, otherwise the ones in use since the last sync
    $profiles = @(Get-NetProfiles)
    $known = @{}; if ($st) { foreach ($n in $st.nets) { $known[$n] = $true } }
    if (-not $Full) { $profiles = @($profiles | Where-Object { $known[$_.ProfileName] -or "$($_.GetNetworkConnectivityLevel())" -ne 'None' }) }

    $seenNets = @{}; foreach ($k in $known.Keys) { $seenNets[$k] = $true }
    $fresh = @{}; $freshDay = @{}; $freshApp = @{}
    $hourApiFrom = $today.AddDays(-8)
    foreach ($p in $profiles) {
        try { $rows = Get-UsageRows $p $from $now 'PerHour' } catch { continue }
        $name = ($p.ProfileName -replace "[`t`r`n]", ' ').Trim(); if (-not $name) { $name = 'Network' }
        $type = if ($p.IsWlanConnectionProfile) { 'wifi' } elseif ($p.IsWwanConnectionProfile) { 'mobile' } else { 'cable' }
        $total = 0.0; $days = @{}; $busy = New-Object System.Collections.Generic.List[DateTimeOffset]
        for ($i = 0; $i -lt $rows.Count; $i++) {
            $rx = $rows[$i].BytesReceived / 1e6; $tx = $rows[$i].BytesSent / 1e6; if ($rx + $tx -lt 0.001) { continue }
            $t = $from.AddHours($i).ToLocalTime(); $total += $rx + $tx
            $k = "$($t.ToString('yyyy-MM-dd HH', $inv))`t$name`t$type"
            if ($fresh.ContainsKey($k)) { $fresh[$k] = @(($fresh[$k][0] + $rx), ($fresh[$k][1] + $tx)) } else { $fresh[$k] = @($rx, $tx) }
            $days[$t.ToString('yyyy-MM-dd', $inv)] = $true
            if ($rx + $tx -gt 0.5) { $busy.Add($t) }
        }
        if ($total -lt 0.1) { continue }
        $seenNets[$p.ProfileName] = $true
        # per app, per day (whole days are always re-read, so they stay complete)
        foreach ($d in $days.Keys) {
            $a = [datetime]::ParseExact($d, 'yyyy-MM-dd', $inv); $s = New-Object DateTimeOffset $a; $e = New-Object DateTimeOffset $a.AddDays(1); if ($e -gt $now) { $e = $now }
            try { foreach ($x in (Get-UsageApps $p $s $e)) { $rx = $x.BytesReceived / 1e6; $tx = $x.BytesSent / 1e6; if ($rx + $tx -lt 0.05) { continue }
                $k = "$d`t$(ConvertTo-AppKey $x.AttributionId)`t$name"; if ($freshDay.ContainsKey($k)) { $freshDay[$k] = @(($freshDay[$k][0] + $rx), ($freshDay[$k][1] + $tx)) } else { $freshDay[$k] = @($rx, $tx) } } } catch {}
        }
        # per app, per hour (recent days only)
        foreach ($t in $busy) {
            if ($t -lt $hourApiFrom) { continue }
            $e = $t.AddHours(1); if ($e -gt $now) { $e = $now }
            try { foreach ($x in (Get-UsageApps $p $t $e)) { $rx = $x.BytesReceived / 1e6; $tx = $x.BytesSent / 1e6; if ($rx + $tx -lt 0.05) { continue }
                $k = "$($t.ToString('yyyy-MM-dd HH', $inv))`t$(ConvertTo-AppKey $x.AttributionId)`t$name"; if ($freshApp.ContainsKey($k)) { $freshApp[$k] = @(($freshApp[$k][0] + $rx), ($freshApp[$k][1] + $tx)) } else { $freshApp[$k] = @($rx, $tx) } } } catch {}
        }
    }
    # Windows' figures replace ours for the same slot. A slot is never lowered: Windows drops detail as it ages, we keep it.
    foreach ($pair in @(@($hours, $fresh), @($appDay, $freshDay), @($appHour, $freshApp))) {
        foreach ($k in $pair[1].Keys) { $o = $pair[0][$k]; $n = $pair[1][$k]; if (-not $o -or ($n[0] + $n[1]) -ge ($o[0] + $o[1])) { $pair[0][$k] = $n } }
    }
    $cutAll = (Get-Date).AddMonths(-[int]$cfg.keepMonths).ToString('yyyy-MM-dd', $inv); $cutHour = (Get-Date).AddDays(-8).ToString('yyyy-MM-dd', $inv)
    foreach ($k in @($hours.Keys))   { if ([string]::CompareOrdinal($k, $cutAll) -lt 0) { $hours.Remove($k) } }
    foreach ($k in @($appDay.Keys))  { if ([string]::CompareOrdinal($k, $cutAll) -lt 0) { $appDay.Remove($k) } }
    foreach ($k in @($appHour.Keys)) { if ([string]::CompareOrdinal($k, $cutHour) -lt 0) { $appHour.Remove($k) } }
    Save-Tsv $fH $hours; Save-Tsv $fD $appDay; Save-Tsv $fA $appHour

    # ---------- usage.json for the Data page ----------
    $nets = New-Object System.Collections.Generic.List[object]; $netIx = @{}; $apps = New-Object System.Collections.Generic.List[string]; $appIx = @{}
    function Get-NetIx($n, $t) { if (-not $netIx.ContainsKey($n)) { $netIx[$n] = $nets.Count; $nets.Add([ordered]@{ name = $n; type = $t }) }; $netIx[$n] }
    function Get-AppIx($a) { if (-not $appIx.ContainsKey($a)) { $appIx[$a] = $apps.Count; $apps.Add($a) }; $appIx[$a] }
    function Join-Rows($h, [bool]$isApp) {
        $sb = New-Object Text.StringBuilder; $first = $true
        foreach ($k in ($h.Keys | Sort-Object)) {
            $p = $k.Split("`t"); $v = $h[$k]; if (-not $first) { [void]$sb.Append(',') }; $first = $false
            [void]$sb.Append('["').Append($p[0]).Append('",')
            if ($isApp) { [void]$sb.Append((Get-AppIx $p[1])).Append(',').Append((Get-NetIx $p[2] 'cable')) } else { [void]$sb.Append((Get-NetIx $p[1] $p[2])) }
            [void]$sb.Append(',').Append($v[0].ToString('0.##', $inv)).Append(',').Append($v[1].ToString('0.##', $inv)).Append(']')
        }
        $sb.ToString()
    }
    $jH = Join-Rows $hours $false; $jD = Join-Rows $appDay $true; $jA = Join-Rows $appHour $true
    $head = ConvertTo-Json ([ordered]@{ syncedAt = $now.ToString('yyyy-MM-ddTHH:mm:ss', $inv); source = 'windows'; nets = [object[]]$nets.ToArray(); apps = [string[]]$apps.ToArray() }) -Compress -Depth 4
    [IO.File]::WriteAllText("$fJson.tmp", $head.Substring(0, $head.Length - 1) + ",`"hours`":[$jH],`"appDays`":[$jD],`"appHours`":[$jA]}", $utf8); Move-Item "$fJson.tmp" $fJson -Force
    [IO.File]::WriteAllText($fState, (ConvertTo-Json ([ordered]@{ last = $now.ToString('o', $inv); nets = [string[]]@($seenNets.Keys) }) -Compress), $utf8)

    # ---------- monthly allowance alert ----------
    if ($cfg.capGB -gt 0 -and $cfg.capAlert -gt 0) {
        $d = Get-Date; $start = Get-Date -Year $d.Year -Month $d.Month -Day ([int]$cfg.cycleDay) -Hour 0 -Minute 0 -Second 0; if ($start -gt $d) { $start = $start.AddMonths(-1) }
        $sk = $start.ToString('yyyy-MM-dd', $inv); $mb = 0.0
        foreach ($k in $hours.Keys) { if ([string]::CompareOrdinal($k, $sk) -ge 0) { $mb += $hours[$k][0] + $hours[$k][1] } }
        $pct = [math]::Floor($mb / 10 / $cfg.capGB)                      # MB / 1000 * 100 / GB
        $level = if ($pct -ge 100) { 100 } elseif ($pct -ge $cfg.capAlert) { [int]$cfg.capAlert } else { 0 }
        $fC = Join-Path $NP_Data 'cap-state.json'; $tag = "$sk|$level|$($cfg.capGB)"; $lastTag = if (Test-Path $fC) { Get-Content $fC -Raw } else { '' }
        if ($level -and $lastTag.Trim() -ne $tag) {
            $body = "{0:N0} GB of your {1:N0} GB used since {2} ({3}%)." -f ($mb / 1000), $cfg.capGB, $start.ToString('MMM d', $inv), $pct
            $on = $true; $ac = Join-Path $NP_Data 'alerts-config.json'; if (Test-Path $ac) { try { $on = [bool]((Get-Content $ac -Raw | ConvertFrom-Json).enabled) } catch {} }
            if ($on) { $null = Send-Toast $(if ($level -eq 100) { 'Data allowance used up' } else { 'Data allowance running low' }) $body }
            Add-Content (Join-Path $NP_Data 'events.log') "$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')  DATA ALLOWANCE    $body"
            Set-Content $fC $tag
        }
    }
} catch { Add-Content (Join-Path $NP_Data 'errors.log') "$(Get-Date -Format s) usage-sync line $($_.InvocationInfo.ScriptLineNumber): $_" }
finally { try { $mutex.ReleaseMutex() } catch {}; $mutex.Dispose() }
