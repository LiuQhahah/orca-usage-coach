#!/usr/bin/env sh
# One-command check for the plugin. Regenerates the ignored .orca/types before type-checking,
# because a fresh clone does not carry them.
set -eu

cd "$(dirname "$0")/.."

readme_commands() {
  awk '
    /^```sh$/ { inside = 1; next }
    /^```$/ { inside = 0; next }
    inside { print }
  ' "$1"
}

if [ "$(grep -c '^## ' README.md)" -ne "$(grep -c '^## ' README.zh-CN.md)" ]; then
  echo "README.md and README.zh-CN.md must have the same number of sections." >&2
  exit 1
fi
if [ "$(readme_commands README.md)" != "$(readme_commands README.zh-CN.md)" ]; then
  echo "README.md and README.zh-CN.md must have identical shell command blocks." >&2
  exit 1
fi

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
"$@" -p . --noEmit --noUnusedLocals --noUnusedParameters
