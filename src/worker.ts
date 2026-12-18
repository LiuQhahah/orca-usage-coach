// The plugin's worker. Orca starts it on the panel's first request and transpiles this file when
// it loads: no build step. The report is stored so a reopened panel paints immediately.
import type { OrcaWorkerApi } from 'orca/worker'
import { analyzeUsage } from './analyzer'
import { collectSnapshot } from './collector'
import { REPORT_SCHEMA_VERSION } from './protocol'
import type { UsageReport, UsageSnapshot } from './protocol'

export const REPORT_KEY = 'usage-report'

const DIMENSION_IDS = new Set([
  'workspace',
  'agents',
  'workflows',
  'automations',
  'infrastructure',
  'hygiene'
])
const WORKFLOW_IDS = new Set([
  'serial',
  'parallel-worktrees',
  'skill-pipeline',
  'verification-loop',
  'scheduled-automation',
  'bot-roles',
  'builtin-orchestration',
  'handoff'
])
const WORKFLOW_STATUSES = new Set(['detected', 'not-detected', 'unknown'])
const SEVERITIES = new Set(['critical', 'high', 'medium', 'low'])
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

function isFinding(value: unknown): boolean {
  return (
    isRecord(value) &&
    typeof value.id === 'string' &&
    typeof value.label === 'string' &&
    isNumber(value.points)
  )
}

function isDimension(value: unknown): boolean {
  return (
    isRecord(value) &&
    typeof value.id === 'string' &&
    DIMENSION_IDS.has(value.id) &&
    typeof value.label === 'string' &&
    (value.score === null || isNumber(value.score)) &&
    isNumber(value.weight) &&
    typeof value.summary === 'string' &&
    Array.isArray(value.findings) &&
    value.findings.every(isFinding)
  )
}

function isRecommendation(value: unknown): boolean {
  return (
    isRecord(value) &&
    typeof value.id === 'string' &&
    typeof value.severity === 'string' &&
    SEVERITIES.has(value.severity) &&
    typeof value.dimension === 'string' &&
    DIMENSION_IDS.has(value.dimension) &&
    typeof value.title === 'string' &&
    typeof value.detail === 'string' &&
    typeof value.action === 'string' &&
    (value.points === null || isNumber(value.points))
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

function isWorkflowPattern(value: unknown): boolean {
  return (
    isRecord(value) &&
    typeof value.id === 'string' &&
    WORKFLOW_IDS.has(value.id) &&
    typeof value.label === 'string' &&
    typeof value.status === 'string' &&
    WORKFLOW_STATUSES.has(value.status) &&
    isNumber(value.count) &&
    typeof value.summary === 'string' &&
    isStringArray(value.evidence)
  )
}

function isReport(value: unknown): value is UsageReport {
  if (!isRecord(value)) return false
  return (
    value.schemaVersion === REPORT_SCHEMA_VERSION &&
    isNumber(value.generatedAt) &&
    (value.score === null || isNumber(value.score)) &&
    typeof value.grade === 'string' &&
    typeof value.gradeLabel === 'string' &&
    typeof value.confidence === 'string' &&
    CONFIDENCES.has(value.confidence) &&
    typeof value.headline === 'string' &&
    Array.isArray(value.dimensions) &&
    value.dimensions.every(isDimension) &&
    Array.isArray(value.workflows) &&
    value.workflows.every(isWorkflowPattern) &&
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
