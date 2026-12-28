#!/bin/bash
# NetPulse for macOS - uninstaller. Stops and removes the background jobs, the app files and the alert helper.
# Measurements in ~/Library/Application Support/NetPulse are kept unless you run:  bash uninstall.sh --remove-data
UID_NUM="$(id -u)"
DATA="$HOME/Library/Application Support/NetPulse"
for label in com.mstack360.netpulse.monitor com.mstack360.netpulse.server; do
  launchctl bootout "gui/$UID_NUM/$label" 2>/dev/null || true
  rm -f "$HOME/Library/LaunchAgents/$label.plist"
done
rm -rf "$DATA/app" "$DATA/app.new" "$DATA/NetPulse.app"
APP="$HOME/Applications/NetPulse.app"            # only ours, never a web app saved from Safari under the same name
if [ "$(plutil -extract CFBundleIdentifier raw -o - "$APP/Contents/Info.plist" 2>/dev/null)" = "com.mstack360.netpulse" ]; then rm -rf "$APP"; fi
if [ "${1:-}" = "--remove-data" ]; then rm -rf "$DATA"; echo "Data removed."; fi
echo "NetPulse removed. (If you installed the app from the browser, remove it like any app.)"
