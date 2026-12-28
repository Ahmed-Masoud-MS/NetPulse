#!/bin/bash
# NetPulse for macOS - installer (safe to run again, e.g. after the files were updated).
#   Run in Terminal:  bash "<this folder>/install.sh"          add --test to try every reading afterwards
# Copies the app into ~/Library/Application Support/NetPulse/app (macOS background jobs can't reliably
# read cloud-synced folders), then starts two background jobs with launchd:
#   - NetPulse monitor: measures around the clock, every 2 minutes (change it on the Data page)
#   - NetPulse service: the app at http://localhost:8686 (this Mac only)
# Your measurements and settings are kept.
set -euo pipefail

SRC="$(cd "$(dirname "$0")/.." && pwd)"
DATA="$HOME/Library/Application Support/NetPulse"
APP="$DATA/app"
NEW="$DATA/app.new"
AGENTS="$HOME/Library/LaunchAgents"
UID_NUM="$(id -u)"
MONITOR="com.mstack360.netpulse.monitor"
SERVER="com.mstack360.netpulse.server"

echo "NetPulse source: $SRC"
if ! /usr/bin/python3 -c 'import sys; assert sys.version_info >= (3, 8)' 2>/dev/null; then
  echo "Python 3 is needed. Run:  xcode-select --install   then run this installer again."
  exit 1
fi
PY="$(/usr/bin/python3 -c 'import sys; print(sys.executable)')"

# ---------- 1. copy to a side folder and check it, so a half-synced file never replaces a working app
echo "Copying files (if they are still in the cloud, OneDrive downloads them first)..."
rm -rf "$NEW"
mkdir -p "$NEW/web" "$NEW/mac" "$AGENTS"
for f in index.html app.js app.css data.js tools.js mac.js mac.css sw.js manifest.webmanifest icon.svg icon-192.png icon-512.png icon-maskable-512.png favicon.ico; do
  cp -f "$SRC/web/$f" "$NEW/web/$f"
  if [ ! -s "$NEW/web/$f" ]; then echo "web/$f is empty. Wait until OneDrive has finished syncing, then run this again."; exit 1; fi
done
cp -f "$SRC/mac/netpulse.py" "$NEW/mac/netpulse.py"
cp -f "$SRC/mac/makers.txt.gz" "$NEW/mac/makers.txt.gz" 2>/dev/null || true      # maker names for the Devices page; without it they are left out
if [ -f "$NEW/mac/makers.txt.gz" ] && ! gzip -t "$NEW/mac/makers.txt.gz" 2>/dev/null; then rm -f "$NEW/mac/makers.txt.gz"; echo "Note: the maker list is not fully synced yet; device makers are left out until the next install."; fi
if ! "$PY" -c 'import sys; compile(open(sys.argv[1], encoding="utf-8").read(), "netpulse.py", "exec")' "$NEW/mac/netpulse.py"; then
  echo "netpulse.py is damaged or not fully synced. Nothing was changed."
  exit 1
fi
version_of() { sed -n "s/^VERSION = '\(.*\)'.*/\1/p" "$1" 2>/dev/null | head -1; }
OLD_V="$(version_of "$APP/mac/netpulse.py" || true)"
NEW_V="$(version_of "$NEW/mac/netpulse.py" || true)"

# ---------- 2. stop the old jobs, swap the files
stop_agent() {
  launchctl bootout "gui/$UID_NUM/$1" 2>/dev/null || true
  for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do
    launchctl print "gui/$UID_NUM/$1" >/dev/null 2>&1 || return 0
    sleep 0.5
  done
}
stop_agent "$MONITOR"
stop_agent "$SERVER"
rm -rf "$APP"
mv "$NEW" "$APP"

