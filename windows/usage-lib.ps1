# NetPulse - settings and data-usage helpers (dot-source netpulse-lib.ps1 first).

# ---------------- settings (config.json) ----------------
# key -> default, allowed values ($null = number range check below)
$NP_ConfigSpec = [ordered]@{
    interval    = @{ def = 2;   allow = 2, 4, 10, 20, 30 }            # minutes between connection checks
    speedEvery  = @{ def = 120; allow = 0, 30, 60, 120, 360, 1440 }   # minutes between speed checks (0 = off)
    scanEvery   = @{ def = 30;  allow = 0, 15, 30, 60, 360 }          # minutes between device scans (0 = off)
    usageEvery  = @{ def = 15;  allow = 5, 15, 30, 60 }               # minutes between data-usage updates
    keepMonths  = @{ def = 12;  allow = 2, 3, 6, 12, 24 }             # how long usage history is kept
    capGB       = @{ def = 0;   min = 0; max = 100000 }               # monthly allowance (0 = none)
    cycleDay    = @{ def = 1;   min = 1; max = 28 }                   # day the allowance renews
    capAlert    = @{ def = 80;  allow = 0, 50, 70, 80, 90 }           # warn at this % of the allowance (0 = off)
    cableVia    = @{ def = 'router'; text = 'router', 'extender' }    # what a network cable from this PC leads to
    pausedUntil = @{ def = '' }                                        # '' | 'forever' | yyyy-MM-ddTHH:mm:ss
}
function Get-NpConfig {
    $c = [ordered]@{}; foreach ($k in $NP_ConfigSpec.Keys) { $c[$k] = $NP_ConfigSpec[$k].def }
    $f = Join-Path $NP_Data 'config.json'
    if (Test-Path $f) { try { $j = Get-Content $f -Raw | ConvertFrom-Json; foreach ($k in @($c.Keys)) { if ($null -ne $j.$k) { $c[$k] = $j.$k } } } catch {} }
    $c
}
function Test-NpPaused($c) {
    $p = "$($c.pausedUntil)"; if (-not $p) { return $false }; if ($p -eq 'forever') { return $true }
    try { return ([datetime]$p -gt (Get-Date)) } catch { return $false }
}
function Set-NpConfig($in) {
    # accepts only known keys with allowed values; returns the new settings, or an error text
    $c = Get-NpConfig
    foreach ($p in $in.PSObject.Properties) {
        $s = $NP_ConfigSpec[$p.Name]; if (-not $s) { return "unknown setting: $($p.Name)" }
        if ($p.Name -eq 'pausedUntil') {
            $v = "$($p.Value)"; if ($v -and $v -ne 'forever' -and $v -notmatch '^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d$') { return 'bad pause time' }
            $c[$p.Name] = $v; continue
        }
        if ($s.text) { if ($s.text -notcontains "$($p.Value)") { return "value not allowed for $($p.Name)" }; $c[$p.Name] = "$($p.Value)"; continue }
        $n = 0.0; if (-not [double]::TryParse("$($p.Value)", [Globalization.NumberStyles]::Float, [Globalization.CultureInfo]::InvariantCulture, [ref]$n)) { return "bad value for $($p.Name)" }
        if ($s.allow) { if ($s.allow -notcontains [int]$n) { return "value not allowed for $($p.Name)" } } elseif ($n -lt $s.min -or $n -gt $s.max) { return "value out of range for $($p.Name)" }
        $c[$p.Name] = [int]$n
    }
    [IO.File]::WriteAllText((Join-Path $NP_Data 'config.json'), (ConvertTo-Json $c -Compress), (New-Object System.Text.UTF8Encoding $false))
    $c
}

# ---------------- Windows' own usage history (no admin needed, up to 60 days) ----------------
$script:NP_UsageReady = $false
function Initialize-UsageApi {
    if ($script:NP_UsageReady) { return }
    Add-Type -AssemblyName System.Runtime.WindowsRuntime
    $null = [Windows.Networking.Connectivity.NetworkInformation, Windows.Networking.Connectivity, ContentType = WindowsRuntime]
    $null = [Windows.Networking.Connectivity.NetworkUsage, Windows.Networking.Connectivity, ContentType = WindowsRuntime]
    $null = [Windows.Networking.Connectivity.AttributedNetworkUsage, Windows.Networking.Connectivity, ContentType = WindowsRuntime]
    $script:NP_AsTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1' })[0]
    $script:NP_TUse = [System.Collections.Generic.IReadOnlyList[Windows.Networking.Connectivity.NetworkUsage]]
    $script:NP_TApp = [System.Collections.Generic.IReadOnlyList[Windows.Networking.Connectivity.AttributedNetworkUsage]]
    $script:NP_States = New-Object Windows.Networking.Connectivity.NetworkUsageStates
    $script:NP_States.Roaming = 'DoNotCare'; $script:NP_States.Shared = 'DoNotCare'
    $script:NP_UsageReady = $true
}
function Wait-WinRt($op, $type) { $t = $script:NP_AsTask.MakeGenericMethod($type).Invoke($null, @($op)); $null = $t.Wait(60000); $t.Result }
function Get-NetProfiles { Initialize-UsageApi; [Windows.Networking.Connectivity.NetworkInformation]::GetConnectionProfiles() }
function Get-UsageRows($prof, [DateTimeOffset]$from, [DateTimeOffset]$to, [string]$per) { @(Wait-WinRt ($prof.GetNetworkUsageAsync($from, $to, $per, $script:NP_States)) $script:NP_TUse) }
function Get-UsageApps($prof, [DateTimeOffset]$from, [DateTimeOffset]$to) { @(Wait-WinRt ($prof.GetAttributedNetworkUsageAsync($from, $to, $script:NP_States)) $script:NP_TApp) }
function ConvertTo-AppKey([string]$id) {
    # '\device\...\msedge.exe' -> msedge ; 'Microsoft.GamingServices_8wekyb3d8bbwe' -> Microsoft.GamingServices ; '' -> (system)
    if (-not $id) { return '(system)' }
    if ($id -match '\\([^\\]+?)(\.exe)?$') {
        $n = $matches[1].ToLower()
        # update.exe, setup.exe ... say nothing on their own: use the folder they live in
        if ($n -match '^(update|updater|setup|installer|launcher|helper|app)$') { $f = ($id -split '\\')[-2]; if ($f) { return "$($f.ToLower()) $n" } }
        return $n
    }
    ($id -split '_')[0]
}
