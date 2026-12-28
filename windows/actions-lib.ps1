# NetPulse - the list of quick fixes and deep dives shown on the Tools page.
# Dot-sourced by server.ps1 (to show the list) and actions.ps1 (to run one). Only ids in this list can ever run.

$NP_Actions = @(
    # ---- internet
    @{ id = 'reconnect';    group = 'Internet'; title = 'Reconnect Wi-Fi';        button = 'Reconnect'; desc = 'Leaves and rejoins your Wi-Fi. Fixes most stuck connections.'; confirm = 'Reconnect Wi-Fi now? The internet, calls and remote sessions pause for about 10 seconds.' }
    @{ id = 'flushdns';     group = 'Internet'; title = 'Clear DNS cache';        button = 'Clear';     desc = 'For websites that will not load or open the wrong page.'; admin = $true }
    @{ id = 'fastdns';      group = 'Internet'; title = 'Fast DNS';               button = 'Turn on';   desc = 'Looks up websites through Cloudflare and Google instead of your router.'; admin = $true; undo = 'autodns' }
    @{ id = 'renewip';      group = 'Internet'; title = 'Get a new IP address';   button = 'Renew';     desc = 'For "no internet" or IP conflict messages.'; admin = $true; confirm = 'Renew the IP address now? The internet pauses for a few seconds.' }
    @{ id = 'adapterreset'; group = 'Internet'; title = 'Restart network adapter'; button = 'Restart';  desc = 'Turns your Wi-Fi or network card off and on again.'; admin = $true; confirm = 'Restart the network adapter now? The internet pauses for about 15 seconds.' }
    @{ id = 'moreports';    group = 'Internet'; title = 'More network ports';     button = 'Turn on';   desc = 'Stops the "ports ran out" errors by giving apps about 45,000 ports instead of 16,000.'; admin = $true; undo = 'defaultports' }
    @{ id = 'usbawake';     group = 'Internet'; title = 'Keep USB Wi-Fi awake';   button = 'Turn on';   desc = 'Stops Windows putting USB adapters to sleep, a common cause of lag and drops.'; undo = 'usbsleep' }
    @{ id = 'netreset';     group = 'Internet'; title = 'Reset network settings'; button = 'Reset';     desc = 'Last resort: rebuilds the Windows network stack. Needs a restart after.'; admin = $true; confirm = 'Reset the Windows network stack? Custom DNS and fixed IP settings are cleared, and you need to restart the PC afterwards.' }
    # ---- windows
    @{ id = 'explorer';     group = 'Windows';  title = 'Restart taskbar and desktop'; button = 'Restart'; desc = 'For a frozen taskbar, Start menu or File Explorer. Open folder windows close.'; confirm = 'Restart File Explorer? Open folder windows will close. Your other apps stay open.' }
    @{ id = 'audio';        group = 'Windows';  title = 'Fix sound';               button = 'Restart';  desc = 'Restarts the Windows audio service when there is no sound.'; admin = $true }
    @{ id = 'printer';      group = 'Windows';  title = 'Unstick printer';         button = 'Clear';    desc = 'Clears stuck print jobs and restarts printing.'; admin = $true; confirm = 'Clear the print queue? Any waiting print jobs are deleted.' }
    @{ id = 'clock';        group = 'Windows';  title = 'Sync the clock';          button = 'Sync';     desc = 'For sign-in and certificate errors caused by a wrong clock.'; admin = $true }
    @{ id = 'onedrive';     group = 'Windows';  title = 'Restart OneDrive';        button = 'Restart';  desc = 'For files stuck on "syncing". Nothing is deleted or re-downloaded.' }
    @{ id = 'teamscache';   group = 'Windows';  title = 'Clear Teams cache';       button = 'Clear';    desc = 'For a slow, blank or looping Teams. Closes and reopens it.'; confirm = 'Close Teams and clear its cache? Do not do this during a call. Your chats and files are safe.' }
    @{ id = 'temppreview';  group = 'Windows';  title = 'Clean temporary files';   button = 'Check';    desc = 'Shows how much can go first. Only files older than 3 days.' }
    @{ id = 'wupdate';      group = 'Windows';  title = 'Repair Windows Update';   button = 'Repair';   desc = 'For updates that fail or hang. Windows downloads them again.'; admin = $true; confirm = 'Repair Windows Update? Downloaded updates are set aside and downloaded again.' }
    @{ id = 'sysrepair';    group = 'Windows';  title = 'Repair system files';     button = 'Repair';   desc = 'Runs DISM and SFC. Takes 10 to 30 minutes; you can keep working.'; admin = $true; confirm = 'Start the system file repair? It runs in the background for 10 to 30 minutes.' }
    # ---- deep dives (read only)
    @{ id = 'hogs';         group = 'Deep dives'; title = 'Who is using my internet?'; button = 'Look'; desc = 'Data used by each app in the last hour.' }
    @{ id = 'slow';         group = 'Deep dives'; title = 'Why is my PC slow?';        button = 'Look'; desc = 'What is using the processor, memory and disk right now.' }
    @{ id = 'route';        group = 'Deep dives'; title = 'Where is the delay?';       button = 'Trace'; desc = 'Follows your connection hop by hop: home, provider or beyond.' }
    @{ id = 'wifichan';     group = 'Deep dives'; title = 'Is my Wi-Fi channel crowded?'; button = 'Scan'; desc = 'Neighbouring networks on your channel, and a quieter one to try.' }
    @{ id = 'ports';        group = 'Deep dives'; title = 'Who is holding connections?'; button = 'Look'; desc = 'Apps holding the most ports, and recent "ports ran out" errors.' }
    @{ id = 'space';        group = 'Deep dives'; title = 'What is filling my disk?';  button = 'Look'; desc = 'Sizes of the usual suspects: temp, downloads, recycle bin, caches.' }
    @{ id = 'errors';       group = 'Deep dives'; title = 'What has been crashing?';   button = 'Look'; desc = 'App crashes, freezes and serious Windows errors from the last 7 days.' }
    @{ id = 'startup';      group = 'Deep dives'; title = 'What starts with Windows?'; button = 'Look'; desc = 'Apps that start when you sign in, and which are switched off.' }
    # ---- reached from a result or as the undo of another action (not listed on their own)
    @{ id = 'autodns';      hidden = $true; title = 'Automatic DNS'; admin = $true }
    @{ id = 'defaultports'; hidden = $true; title = 'Standard port range'; admin = $true }
    @{ id = 'usbsleep';     hidden = $true; title = 'USB power saving' }
    @{ id = 'tempclean';    hidden = $true; title = 'Clean temporary files' }
    @{ id = 'open-startup'; hidden = $true; title = 'Startup apps' }
    @{ id = 'open-storage'; hidden = $true; title = 'Storage settings' }
    @{ id = 'open-update';  hidden = $true; title = 'Windows Update' }
)

