#!/usr/bin/env sh
# Read-only live smoke: compile the pure core and print the current local Orca report summary.
set -eu

cd "$(dirname "$0")/.."
orca plugin types . >/dev/null

out="${TMPDIR:-/tmp}/orca-usage-coach-live"
rm -rf "$out"
mkdir -p "$out"

cat > "$out/tsconfig.json" <<TSCONFIG
{
  "extends": "$(pwd)/.orca/types/tsconfig.json",
  "compilerOptions": {
    "noEmit": false,
    "outDir": "$out",
    "module": "CommonJS",
    "moduleResolution": "Node",
    "allowImportingTsExtensions": false
  },
  "include": [
    "$(pwd)/src/analyzer.ts",
    "$(pwd)/src/collector.ts",
    "$(pwd)/src/repo-config.ts",
    "$(pwd)/src/worktree-index.ts",
    "$(pwd)/src/protocol.ts",
    "$(pwd)/src/node-shims.d.ts"
  ]
}
TSCONFIG

if command -v tsc >/dev/null 2>&1; then
  set -- tsc
else
  cache_root="${TMPDIR:-/tmp}/orca-usage-coach-npm"
  mkdir -p "$cache_root/cache" "$cache_root/logs"
  export npm_config_cache="$cache_root/cache"
  export npm_config_logs_dir="$cache_root/logs"
  set -- npx --yes -p typescript@5.9.3 tsc
fi
"$@" -p "$out/tsconfig.json"

node - "$out" <<'NODE'
const path = require('node:path')
const root = process.argv[2]
const { collectSnapshot } = require(path.join(root, 'collector.js'))
const { analyzeUsage } = require(path.join(root, 'analyzer.js'))

;(async () => {
  const report = analyzeUsage(await collectSnapshot())
  console.log(
    JSON.stringify(
      {
        score: report.score,
        grade: report.grade,
        confidence: report.confidence,
        dimensions: report.dimensions.map((dimension) => ({
          id: dimension.id,
          score: dimension.score,
          weight: dimension.weight
        })),
        criteria: report.dimensions.flatMap((dimension) =>
          dimension.criteria.map((item) => ({
            id: item.id,
            status: item.status,
            earned: item.earned,
            points: item.points
          }))
        ),
        optionalCapabilities: report.optionalCapabilities.map((item) => ({
          id: item.id,
          status: item.status
        })),
        recommendations: report.recommendations.map((item) => ({
          id: item.id,
          dimension: item.dimension,
          points: item.points
        })),
        warnings: report.warnings
      },
      null,
      2
    )
  )
})().catch((error) => {
  console.error(error)
  process.exit(1)
})
NODE
