#!/usr/bin/env bash
#
# Runs the frontend's tests, prints the line coverage the README badge uses, and fails below
# 100%.
#
# The Tests workflow runs this in place of the plain test command, so a pull request that
# leaves a line uncovered fails -- see CONTRIBUTING.md.
#
# Usage: dev/coverage/coverage.sh

set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"

say() { printf '\033[0;36m==>\033[0m %s\n' "$*"; }
warn() { printf '\033[0;33m==>\033[0m %s\n' "$*" >&2; }

# The end of a failed run's log is enough locally, where the file is at hand. CI keeps no
# file, so print all of it there.
show_log() { if [ -n "${CI:-}" ]; then cat "$1" >&2; else tail -30 "$1" >&2; fi; }

# Files that are generated, are type declarations, or exist only to support the tests.
# None of them are things anyone can write a meaningful test for, and the ~140 generated
# api-types models would otherwise dominate the figure.
EXCLUDES=(
  --coverage-exclude 'src/api-types/**'
  --coverage-exclude 'src/**/*.d.ts'
  --coverage-exclude 'src/testing/**'
  --coverage-exclude 'src/test-setup.ts'
)

mkdir -p "$ROOT/coverage"
say "frontend (vitest + v8)"
cd "$ROOT"
npx ng test --watch=false --coverage \
  --coverage-include 'src/**/*.ts' \
  "${EXCLUDES[@]}" \
  --coverage-reporters lcovonly \
  > "$ROOT/coverage/frontend-run.log" 2>&1 || {
    show_log "$ROOT/coverage/frontend-run.log"
    warn "the run failed (full log: coverage/frontend-run.log)"
    exit 1
  }

exec node "$HERE/summarize.mjs"
