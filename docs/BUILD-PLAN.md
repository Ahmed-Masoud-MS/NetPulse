# NetPulse for Mac 2.0: build plan

Based on the audit in `NetPulse-mac-audit.md`. Status on 19 December 2026: all code is written, installed and being checked on the Mac (MacBook Air, Apple silicon, macOS 27.2.1). Fixes found on the Mac are in `CHANGELOG.md` under 2.0.1.

## Decisions

| Topic | Decision | Why |
|---|---|---|
| One app, two systems | Shared pages in `web/`. The Mac service adds `data-os="mac"`, `mac.css` and `mac.js` while serving them | Windows never receives Mac code, and each system shows only what works on it |
| Wording | The Mac text sits in `data-mac="..."` next to the Windows text in `index.html`. `data-win` marks Windows-only items | Both versions stay visible in one place |
| Timing | The monitor runs all the time (`netpulse.py loop`) and starts a check every 2 minutes | launchd used to skip every second start |
| Sleep | Sleep is noticed by comparing the normal clock with one that stops during sleep. Half a check is thrown away | Sleep must never look like a drop or missing data |
| Memory | Used, pressure and swap are measured separately. Only pressure counts for the score and the alert | A Mac fills its memory on purpose |
| Heat | macOS heat level and battery temperature. Since 2.2 also the chip, graphics and SSD in degrees | Apple silicon shares its sensors without a password. The 2.0 plan said only administrators can read them, which was wrong. Intel Macs do not share them |
| Data per app | Watched during every check and scaled to the real total of the network adapter. The rest goes under "System and unattributed" | Short-lived apps cannot be fully traced |
| Networks | Recognised by the router, with a name you can change | macOS hides Wi-Fi names from background tools |
| History | `history.db` (SQLite, part of Python) holds hourly figures for as long as you choose. Raw checks stay 7 days | Gives 30 day and 1 year charts without large files |
| Speed check | 10 MB from Cloudflare, or the same amount from Hetzner | Cloudflare refuses anything larger |
| Deleting | Every clean-up shows the size first and asks | Nothing disappears by surprise |

Not built, on purpose: forget and re-add Wi-Fi, delete iPhone backups, clear the Outlook or Safari cache.
Later: menu bar icon, rebuild Spotlight. Done in 2.1.0: maker names and online history for devices.
Not possible from the Mac: data used per device (only the router sees that traffic). Some routers share it; depends on the model.

## Phases

| # | Phase | Done when (on the Mac) | Code | Checked on a Mac |
|---|---|---|---|---|
| 1 | Correct numbers | A check every 2 minutes for an hour, memory within 5% of Activity Monitor, a sleep causes no drop | Yes | Partly: every 2 minutes over 26 minutes so far, no errors. Memory matches Activity Monitor (13.9 against 13.84 GB, swap and pressure colour the same) after a fix in 2.0.1. The lid test is still to do |
| 2 | Each system shows only its own things | No Windows wording on any Mac page, Windows pages unchanged | Yes | Mac side yes. The Windows pages cannot be checked on a Mac |
| 3 | Processor, memory and energy with history | Helpers are grouped under their app, pressure, swap and power use appear | Yes | Yes. NetPulse itself now uses 0.3% of the processor (it was a full core, fixed in 2.0.1) |
| 4 | Disk | Trend, health and "What is filling my disk?" work, blocked folders are named | Yes | Partly: health and the deep dive work, Downloads and Bin are named as blocked. The trend needs a few days of data |
| 5 | Data per app, networks told apart | App totals match the network total within 10% on a normal day | Yes | Partly: a 25 MB test file was counted once under the right app, a Wispr Flow update was traced correctly. A full normal day is still to come |
| 6 | Fixes, deep dives and alerts | Each one run once | Yes | Partly: all 11 read-only deep dives and the 3 "Check" buttons run and answered correctly. The full speed test and fixes that change something wait for the owner's OK |
| 7 | NetPulse.app and installer | A first install and a second install both work, the test alert arrives as NetPulse | Yes | Installer yes (five installs, data kept). The test alert arrived as NetPulse (confirmed by the owner) |

## Mac 2.2: live dashboards on the This Mac page

Request (20 December 2026): dashboards for processor, memory, disk and heat like the ones on the Internet page, better than Activity Monitor, so it no longer has to be opened.

