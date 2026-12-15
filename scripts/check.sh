#!/usr/bin/env sh
# One-command check for the plugin. Regenerates the ignored .orca/types before type-checking,
# because a fresh clone does not carry them.
set -eu

cd "$(dirname "$0")/.."

orca plugin types .
orca plugin validate .
orca plugin test .
orca plugin check .

if command -v tsc >/dev/null 2>&1; then
  tsc -p .
else
  cache_root="${TMPDIR:-/tmp}/orca-usage-coach-npm"
  mkdir -p "$cache_root/cache" "$cache_root/logs"
  npm_config_cache="$cache_root/cache" npm_config_logs_dir="$cache_root/logs" \
    npx --yes -p typescript@5.9.3 tsc -p .
fi
