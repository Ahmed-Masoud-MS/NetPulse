# Changelog

## Mac 2.3.2 (27 December 2026, checked on a Mac: MacBook Air, Apple silicon, macOS 27.2.1)

**The Overview is about the Mac now**
* Mac health: the score counts processor, memory and heat (and disk space when it runs low), with one ring each and a plain sentence on what slowed the Mac down
* Live card: processor and chip temperature now, the last hour of processor and memory pressure, graphics, swap, load, battery and the busiest app, plus a memory gauge with where the memory goes (apps, macOS, squeezed, cached, free)
* Eight cards: processor, memory in use, memory pressure, swap, chip temperature, graphics, free disk space, battery. A click opens the matching view on the This Mac page
* "When was it slow?": processor, memory and heat strips for the chosen range, with the processor peak, time under memory strain, hottest chip and time slowed by heat. A click on a block opens that moment
* The internet in one card: speed gauge and speed check, live ping, uptime, Wi-Fi and router, drops, ping, jitter, loss, lag spikes and the connection strip
* Smart insights put the Mac first and the internet in one line. "What happened" lists busy spells, tight memory, heat, disk and battery, with the drops as one line. Busiest apps can be sorted by processor or memory and open the app's own page
* The live card reads what the service already measures every 15 seconds (`/api/mac/glance`), so an open Overview adds no work

## Mac 2.3.0 (20 December 2026, checked on a Mac: MacBook Air, Apple silicon, macOS 27.2.1)

**Fixed while checking on the Mac**
* Cost: every 2 minute check started a new `top` for energy per app, which cost more than everything else together. One `top` now keeps running and reports once per check (with checks more than 3 minutes apart each check still starts its own). The open page does the same every 30 seconds, with one short reading when it opens so energy shows within seconds
* Cost: memory, disk reading and writing, and graphics load now come straight from the kernel and the device registry instead of starting `vm_stat`, `sysctl` and `ioreg` every 15 seconds. With the page closed, graphics load, free disk space and Low Power Mode are asked every 1 to 2 minutes. Measured: NetPulse uses about 0.9% of one core with the page closed (was 1.9%) and about 2% with it open
* Battery temperature was empty: macOS 27 no longer reports it with the other battery figures. It now comes from the battery's own sensors

**Summary on the This Mac page is now a control room**
* Six cards with a real chart each: Processor, Memory, Graphics, Disk, Heat, Battery. Each shows its state, the average and highest, the same time before, and the apps behind it
* The time range works on the Summary too: Live, 1 hour, 24 hours, 7 days, 30 days or 1 year
* A click on a chart or a row opens the matching chart in the other views, in the same time range. "Back to Summary" and the Back button of the browser bring you back
* "When was it slow?" shows one strip per part for the last 24 hours or 7 days. "What happened" lists the busy moments with the app behind them, with filters. A click on either opens that exact moment

**Controls**
* Pause holds the page still while the measuring goes on
* Cards: choose which ones you see and in which order
* Limits and alerts: your own limits for processor, memory, heat, free disk space, battery and one busy app. The charts, the list and the alerts use them. The standard values are the ones used until now

**Tracking**
* A page per app: processor, memory and internet data it used, for 24 hours, 7 days or 30 days
* Follow up to 8 apps. They are recorded at every check, also while they are quiet

## Mac 2.2.0 (20 December 2026, checked on a Mac: MacBook Air, Apple silicon, macOS 27.2.1)

**Fixed while checking on the Mac**
* Disk use per app forgot an app as soon as it closed, so a copy that had just finished vanished from "the last minute". Apps that ended in the last minute now keep their share

**This Mac is now six live dashboards**, meant to replace Activity Monitor: Summary, Processor, Memory, Disk, Heat and Battery. Each one shows the last 5 minutes live, 1 hour, 24 hours, 7 days, 30 days or 1 year.

