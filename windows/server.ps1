# NetPulse local service: serves the NetPulse app at http://localhost:8686 (this PC only - not reachable from the network).
# Started at sign-in from the Startup folder. Endpoints:
#   GET  /                 the app (static files from .\web, whitelist only)
#   GET  /api/live         quick live reading: ping to internet + router, CPU, RAM
#   POST /api/speedcheck   one 5-second download speed check (needs header X-NetPulse: 1, max once a minute)
param([int]$Port = 8686)
. (Join-Path $PSScriptRoot 'netpulse-lib.ps1')     # shared helpers + paths
. (Join-Path $PSScriptRoot 'usage-lib.ps1')        # settings + data usage
. (Join-Path $PSScriptRoot 'actions-lib.ps1')      # quick fixes and deep dives (fixed list)
$root = $NP_Data                                    # measurements (this PC only)
$web  = $NP_Web                                     # the app
$jobs = Join-Path $root 'jobs'; New-Item -ItemType Directory -Force $jobs | Out-Null
$running = @{}
$manualLog = Join-Path $root 'speedchecks.jsonl'

$types = @{ '.html' = 'text/html; charset=utf-8'; '.js' = 'text/javascript; charset=utf-8'; '.css' = 'text/css; charset=utf-8'
            '.json' = 'application/json; charset=utf-8'; '.webmanifest' = 'application/manifest+json'; '.svg' = 'image/svg+xml'
            '.png' = 'image/png'; '.ico' = 'image/x-icon' }
$allowed = @('index.html', 'app.js', 'app.css', 'sw.js', 'manifest.webmanifest', 'icon.svg', 'icon-192.png', 'icon-512.png',
             'icon-maskable-512.png', 'favicon.ico', 'data.js', 'tools.js', 'data.json', 'usage.json')

$listener = New-Object System.Net.HttpListener
$listener.Prefixes.Add("http://localhost:$Port/")
try { $listener.Start() } catch { exit 0 }            # already running (port taken) -> nothing to do

$alertCfg = Join-Path $root 'alerts-config.json'
$lastAction = @{}
function Read-Body($req) { try { $sr = New-Object IO.StreamReader($req.InputStream, [Text.Encoding]::UTF8); $t = $sr.ReadToEnd(); if ($t) { $t | ConvertFrom-Json } else { $null } } catch { $null } }
$pinger = New-Object System.Net.NetworkInformation.Ping
function Get-PingMs([string]$h, [int]$t) { try { $r = $pinger.Send($h, $t); if ($r.Status -eq 'Success') { return [int]$r.RoundtripTime } } catch {}; return $null }
function Get-Gateway {
    $up = @(Get-NetAdapter -ErrorAction SilentlyContinue | Where-Object Status -eq 'Up' | ForEach-Object Name)
    $r = Get-NetRoute -DestinationPrefix '0.0.0.0/0' -ErrorAction SilentlyContinue | Where-Object { $up -contains $_.InterfaceAlias } |
        Sort-Object { $_.RouteMetric + $_.InterfaceMetric } | Select-Object -First 1
    if ($r) { $r.NextHop } else { '192.168.1.1' }
}
function Get-WifiSignal {
    $line = netsh wlan show interfaces 2>$null | Select-String '^\s*Signal\s*:\s*(\d+)%' | Select-Object -First 1
    if ($line) { [int]$line.Matches[0].Groups[1].Value } else { $null }
}
$gw = Get-Gateway; $gwAt = Get-Date
$lastManual = [datetime]::MinValue

function Send-Response($ctx, [int]$code, [byte[]]$body, [string]$type, [hashtable]$headers) {
    $res = $ctx.Response
    $res.StatusCode = $code
    $res.Headers['Cache-Control'] = 'no-cache'
    $res.Headers['X-Content-Type-Options'] = 'nosniff'
    if ($headers) { foreach ($k in $headers.Keys) { $res.Headers[$k] = $headers[$k] } }
    if ($type) { $res.ContentType = $type }
    if ($body) { $res.ContentLength64 = $body.Length; $res.OutputStream.Write($body, 0, $body.Length) }
    $res.Close()
}
function Send-Json($ctx, [int]$code, $obj) {
    Send-Response $ctx $code ([Text.Encoding]::UTF8.GetBytes((ConvertTo-Json -InputObject $obj -Compress -Depth 6))) 'application/json; charset=utf-8' $null
}

