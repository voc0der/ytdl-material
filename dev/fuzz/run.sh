#!/usr/bin/env bash
# Tries every property in server/src/properties for FUZZTIME each (a duration such as 10s or
# 2m; default 10s), on inputs that are new each time. A failure prints the smallest input that
# still fails: add it to the property's tests with the fix, and it runs with them from then on.
set -euo pipefail
cd "$(dirname "$0")/../../server"

FUZZTIME="${FUZZTIME:-10s}"
if [[ ! "$FUZZTIME" =~ ^([1-9][0-9]*)(s|m)$ ]]; then
  echo "FUZZTIME has to be a duration such as 30s or 2m, not '$FUZZTIME'." >&2
  exit 1
fi
seconds="${BASH_REMATCH[1]}"
if [ "${BASH_REMATCH[2]}" = m ]; then
  seconds=$((seconds * 60))
fi

echo "Fuzzing each property for $FUZZTIME."
FUZZ_SECONDS="$seconds" exec cargo test --locked --bin ytdl-material properties::
