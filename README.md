# NetPulse

**A home network and computer health monitor for Windows and Mac, built by [MStack360](https://mstack360.com).**

NetPulse answers the questions people ask when the internet misbehaves. Is it my provider, my Wi-Fi or this computer? Which app is using all my data? What can I click to fix it?

It runs entirely on your own computer, opens in the browser at `http://localhost:8686`, and can be installed as an app. There is no account, no cloud service and no tracking.

## What you get

| Page | What it shows |
|---|---|
| **Overview** | Health score, live ping, speed gauge, trends, connection timeline with uptime, drops by cause, plain language insights |
| **Internet** | Speed against your plan, ping and drops, Wi-Fi signal, open connections, every drop with its likely cause |
| **Data** | Data used by time, app and network, with filters, comparisons, an allowance tracker and collection controls |
| **This PC** | Processor, memory, temperatures, top apps |
| **This Mac** | A summary of processor, memory, graphics, disk, heat and battery where every click opens the details, what is slowing it down, your own limits, and every app with Quit and Force quit. From the last 5 minutes to a year |
| **Devices** | Everything on your network, with names you choose and alerts for new devices |
| **Tools** | One click health check, quick fixes and deep dives, alerts |
| **History** | Event log and CSV reports you can send to your internet provider |

### Data page

* Periods from today to a full year, custom dates, billing cycle, and earlier or later buttons
* Filter by app, network and direction, and colour by app or network
* Bars, line, running total and an hour by hour heatmap. Click a bar to open that day
* Compare with the period before, show a table, export to CSV
* On Windows it reads the system's own usage history, so the last 60 days are there from the first minute, and NetPulse keeps them for as long as you choose
* On Mac it counts from the moment you install it, per app and per network. macOS hides Wi-Fi names, so you can name your networks yourself
* Controls for how often everything is measured, pause and resume, and a monthly allowance with a warning

### This Mac page

Made so that Activity Monitor can stay closed:

* Processor with every core, graphics, memory, disk and temperatures, updated every 2 seconds while the page is open
* The last hour is already there when you open it, so a slow moment can still be explained afterwards, with the app behind it
* A summary you can arrange yourself: choose the cards, pause it, and click anything to open its details
* Shows when the Mac was slow in the last day or week. Click a moment to see the minutes around it
* Your own limits for processor, memory, heat, free space and battery, used in the charts and the alerts
* Follow the apps you care about: what each one used over the last 24 hours, 7 days or 30 days
* Plain answers: what is slowing it down, whether it has enough memory, when the disk will be full
* Hour by hour maps of the last week
* Chip temperatures need a Mac with Apple silicon

### Quick fixes and deep dives

Jobs that normally take commands or a lot of clicking.

On Windows:

* **Internet:** reconnect Wi-Fi, clear DNS cache, fast DNS, new IP address, restart the network adapter, more network ports, keep USB Wi-Fi awake, reset network settings
* **Windows:** restart the taskbar, fix sound, unstick the printer, sync the clock, restart OneDrive, clear the Teams cache, clean temporary files, repair Windows Update, repair system files
* **Deep dives (read only):** who is using my internet, why is my PC slow, where is the delay, is my Wi-Fi channel crowded, who is holding connections, what is filling my disk, what has been crashing, what starts with Windows

On Mac:

* **Internet:** reconnect Wi-Fi, fresh start for Wi-Fi, clear DNS cache, fast DNS, new IP address
* **Mac:** restart Finder and Dock, fix sound, unstick the printer, sync the clock, restart OneDrive or Outlook, clear the Teams or browser cache, clean up old files, empty the Bin
* **Deep dives (read only):** why is my Mac slow, who is using my internet, where is the delay, is my Wi-Fi channel crowded, who is holding connections, full speed test, what is filling my disk, how is my battery, what keeps my Mac awake, what has been crashing, what starts with my Mac, is it up to date

Anything that deletes files shows the size first and asks.

## Install

Download or clone this repository into a folder you plan to keep.

### Windows 10 and 11

```powershell
powershell -ExecutionPolicy Bypass -File .\windows\install.ps1
```

No admin rights needed. This adds a scheduled task that measures in the background, starts the local service when you sign in, and puts a NetPulse shortcut on your desktop. Open it and choose **Install app**.

### Mac

Needs Python 3, which comes with Apple's command line tools (`xcode-select --install`).

```bash
bash mac/install.sh
```

Then open `http://localhost:8686` in Edge or Chrome and choose **Install app**, or use **File, Add to Dock** in Safari. The installer also puts a small NetPulse.app in your Applications folder, which opens the app and shows its alerts. Run the installer again after updating the files; your measurements stay.

To see which readings your Mac answers, add `--test`.

The Mac version is new. If something looks off on your Mac, please open an issue.

### Remove

Run `windows\uninstall.ps1` or `bash mac/uninstall.sh`. Your measurements stay unless you add `-RemoveData` on Windows or `--remove-data` on Mac.

## Privacy and security

* Measurements stay on your computer: `%LOCALAPPDATA%\NetPulse` on Windows, `~/Library/Application Support/NetPulse` on Mac
* The service answers only to this computer. Nothing on your network can reach it
* Other websites cannot trigger actions, and the service runs only the fixed list of actions in the code
* Anything that changes protected settings asks for permission through the Windows prompt or the Mac password dialog, every time
* To measure your connection, NetPulse pings `8.8.8.8` and `1.1.1.1`, and downloads a small test file from Cloudflare (or Hetzner as a backup) for speed checks. You choose how often, or switch them off

## How it is built

```
web/       The app: plain HTML, CSS and JavaScript, no frameworks, shared by Windows and Mac
           (mac.js and mac.css are loaded on the Mac only)
windows/   Background monitor, local service, data usage import and quick fixes in PowerShell
mac/       The same for Mac in one Python file, standard library only
```

## Built by MStack360

MStack360 is a Microsoft 365 consultancy and managed services provider. We help businesses with Microsoft 365 security, SharePoint, Teams, migrations, Power Platform automation and day to day IT support, in English, German and Arabic.

**Your Cloud. Our Expertise.**

* Website: [mstack360.com](https://mstack360.com)
* Email: [help@mstack360.com](mailto:help@mstack360.com)

Copyright 2026 MStack360.
