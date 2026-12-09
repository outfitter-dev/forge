#!/usr/bin/env bash
# Reporting must never replace the native scan's exit status.
set -uo pipefail
rope check "$@" --json | bun "$(dirname "$0")/../src/ropes-check-report.ts"
statuses=("${PIPESTATUS[@]}")
printf 'forge ropes scan_exit=%s report_exit=%s\n' "${statuses[0]}" "${statuses[1]}"
exit "${statuses[0]}"
