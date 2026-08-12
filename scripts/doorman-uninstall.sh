#!/bin/bash
# Stop the always-on doorman and remove its launchd agent.
set -euo pipefail
LABEL="industries.ritual.partywall-doorman"
launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
rm -f "$HOME/Library/LaunchAgents/$LABEL.plist"
echo "doorman agent removed — run moderator/run.sh to moderate manually"