| Activity Monitor | This Mac in 2.2 |
|---|---|
| Shows only now, and starts empty | The last 5 minutes and the last hour are already there when you open it, then 24 hours to 1 year |
| A spike is gone when you look | Names the app that was behind each busy moment of the last hour, day and week |
| No temperatures | Chip, graphics, SSD and battery in degrees, and when macOS slowed the Mac down |
| Numbers without meaning | Says in plain words what is slow, whether this Mac has enough memory, and when it is busiest |
| Disk totals per process | Reading and writing live, per app for the last minute, where free space is heading |
| Quit and force quit | The same, for apps only, always with a question first |

### Decisions

| Topic | Decision | Why |
|---|---|---|
| Layout | Six views on the This Mac page: Summary, Processor, Memory, Disk, Heat, Battery. One time range for all charts: Live, 1 hour, 24 hours, 7 days, 30 days, 1 year | One place to look, like the Internet page, without endless scrolling |
| Where live readings come from | A sampler in the local service: every 2 seconds while the page is open, every 15 seconds otherwise | The last hour is there at once, and it costs almost nothing while closed |
| The last hour | Kept in memory only. The 2 minute checks fill it after a restart | No constant writing to the disk |
| Cost | Kernel calls instead of new processes where possible. Target: under 1% of one core closed, under 8% of one core open | A monitor must not be the thing that slows the Mac down |
| Temperatures | Read in a helper process of its own | Apple does not document this part. If an update changes it, only the helper stops, not NetPulse |
| Disk per app | Own apps only; the rest shows as macOS and other | macOS shows other users' processes only to administrators |
| Quit | Only real apps from the Applications folders, from a list the service keeps itself. Force quit only after a second question | Nothing that macOS needs can be closed by mistake |
| Windows | Not affected: everything is in `mac/netpulse.py`, `web/mac.js` and `web/mac.css` | The shared pages stay as they are |

### Phases

| # | Phase | Done when (on the Mac) | Code | Checked on a Mac |
|---|---|---|---|---|
| 8 | Live readings | Processor, memory and disk move with Activity Monitor (within 5 points), cost stays under the target | Yes | Partly: processor within 1 point of the kernel figures Activity Monitor uses, at rest and under load. Disk counters match iostat; a 2 GB write and copy show up under dd and cp (fixed: apps that just ended kept their share). Cost fixed in 2.3: about 0.9% of one core closed, 2% open (was 1.9% closed). Memory against Activity Monitor still to check |
| 9 | Temperatures | Chip, SSD and battery show believable degrees that rise under load, or the page says they are not shared | Yes | Yes: chip 43 to 59 degrees under load and back to 44, SSD 37, battery 22. The helper also works on its own |
| 10 | Dashboards | All six views work in all six ranges, at desktop and phone width, light and dark, no script errors | Yes | No |
| 11 | Quit and force quit | A test app closes with each button, and an unsaved document still gets its question with Quit | Yes | No |
| 12 | History for the new readings | Temperatures and reading or writing show up in 24 hours after a day, in 7 days after a week | Yes | No |

Checked on Windows against a simulated Mac (sample data): all views in all ranges, light, dark and phone width, search, sorting, quit and force quit, no script errors. Only a real Mac can confirm the readings themselves, the temperatures and the cost. The steps are in `NetPulse-mac-2.2-check-prompt.md`.

Not built: fan speed (a MacBook Air has no fan), watts per chip part, quitting background processes that are not apps.

## Mac 2.3: Summary as a control room, with controls and tracking

Request (20 December 2026): the Summary must be a real dashboard that holds data and opens the details in the other views when clicked, with better controls and tracking.

### What was weak in 2.2

| Weak | In 2.3 |
|---|---|
| Summary showed six numbers with a small line | Each card has a real chart, the figures of the chosen time and what is behind them |
| Summary was always live | The time range works there too: Live to 1 year |
| A click always opened the top of a view | A click opens the chart that belongs to what you clicked, in the same time range |
| Nothing told you when it was slow | One strip per part for the last 24 hours or 7 days, and a list of what happened. A click opens that exact moment |
| Fixed limits | Your own limits, used by the charts, the list and the alerts |
| Apps could only be seen now or as a total | Every app has its own page, and apps you follow are recorded at every check |

### Decisions