$NP_UsbSub = '2a737441-1930-4402-8d77-b2bebba308a3'; $NP_UsbSet = '48e6b7a6-50f5-4782-a5d4-53bb8f07e226'
function Get-UsbSleepOn {
    $q = powercfg /query SCHEME_CURRENT $NP_UsbSub $NP_UsbSet 2>$null | Select-String 'Current AC Power Setting Index:\s*0x([0-9a-f]+)'
    [bool]($q -and [Convert]::ToInt32($q.Matches[0].Groups[1].Value, 16) -ne 0)
}
function Get-PortCount([string]$proto) {
    # last number in the output = number of dynamic ports (works in any Windows language)
    $n = netsh int ipv4 show dynamicport $proto 2>$null | Select-String ':\s*(\d+)' | Select-Object -Last 1
    if ($n) { [int]$n.Matches[0].Groups[1].Value } else { 0 }
}
function Get-ActionList {
    $on = @{ fastdns = [bool](Get-DnsMode).fast; moreports = ((Get-PortCount 'udp') -gt 30000 -and (Get-PortCount 'tcp') -gt 30000); usbawake = -not (Get-UsbSleepOn) }
    foreach ($a in $NP_Actions) {
        if ($a.hidden) { continue }
        $o = [ordered]@{ id = $a.id; group = $a.group; title = $a.title; desc = $a.desc; button = $a.button; admin = [bool]$a.admin; confirm = $a.confirm }
        if ($a.undo) { $o.on = [bool]$on[$a.id]; $o.undo = $a.undo }
        $o
    }
}
