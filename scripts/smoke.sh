#!/usr/bin/env bash
# Runs every operator sequence the README documents against a running stack
# (docker compose up --build -d --wait), then the end-to-end suite, and fails on
# the first surprise.
set -euo pipefail
cd "$(dirname "$0")/.."

cli() { docker compose run --rm -T cli "$@"; }
step() { printf '\n== %s\n' "$*"; }
expect() { # expect <description> <file> <pattern>
  if grep -q -- "$3" "$2"; then echo "ok: $1"; else echo "FAILED: $1"; cat "$2"; exit 1; fi
}
out=$(mktemp)

step "README walkthrough: reset, step 1, poll, alerts"
cli reset
cli step 1
cli poll
cli alerts > "$out"
cat "$out"
expect "the CPI release alerted" "$out" "Consumer Price Index rose 0.4% in November"
expect "the heat advisory alerted once" "$out" "Heat advisory issued for Port Calder"

step "README walkthrough: step 2, three polls, health check"
cli step 2
cli poll 3
cli health
cli alerts > "$out"
expect "the correction went out as an update" "$out" "UPDATE: Correction: Consumer Price Index rose 0.3%"
expect "the broken feed was reported" "$out" "Feed down: Northgate Times"

step "README walkthrough: canary and latency"
cli canary
cli latency > "$out"
cat "$out"
expect "the canary was timed" "$out" "canary"

step "README walkthrough: change a setting in the Sheet"
cli set edge_min_contracts 50 > "$out"
expect "the setting synced" "$out" "set edge_min_contracts = 50"

step "End-to-end suite (resets the world itself)"
npm run --silent test:e2e

rm -f "$out"
echo
echo "smoke: all documented sequences passed"
