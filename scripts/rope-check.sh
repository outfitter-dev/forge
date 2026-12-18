#!/usr/bin/env bash
# Reporting must never replace the native scan's exit status.
set -uo pipefail
repo_root="$(cd -- "$(dirname -- "$0")/.." && pwd)"
if { ! command -v rumdl >/dev/null 2>&1 || ! command -v lychee >/dev/null 2>&1; } && command -v mise >/dev/null 2>&1; then
  if mise_bins="$(mise -C "$repo_root" bin-paths rumdl lychee 2>/dev/null)" && [[ -n "$mise_bins" ]]; then
    while IFS= read -r dir; do
      [[ -n "$dir" ]] && PATH="${PATH}:${dir}"
    done <<< "$mise_bins"
    export PATH
  fi
fi
rope check "$@" --json | bun "${repo_root}/src/ropes-check-report.ts"
statuses=("${PIPESTATUS[@]}")
printf 'forge ropes scan_exit=%s report_exit=%s\n' "${statuses[0]}" "${statuses[1]}"
exit "${statuses[0]}"
