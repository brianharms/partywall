#!/bin/bash
# Install the Partywall doorman as a launchd agent so photos get checked
# automatically whenever this Mac is awake — no terminal window needed.
set -euo pipefail
HERE="$(cd "$(dirname "$0")/.." && pwd)"
LABEL="industries.ritual.partywall-doorman"
PLIST_SRC="$HERE/launchd/$LABEL.plist"
PLIST_DST="$HOME/Library/LaunchAgents/$LABEL.plist"

[ -f "$HERE/moderator/.env" ] || { echo "moderator/.env missing (copy moderator/.env.example and fill it in)"; exit 1; }
mkdir -p "$HOME/Library/LaunchAgents"
sed -e "s|__REPO__|$HERE|g" -e "s|__HOME__|$HOME|g" "$PLIST_SRC" > "$PLIST_DST"
launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$PLIST_DST"
echo "doorman installed and running — log: ~/Library/Logs/partywall-doorman.log"
echo "uninstall with: scripts/doorman-uninstall.sh"
