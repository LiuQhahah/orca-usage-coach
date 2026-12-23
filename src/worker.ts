// The plugin's worker. Orca starts it on the panel's first request and transpiles this file when
// it loads: no build step. The report is stored so a reopened panel paints immediately.
import type { OrcaWorkerApi } from 'orca/worker'
import { analyzeUsage } from './analyzer'
import { collectSnapshot } from './collector'
import { REPORT_SCHEMA_VERSION } from './protocol'
import type { DimensionId, OptionalCapabilityId, UsageReport, UsageSnapshot } from './protocol'

export const REPORT_KEY = 'usage-report'

const CRITERION_IDS = new Map(Object.entries({
  isolation: ['isolation-non-main', 'isolation-one-session'],
  supervision: ['supervision-hooks', 'supervision-no-blocked', 'supervision-multi-agent'],
  delivery: ['delivery-linked-context', 'delivery-stage-signal'],
  setup: ['setup-hooks', 'setup-shared-paths', 'setup-archive'],
  hygiene: ['hygiene-checkpoints', 'hygiene-stale', 'hygiene-inactive']
} satisfies Record<DimensionId, string[]>))
const OPTIONAL_CAPABILITY_IDS: OptionalCapabilityId[] = [
  'automations',
  'mcp',
  'bots',
  'orchestration',
  'remote',
  'plugins'
]
const OPTIONAL_CAPABILITY_STATUSES = new Set(['configured', 'none', 'unknown'])
const CRITERION_STATUSES = new Set(['met', 'partial', 'unmet', 'not-applicable'])
const DIMENSION_IDS = [...CRITERION_IDS.keys()]
const RECOMMENDATION_DIMENSIONS = new Set([...DIMENSION_IDS, 'optional'])
const SEVERITIES = new Set(['critical', 'high', 'medium', 'low'])
const GRADES = new Set(['A', 'B', 'C', 'D', 'NA'])
const CONFIDENCES = new Set(['complete', 'partial', 'insufficient'])
const COVERAGE_STATUSES = new Set(['ok', 'partial', 'failed'])

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string')
}

function hasExactIds(value: unknown, ids: readonly string[]): value is (Record<string, unknown> & { id: string })[] {
  if (!Array.isArray(value) || value.length !== ids.length) return false
  const remaining = new Set(ids)
  for (const item of value) {
    if (!isRecord(item) || typeof item.id !== 'string' || !remaining.delete(item.id)) return false
  }
  return remaining.size === 0
}

function isDocLink(value: unknown): boolean {
  return isRecord(value) && typeof value.title === 'string' && typeof value.url === 'string'
}

function isCriterion(value: Record<string, unknown>): boolean {
  return (
    typeof value.label === 'string' &&
    typeof value.status === 'string' &&
    CRITERION_STATUSES.has(value.status) &&
    isNumber(value.earned) &&
    isNumber(value.points) &&
    typeof value.evidence === 'string' &&
    isDocLink(value.doc)
  )
}

function isDimension(value: Record<string, unknown> & { id: string }): boolean {
  const ids = CRITERION_IDS.get(value.id)
  return (
    ids !== undefined &&
    typeof value.label === 'string' &&
    (value.score === null || isNumber(value.score)) &&
    isNumber(value.weight) &&
    typeof value.summary === 'string' &&
    Array.isArray(value.docs) &&
    value.docs.every(isDocLink) &&
    hasExactIds(value.criteria, ids) &&
    value.criteria.every(isCriterion)
  )
}

function isOptionalCapability(value: Record<string, unknown>): boolean {
  return (
    typeof value.label === 'string' &&
    typeof value.status === 'string' &&
    OPTIONAL_CAPABILITY_STATUSES.has(value.status) &&
    typeof value.summary === 'string' &&
    typeof value.warning === 'string' &&
    isDocLink(value.doc)
  )
}

function isRecommendation(value: unknown): boolean {
  return (
    isRecord(value) &&
    typeof value.id === 'string' &&
    typeof value.severity === 'string' &&
    SEVERITIES.has(value.severity) &&
    typeof value.dimension === 'string' &&
    RECOMMENDATION_DIMENSIONS.has(value.dimension) &&
    typeof value.title === 'string' &&
    typeof value.detail === 'string' &&
    typeof value.action === 'string' &&
    (value.points === null || isNumber(value.points)) &&
    isDocLink(value.doc)
  )
}

function isMetric(value: unknown): boolean {
  return (
    isRecord(value) &&
    typeof value.label === 'string' &&
    typeof value.value === 'string'
  )
}

function isCoverage(value: unknown): boolean {
  return (
    isRecord(value) &&
    typeof value.id === 'string' &&
    typeof value.label === 'string' &&
    typeof value.status === 'string' &&
    COVERAGE_STATUSES.has(value.status) &&
    typeof value.detail === 'string'
  )
}

function isReport(value: unknown): value is UsageReport {
  if (!isRecord(value)) return false
  return (
    value.schemaVersion === REPORT_SCHEMA_VERSION &&
    isNumber(value.generatedAt) &&
    (value.score === null || isNumber(value.score)) &&
    typeof value.grade === 'string' &&
    GRADES.has(value.grade) &&
    typeof value.gradeLabel === 'string' &&
    typeof value.confidence === 'string' &&
    CONFIDENCES.has(value.confidence) &&
    typeof value.headline === 'string' &&
    hasExactIds(value.dimensions, DIMENSION_IDS) &&
    value.dimensions.every(isDimension) &&
    hasExactIds(value.optionalCapabilities, OPTIONAL_CAPABILITY_IDS) &&
    value.optionalCapabilities.every(isOptionalCapability) &&
    Array.isArray(value.recommendations) &&
    value.recommendations.every(isRecommendation) &&
    isStringArray(value.wins) &&
    Array.isArray(value.metrics) &&
    value.metrics.every(isMetric) &&
    isStringArray(value.warnings) &&
    Array.isArray(value.coverage) &&
    value.coverage.every(isCoverage)
  )
}

type CollectSnapshot = () => Promise<UsageSnapshot>

async function scan(orca: OrcaWorkerApi, collect: CollectSnapshot): Promise<UsageReport> {
  const snapshot = await collect()
  const report = analyzeUsage(snapshot)
  await orca.storage.set(REPORT_KEY, report)
  return report
}

export default function activate(
  orca: OrcaWorkerApi,
  collect: CollectSnapshot = collectSnapshot
): void {
  orca.panels.handle('usage.get', async () => {
    const stored = await orca.storage.get(REPORT_KEY)
    if (isReport(stored)) return stored
    return scan(orca, collect)
  })

  orca.panels.handle('usage.refresh', async () => {
    try {
      const report = await scan(orca, collect)
      orca.panels.post('usage.changed', { report })
      return report
    } catch (error) {
      orca.log(`usage scan failed: ${error instanceof Error ? error.message : String(error)}`)
      throw error
    }
  })
}