* Live readings every 2 seconds while the page is open. The last hour is already there when you open it
* Processor: every core on its own, graphics, and the busiest moments with the app that was behind each one
* Memory: where it goes, how much moves between memory and disk, and whether this Mac has enough memory for the way you use it
* Disk: reading and writing live, the app that uses it most, where free space is heading, how much was written since the last restart
* Heat: temperatures of chip, graphics, SSD and battery on Macs with Apple silicon, what is warming it up, and how long macOS slowed the Mac down in the last 7 days
* Battery: power use, charge, health, and what was lost while asleep
* Hour by hour maps of the last 7 days: when the Mac is busy, short of memory or warm
* Apps: find an app by name, disk use of the last minute, and Quit or Force quit. Both ask first, and only real apps can be closed, never parts of macOS
* The 2 minute checks now also keep temperatures, reading and writing, so those charts fill up from today

**Corrected**
* A hot Mac that macOS was already slowing down could be stored as only "Warm", so no alert came. The page, the checks and the alerts now use the same level
* The plan said macOS gives chip temperatures only to administrators. On Apple silicon they can be read without a password, through a way Apple does not document. It runs in a helper of its own, so a macOS update that changes it cannot stop NetPulse

## Mac 2.1.0 (19 December 2026)

**New on the Devices page**
* Maker names (Huawei, TP-Link, Apple, Samsung and so on) from the first part of each device's address, also used to name unknown devices. Phones and laptops that use a private address have no maker, so none is shown. The list ships with the app (`mac/makers.txt.gz`, from the public IEEE register) and works without internet
* Online history: every scan is remembered for 35 days. Each device shows the last 24 hours hour by hour, and how long it was online today and in the last 7 days. Hours without a scan (Mac asleep or away) show as empty, not as offline

Data used by each device cannot be measured from the Mac: that traffic goes straight to the router and never passes the Mac.

## Mac 2.0.1 (19 December 2026, first run on a Mac)

**Fixed**
* The live panel said "Offline" and "No reply" about 4 times in 10 while the internet was fine. With one ping, macOS sometimes prints the spread as "nan", and the reading was thrown away
* Battery health and wear were empty: inside the battery data macOS writes `"Key"=value` without spaces
* Devices page showed devices from other networks the Mac had joined, and this Mac several times (macOS changes its private Wi-Fi address). It now shows only the current network; the others are kept for when the Mac returns there
* NetPulse kept one processor core fully busy during every check. nettop, which counts data per app, reads its input for key presses and never waits when that input is empty (/dev/null). It now gets an open pipe that stays silent: a 2 minute check went from about 180 to well under 1 processor second
* Data used by an app that had already closed showed under a cut name such as "Google Chrome H". Those names are now matched to their app
* Memory used now matches the "Memory Used" line in Activity Monitor (everything except free memory and Cached Files). It was the sum of app, wired and compressed memory, which read about 5% lower
* "spotlightknowledged" now counts as Spotlight indexing
* "Memory is tight" now explains why one app can hold more than the memory in use (part of it is squeezed or moved to disk)

## Mac 2.0.0 (19 December 2026, not yet checked on a Mac)

**Fixed**
* A check every 2 minutes instead of every 4
* Time asleep or switched off is shown as such, never as a drop or missing data
* Memory used is measured, not calculated from memory pressure
* No more invented processor speed
* Speed checks use Cloudflare again, and the backup server is held to 10 MB
* Data used is right with a VPN on, after sleep, and when switching between Wi-Fi and cable
* A low battery shows as a warning in the health check
* Devices that left are no longer shown as online

**New**
* This Mac page: what is slowing it down, apps by processor, memory, energy and data, and charts for up to a year
* Battery health, power use, battery temperature, disk health, and when the disk will be full
* Data used per app, and networks you can name yourself
* Fixes: fresh start for Wi-Fi, printer, clock, OneDrive, Outlook, Teams cache, browser cache, old files, Bin, quit a heavy app
* Deep dives: who uses my internet, Wi-Fi channel, full speed test, battery, what keeps my Mac awake, crashes, startup items, updates
* Alerts come from NetPulse: app stuck at full power, memory under strain, heat, worn battery, disk filling up
* NetPulse.app in Applications, a safer installer, and `netpulse.py selftest`

**Shared pages**
* `web/` can show different wording and items per system. The Windows version looks and works as before