| Topic | Decision | Why |
|---|---|---|
| Cards | Processor, Memory, Graphics, Disk, Heat, Battery. Show, hide and reorder them, also the strips, the list and the apps you follow | Not everyone needs the same cards. Kept in the browser |
| Zoom | A moment from the list or the strips opens as its own time range, with one button to leave it | Charts show the minutes around it instead of a whole day |
| Compare | 24 hours and longer show the same time before | A number alone does not say whether it is better or worse |
| Limits | Stored with the other settings of the service: processor, memory, heat, disk, battery, one busy app. Standard values equal the fixed ones of 2.2 | Alerts stay the same until you change them |
| Follow an app | Up to 8 apps, stored at every check even when they are quiet. Other apps are only stored while they are among the 8 biggest | A full history of every process would grow without end |
| Pause | Stops the page, not the measuring | You can look at a peak without it moving away |
| Back | The Back button returns to the Summary | A click into the details must be easy to undo |

### Phases

| # | Phase | Done when (on the Mac) | Code | Checked on a Mac |
|---|---|---|---|---|
| 13 | Summary cards | Every card shows a chart in all six ranges and opens the right part of the right view | Yes | Yes: six cards with charts in all six ranges, 252 clicks open the right view in the same range, Back button and "Back to Summary" return |
| 14 | Strips and "What happened" | Five minutes of heavy load on all cores show up after the next check, and a click opens that moment | Yes | No |
| 15 | Controls | Range, pause, choice of cards and limits work and are still there after a restart. An alert comes at your own limit | Yes | Partly: processor at 50% for 2 minutes gave one alert during 5 minutes of load, but it named the wrong app (the load had just ended). Pause, cards and restart still to check |
| 16 | Apps | Follow an app, close it, open it again: its page shows all three | Yes | No |

Checked on Windows against a simulated Mac (sample data): every click on a card, row, strip and event opens its own place and time, all six views in all six ranges on Apple silicon, Intel, a hot Mac and at phone width, limits and followed apps survive a reload, the checks use your own limits, no script errors. Only a real Mac can confirm the readings and the cost. The steps are in `NetPulse-mac-2.3-check-prompt.md`, together with what was still open for 2.2.

Not built: a separate window or menu bar icon for the Summary, limits per app, recording of every process.

## Mac 2.3.2: an Overview about the Mac

Request (27 December 2026): the Overview talked mostly about the internet. It should be about memory, processor, heat and performance, with the internet in one area that still has the speed check and its quality figures.

| Topic | Decision | Why |
|---|---|---|
| Shared files | Only `mac.js` and `mac.css` change. They move the shared parts of the Overview around while the page loads; the parts that are no longer shown stay hidden on the page, so the shared code keeps working | Windows is not touched, and no OneDrive clash with the Windows copy |
| Score | Mac health counts processor, memory, heat, and disk space once it is low. The internet has its own card | A dropping Wi-Fi link is not a slow Mac |
| Live card | The 15 second readings the service already takes, read through `/api/mac/glance`, which does not switch on the faster This Mac readings | An open Overview costs nothing extra |

| # | Phase | Done when (on the Mac) | Code | Checked on a Mac |
|---|---|---|---|---|
| 17 | Overview for the Mac | Health, live card, eight cards, strips, internet card, insights, events and apps fill in, every click opens the right place, light and dark, no script errors | Yes | Yes: all parts fill in, in dark and light and at 24 hours, 6 hours and 7 days. Cards, strip blocks, events and apps open the right view, time or app window, no script errors. Phone width only seen down to 500 pixels |

## Where things are

| File | What it does |
|---|---|
| `mac/netpulse.py` | Monitor, service, fixes and deep dives. `selftest` tries every reading once |
| `mac/install.sh`, `mac/uninstall.sh` | Install, update, remove |
| `web/mac.js`, `web/mac.css` | The This Mac page and everything that differs on macOS |
| `~/Library/Application Support/NetPulse` | Data on the Mac: `history.db`, `netwatch.jsonl`, `events.log`, `errors.log`, `selftest.txt`, `follow.json` (apps you follow) |

## Open on Windows

`windows/` was not changed. Two things there need the same fix: the speed check asks Cloudflare for 15 MB, which it now refuses, and the Hetzner fallback can download up to 100 MB (`windows/monitor.ps1` line 149, `windows/server.ps1` line 132).