while ($listener.IsListening) {
    $ctx = $null
    try {
        $ctx = $listener.GetContext()
        $req = $ctx.Request
        if ($req.Url.Host -ne 'localhost') { Send-Response $ctx 403 $null $null $null; continue }   # DNS-rebinding guard
        $path = $req.Url.AbsolutePath

        if ($path -eq '/api/live' -and $req.HttpMethod -eq 'GET') {
            if (((Get-Date) - $gwAt).TotalSeconds -gt 60) { $gw = Get-Gateway; $gwAt = Get-Date }   # follow adapter changes (cable <-> Wi-Fi)
            $ping = Get-PingMs '8.8.8.8' 1200; if ($null -eq $ping) { $ping = Get-PingMs '1.1.1.1' 1200 }
            $cpu = $null; $ram = $null
            $c = Get-CimInstance Win32_PerfFormattedData_Counters_ProcessorInformation -Filter "Name='_Total'" -ErrorAction SilentlyContinue
            if ($c) { $cpu = [int]$c.PercentProcessorTime }
            $os = Get-CimInstance Win32_OperatingSystem -ErrorAction SilentlyContinue
            if ($os) { $ram = [math]::Round(([double]$os.TotalVisibleMemorySize - [double]$os.FreePhysicalMemory) * 100 / [double]$os.TotalVisibleMemorySize, 1) }
            Send-Json $ctx 200 ([ordered]@{ t = (Get-Date).ToString('yyyy-MM-ddTHH:mm:ss'); ping = $ping; router = (Get-PingMs $gw 800); cpu = $cpu; ram = $ram; wifi = (Get-WifiSignal) })
        }
        elseif ($path -eq '/api/devices' -and $req.HttpMethod -eq 'GET') {
            $f = Join-Path $root 'devices.json'
            $body = if (Test-Path $f) { [IO.File]::ReadAllBytes($f) } else { [Text.Encoding]::UTF8.GetBytes('{"scannedAt":null,"devices":[]}') }
            Send-Response $ctx 200 $body 'application/json; charset=utf-8' $null
        }
        elseif ($path -eq '/api/alerts' -and $req.HttpMethod -eq 'GET') {
            $on = $true; if (Test-Path $alertCfg) { try { $on = [bool]((Get-Content $alertCfg -Raw | ConvertFrom-Json).enabled) } catch {} }
            Send-Json $ctx 200 @{ enabled = $on }
        }
        elseif ($path -eq '/api/config' -and $req.HttpMethod -eq 'GET') { Send-Json $ctx 200 (Get-NpConfig) }
        elseif ($path -eq '/api/actions' -and $req.HttpMethod -eq 'GET') { Send-Json $ctx 200 @{ actions = [object[]]@(Get-ActionList) } }
        elseif ($path -eq '/api/job' -and $req.HttpMethod -eq 'GET') {
            $id = "$($req.QueryString['id'])"
            if ($id -notmatch '^[0-9a-f]{32}$') { Send-Json $ctx 400 @{ error = 'bad request' }; continue }
            $f = Join-Path $jobs "$id.json"; $own = $running.Values | Where-Object { $_.job -eq $id } | Select-Object -First 1
            if (Test-Path $f) { Send-Response $ctx 200 ([IO.File]::ReadAllBytes($f)) 'application/json; charset=utf-8' $null }
            elseif ($own -and -not $own.p.HasExited) { Send-Json $ctx 200 @{ state = 'running' } }
            elseif (Test-Path $f) { Send-Response $ctx 200 ([IO.File]::ReadAllBytes($f)) 'application/json; charset=utf-8' $null }
            else { Send-Json $ctx 200 @{ state = 'done'; ok = $false; message = 'The action stopped before it finished.' } }
        }
        elseif ($req.HttpMethod -eq 'POST' -and $path -match '^/api/(devices/scan|devices/name|action|config|usage/sync|check|alerts|alerts/test)$') {
            if ($req.Headers['X-NetPulse'] -ne '1') { Send-Json $ctx 403 @{ error = 'forbidden' }; continue }     # blocks other websites
            $act = $matches[1]
            if ($act -notin 'action', 'config' -and $lastAction[$act] -and ((Get-Date) - $lastAction[$act]).TotalSeconds -lt 5) { Send-Json $ctx 429 @{ error = 'Please wait a few seconds.' }; continue }
            $lastAction[$act] = Get-Date
            switch ($act) {
                'devices/scan'  { $r = Invoke-NetScan; if ($r) { Send-Json $ctx 200 $r } else { Send-Json $ctx 500 @{ error = 'Scan failed: no network connection.' } } }
                'devices/name'  { $b = Read-Body $req
                                  if (-not $b -or "$($b.mac)" -notmatch '^[0-9A-F]{2}(-[0-9A-F]{2}){5}$' -or "$($b.label)".Length -gt 40) { Send-Json $ctx 400 @{ error = 'bad request' } }
                                  else { Send-Json $ctx 200 @{ ok = (Set-DeviceLabel $b.mac "$($b.label)".Trim()) } } }
                'action'        { $b = Read-Body $req; $id = "$($b.id)"; $def = $NP_Actions | Where-Object { $_.id -ceq $id } | Select-Object -First 1
                                  $old = $running[$id]
                                  if (-not $def) { Send-Json $ctx 400 @{ error = 'unknown action' } }
                                  elseif ($old -and -not $old.p.HasExited) { Send-Json $ctx 200 @{ job = $old.job } }           # already running: follow that one
                                  else {
                                      Get-ChildItem $jobs -File -ErrorAction SilentlyContinue | Where-Object { $_.LastWriteTime -lt (Get-Date).AddDays(-1) } | Remove-Item -Force -ErrorAction SilentlyContinue
                                      $job = [guid]::NewGuid().ToString('N')
                                      $p = Start-Process "$env:SystemRoot\System32\conhost.exe" -PassThru -WindowStyle Hidden -ArgumentList "--headless powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$(Join-Path $PSScriptRoot 'actions.ps1')`" -Id $($def.id) -Job $job"
                                      $null = $p.Handle; $running[$id] = @{ p = $p; job = $job }; Send-Json $ctx 200 @{ job = $job } } }
                'config'        { $b = Read-Body $req; $r = if ($b) { Set-NpConfig $b } else { 'bad request' }
                                  if ($r -is [string]) { Send-Json $ctx 400 @{ error = $r } } else { Send-Json $ctx 200 $r } }
                'usage/sync'    { $b = Read-Body $req; $full = if ($b -and $b.full) { ' -Full' } else { '' }
                                  Start-Process "$env:SystemRoot\System32\conhost.exe" -WindowStyle Hidden -ArgumentList "--headless powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$(Join-Path $PSScriptRoot 'usage-sync.ps1')`"$full"
                                  Send-Json $ctx 200 @{ ok = $true } }
                'check'         { Send-Json $ctx 200 @{ t = (Get-Date).ToString('yyyy-MM-ddTHH:mm:ss'); results = [object[]](Get-HealthCheck) } }
                'alerts'        { $b = Read-Body $req; $on = [bool]($b -and $b.enabled)
                                  [IO.File]::WriteAllText($alertCfg, (ConvertTo-Json @{ enabled = $on } -Compress)); Send-Json $ctx 200 @{ enabled = $on } }
                'alerts/test'   { Send-Json $ctx 200 @{ ok = (Send-Toast 'Test alert' 'Alerts are working. You will see messages like this when something needs attention.') } }
            }
        }
        elseif ($path -eq '/api/speedcheck' -and $req.HttpMethod -eq 'POST') {
            if ($req.Headers['X-NetPulse'] -ne '1') { Send-Json $ctx 403 @{ error = 'forbidden' }; continue }      # blocks other websites
            if (((Get-Date) - $lastManual).TotalSeconds -lt 60) { Send-Json $ctx 429 @{ error = 'Please wait a minute between speed checks.' }; continue }
            $lastManual = Get-Date
            $ping = Get-PingMs '8.8.8.8' 1200
            $result = $null
            foreach ($srv in @(@('Cloudflare', 'https://speed.cloudflare.com/__down?bytes=15000000'), @('Hetzner DE', 'https://fsn1-speed.hetzner.com/100MB.bin'))) {
                $o = & curl.exe -s -o NUL --max-time 5 -w '%{size_download} %{time_total} %{time_starttransfer}' $srv[1] 2>$null
                $p = "$o".Trim().Split(' ')
                if ($p.Count -ge 3 -and [double]$p[0] -gt 500000) {
                    $secs = [double]$p[1] - [double]$p[2]; if ($secs -le 0) { $secs = [double]$p[1] }
                    $result = [ordered]@{ t = (Get-Date).ToString('yyyy-MM-dd HH:mm:ss'); down = [math]::Round([double]$p[0] * 8 / $secs / 1e6, 1); server = $srv[0]; ping = $ping; manual = $true }
                    break
                }
            }
            if ($result) { Add-Content -Path $manualLog -Value (ConvertTo-Json -InputObject $result -Compress); Send-Json $ctx 200 $result }
            else { Send-Json $ctx 502 @{ error = 'The speed check servers did not respond. Is the internet down?' } }
        }
        elseif ($req.HttpMethod -eq 'GET') {
            $name = if ($path -eq '/') { 'index.html' } else { $path.TrimStart('/') }
            if ($allowed -notcontains $name) { Send-Response $ctx 404 ([Text.Encoding]::UTF8.GetBytes('Not found')) 'text/plain' $null; continue }
            $file = if ($name -in 'data.json', 'usage.json') { Join-Path $root $name } else { Join-Path $web $name }
            if (-not (Test-Path $file)) { Send-Response $ctx 404 ([Text.Encoding]::UTF8.GetBytes('Not found')) 'text/plain' $null; continue }
            $lm = (Get-Item $file).LastWriteTimeUtc; $lm = $lm.AddTicks(-($lm.Ticks % [TimeSpan]::TicksPerSecond))
            $ims = $req.Headers['If-Modified-Since']; $since = [datetime]::MinValue
            if ($ims -and [datetime]::TryParse($ims, [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::AdjustToUniversal, [ref]$since) -and $lm -le $since) {
                Send-Response $ctx 304 $null $null @{ 'Last-Modified' = $lm.ToString('R') }; continue
            }
            $ext = [IO.Path]::GetExtension($name).ToLower()
            $hdr = @{ 'Last-Modified' = $lm.ToString('R') }
            if ($name -eq 'sw.js') { $hdr['Service-Worker-Allowed'] = '/' }
            Send-Response $ctx 200 ([IO.File]::ReadAllBytes($file)) $types[$ext] $hdr
        }
        else { Send-Response $ctx 405 $null $null $null }
    } catch {
        if ($ctx) { try { $ctx.Response.StatusCode = 500; $ctx.Response.Close() } catch {} }
    }
}
