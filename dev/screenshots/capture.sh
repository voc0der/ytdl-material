#!/usr/bin/env bash
#
# Regenerates docs/images/readme-home.png, the screenshot at the top of the README.
#
# Builds the frontend from the working tree, boots the server against a throwaway
# library of NASA videos (dev/screenshots/fixtures), and captures the home page in
# headless Chromium. Nothing it runs touches server/appdata or server/public: the
# build, the server copy and its data all live under the cache dir it prints.
#
# Not part of CI. See "Regenerating the README screenshot" in DEVELOPMENT.md.
#
# Usage: dev/screenshots/capture.sh               build, boot, capture, stop
#        dev/screenshots/capture.sh --skip-build  reuse the last frontend build
#        dev/screenshots/capture.sh --keep        leave the server running afterwards

set -euo pipefail

source "$(dirname "${BASH_SOURCE[0]}")/ensure-playwright.sh"

exec node capture.mjs "$@"
