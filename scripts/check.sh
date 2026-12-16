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
  set -- tsc
else
  # npx in this workspace cannot write ~/.npm (sandbox denies it and the error
  # misleadingly suggests chown); keep npm's cache and logs under TMPDIR.
  cache_root="${TMPDIR:-/tmp}/orca-usage-coach-npm"
  mkdir -p "$cache_root/cache" "$cache_root/logs"
  export npm_config_cache="$cache_root/cache"
  export npm_config_logs_dir="$cache_root/logs"
  set -- npx --yes -p typescript@5.9.3 tsc
fi
"$@" -p .
