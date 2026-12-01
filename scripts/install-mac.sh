#!/bin/bash
# Builds JARVIS.app, installs it to /Applications, and launches it.
set -euo pipefail
cd "$(dirname "$0")/.."

npx electron-builder --mac --dir

APP_SRC="dist/mac-arm64/JARVIS.app"
APP_DST="/Applications/JARVIS.app"
[ -d "$APP_SRC" ] || { echo "Build output not found at $APP_SRC"; exit 1; }

# Quit a running copy first so files aren't replaced underneath it.
osascript -e 'tell application id "com.jarvis.studywidget" to quit' >/dev/null 2>&1 || true
sleep 1

# Move the previous version to the Trash (recoverable), then copy the new build in.
if [ -d "$APP_DST" ]; then
  osascript -e "tell application \"Finder\" to delete POSIX file \"$APP_DST\"" >/dev/null
fi
ditto "$APP_SRC" "$APP_DST"

open "$APP_DST"
echo "Installed and launched $APP_DST"
