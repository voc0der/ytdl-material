#!/usr/bin/env bash
#
# Boots the app with more subscriptions than it checks at once and follows the checks as they
# take turns: the ring in the toolbar and its menu, the Subscriptions page, a subscription
# waiting its turn, and the limit in Settings. Screenshots each on the way. Offline: a stand-in
# for yt-dlp lists each channel for as long as the run wants.
#
# Not part of CI. See "Exercising the subscription checks" in DEVELOPMENT.md.
#
# Usage: dev/screenshots/checks.sh               build, boot, run, stop
#        dev/screenshots/checks.sh --skip-build  reuse the last frontend build
#        dev/screenshots/checks.sh --keep        leave the backend running afterwards

set -euo pipefail

source "$(dirname "${BASH_SOURCE[0]}")/ensure-playwright.sh"

exec node checks.mjs "$@"
