#!/usr/bin/env bash
set -euo pipefail

# Keep candidate dependencies outside the production checkout and lockfile.
if [ "$#" -ne 2 ]; then
  echo 'Usage: scripts/qualify-ropes.sh /absolute/core.tgz /absolute/cli.tgz' >&2
  exit 2
fi
forge_source="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
consumer="$(mktemp -d "${TMPDIR:-/tmp}/forge-ropes-consumer.XXXXXX")"
mkdir -p "$consumer/qualification"
cp -R "$forge_source/src" "$consumer/src"
cp "$forge_source/qualification/ropes-consumer.ts" "$consumer/qualification/"
bun -e '
const [root, core, cli] = process.argv.slice(1);
if (!root || !core?.startsWith("/") || !cli?.startsWith("/")) throw new Error("Archive paths must be absolute");
await Bun.write(`${root}/package.json`, JSON.stringify({
  type: "module", dependencies: {"@ropes/core": `file:${core}`, "@ropes/cli": `file:${cli}`},
  overrides: {"@ropes/core": `file:${core}`}
}));
' "$consumer" "$1" "$2"
(
  cd "$consumer"
  BUN_INSTALL_CACHE_DIR="$consumer/cache" bun install --ignore-scripts
  bun qualification/ropes-consumer.ts
)
printf 'Controlled consumer retained at %s\n' "$consumer"
