#!/bin/bash
# Partywall doorman — run this during the party so photos get checked.
cd "$(dirname "$0")" && exec /usr/bin/python3 moderate.py "$@"
