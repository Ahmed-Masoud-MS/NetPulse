# Builds data.json for the NetPulse app from the monitor's log + Windows "ports ran out" events.
# Called by log-connections.ps1 every run (every 2 minutes).
param([switch]$Open)
$dir = Join-Path $env:LOCALAPPDATA 'NetPulse'          # measurements stay on this PC
$out = Join-Path $dir 'data.json'
$cut = (Get-Date).AddDays(-7).ToString('yyyy-MM-dd HH:mm:ss')   # timestamps are sortable text

function Read-Recent([string[]]$files, [string]$pattern) {
    $keep = New-Object System.Collections.Generic.List[string]
    foreach ($f in $files) {
        if (Test-Path $f) {
            foreach ($l in [IO.File]::ReadAllLines($f)) {
                if ($l -match $pattern -and $matches[1] -ge $cut) { $keep.Add($l) }
            }
        }
    }
    , $keep
}
$tsAtStart = '^\{"t":"(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d)"'
$lines   = Read-Recent @("$dir\connections.log.old", "$dir\connections.log") '(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d)'   # first logger version
$records = Read-Recent @("$dir\netwatch.jsonl.old", "$dir\netwatch.jsonl") $tsAtStart
$manual  = Read-Recent @("$dir\speedchecks.jsonl") $tsAtStart                                                   # "Run speed check" button

$events = @(Get-WinEvent -FilterHashtable @{ LogName = 'System'; ProviderName = 'Tcpip'; Id = 4231, 4266, 4227; StartTime = (Get-Date).AddDays(-60) } -ErrorAction SilentlyContinue |
    ForEach-Object { [ordered]@{ time = $_.TimeCreated.ToString('yyyy-MM-ddTHH:mm:ss'); id = $_.Id } })

$head = [ordered]@{ generatedAt = (Get-Date).ToString('yyyy-MM-ddTHH:mm:ss'); platform = 'windows'; computer = $env:COMPUTERNAME; dataDir = $dir
                   lines = [string[]]$lines.ToArray(); events = $events }
$json = (ConvertTo-Json -InputObject $head -Depth 4 -Compress)
# append the already-JSON log lines without re-serialising them
$json = $json.Substring(0, $json.Length - 1) + ',"records":[' + ($records -join ',') + '],"manual":[' + ($manual -join ',') + ']}'
$tmp = "$out.tmp"
[IO.File]::WriteAllText($tmp, $json, (New-Object System.Text.UTF8Encoding $false))
Move-Item $tmp $out -Force                                     # atomic swap so the app never reads half a file

if ($Open) { Start-Process 'http://localhost:8686/' }
