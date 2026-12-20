#!/usr/bin/env bash
# Remove Weft from this laptop: stop Station, remove its macOS LaunchAgent, the extension code and
# the how-to-use skill. ~/.weft (configuration, phone access policy, pairing keys, logs) is kept;
# delete it yourself if you also want that gone.
set -euo pipefail
dest="$HOME/.copilot/extensions/weft"
skill="$HOME/.copilot/skills/weft-how-to-use"

# 1. Stop Station through the installed CLI (also ends its worker), when it is still installed.
if [ -f "$dest/weft.mjs" ] && command -v node >/dev/null 2>&1; then
  node "$dest/weft.mjs" stop >/dev/null 2>&1 || echo "Station did not stop cleanly; removing its service anyway."
fi

# 2. macOS: unload and delete the Station LaunchAgent.
if [ "$(uname -s)" = "Darwin" ]; then
  launchctl bootout "gui/$(id -u)/dev.weft.station" >/dev/null 2>&1 || true
  plist="$HOME/Library/LaunchAgents/dev.weft.station.plist"
  if [ -f "$plist" ]; then
    rm -f "$plist"
    echo "Removed $plist"
  fi
fi

# 3. Installed code and skill.
for path in "$dest" "$skill"; do
  if [ -e "$path" ]; then
    rm -rf "$path"
    echo "Removed $path"
  else
    echo "Nothing to remove at $path"
  fi
done
echo "Kept $HOME/.weft (configuration, pairing keys, logs). Delete it to remove that data too."