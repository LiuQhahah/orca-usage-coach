// The plugin's worker. Orca starts it on the panel's first request and transpiles this file when
// it loads: no build step. The report is stored so a reopened panel paints immediately.
import type { OrcaWorkerApi } from 'orca/worker'
import { analyzeUsage } from './analyzer'
import { collectSnapshot } from './collector'
import { REPORT_SCHEMA_VERSION } from './protocol'
import type { UsageReport, UsageSnapshot } from './protocol'

export const REPORT_KEY = 'usage-report'

function isReport(value: unknown): value is UsageReport {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const report = value as Partial<UsageReport>
  return (
    report.schemaVersion === REPORT_SCHEMA_VERSION &&
    (report.score === null || typeof report.score === 'number') &&
    Array.isArray(report.dimensions) &&
    Array.isArray(report.recommendations) &&
    Array.isArray(report.warnings) &&
    Array.isArray(report.coverage)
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