# ---------- 3. NetPulse.app: opens the app, and shows alerts under the NetPulse name (made with Apple's own tools)
is_ours() { [ "$(plutil -extract CFBundleIdentifier raw -o - "$1/Contents/Info.plist" 2>/dev/null)" = "com.mstack360.netpulse" ]; }
LAUNCHER="$HOME/Applications/NetPulse.app"
# a web app saved from Safari can have the same name: leave it alone and keep ours with the data
if [ -e "$LAUNCHER" ] && ! is_ours "$LAUNCHER"; then LAUNCHER="$DATA/NetPulse.app"; fi
make_helper() {
  local helper="$LAUNCHER" tmp="$DATA/helper.applescript" plist
  mkdir -p "$(dirname "$helper")"
  cat > "$tmp" <<'SCRIPT'
on run
  set f to (POSIX path of (path to home folder)) & "Library/Application Support/NetPulse/notify.txt"
  set t to ""
  try
    set t to do shell script "cat " & quoted form of f & " && rm -f " & quoted form of f
  end try
  if t is "" then
    open location "http://localhost:8686/"
  else
    display notification (paragraph 2 of t) with title (paragraph 1 of t)
    delay 1
  end if
end run
SCRIPT
  rm -rf "$helper"
  osacompile -o "$helper" "$tmp" || return 1
  rm -f "$tmp"
  plist="$helper/Contents/Info.plist"
  plutil -replace CFBundleIdentifier -string "com.mstack360.netpulse" "$plist" || return 1
  plutil -replace CFBundleName -string "NetPulse" "$plist" || return 1
  plutil -replace LSUIElement -bool true "$plist" || return 1
  if sips -s format icns "$APP/web/icon-512.png" --out "$helper/Contents/Resources/applet.icns" >/dev/null 2>&1; then
    plutil -remove CFBundleIconName "$plist" >/dev/null 2>&1 || true
    rm -f "$helper/Contents/Resources/Assets.car"
  fi
  codesign --force --deep --sign - "$helper" >/dev/null 2>&1 || return 1
}
rm -f "$DATA/notify.txt"
HELPER=1
if ! make_helper; then
  HELPER=0
  rm -rf "$LAUNCHER"
fi

# ---------- 4. start the jobs
write_agent() {  # label, argument
  local label="$1" arg="$2"
  cat > "$AGENTS/$label.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>$label</string>
  <key>ProgramArguments</key><array><string>$PY</string><string>-u</string><string>$APP/mac/netpulse.py</string><string>$arg</string></array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>$DATA/$label.log</string>
  <key>StandardErrorPath</key><string>$DATA/$label.log</string>
</dict></plist>
PLIST
  for _ in 1 2 3 4 5; do
    if launchctl bootstrap "gui/$UID_NUM" "$AGENTS/$label.plist" 2>/dev/null; then return 0; fi
    sleep 2
  done
  echo "macOS did not start $label. Try again, or restart the Mac and run this once more."
  return 1
}
write_agent "$MONITOR" loop
write_agent "$SERVER" serve

printf "Starting"
OK=0
for _ in $(seq 1 30); do
  if curl -fs -o /dev/null --max-time 2 "http://localhost:8686/"; then OK=1; break; fi
  printf "."
  sleep 1
done
echo
if [ "$OK" != 1 ]; then
  echo "The NetPulse service did not answer within 30 seconds. Its last messages:"
  tail -5 "$DATA/$SERVER.log" 2>/dev/null || true
  exit 1
fi

if [ -n "$OLD_V" ]; then echo "OK  NetPulse $NEW_V is running (it was $OLD_V)."; else echo "OK  NetPulse $NEW_V is running."; fi
echo
echo "Open http://localhost:8686 in Chrome or Edge and click 'Install app' (Safari: File > Add to Dock)."
echo "The first check is ready after about 2 minutes."
if [ "$HELPER" = 1 ]; then
  echo "NetPulse.app opens it too: $LAUNCHER"
  echo "Alerts arrive from NetPulse. Press 'Send a test alert' on the Tools page once, and allow notifications when macOS asks."
else
  echo "Alerts arrive from Script Editor: allow them in System Settings > Notifications."
fi
if [ "${1:-}" = "--test" ]; then echo; "$PY" "$APP/mac/netpulse.py" selftest; fi
open "http://localhost:8686/" || true
