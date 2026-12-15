// `orca plugin check` renders the panel with the worker on a fresh host. Seed the stored report
// so check is fast and deterministic instead of waiting for the real Orca CLI.
import { defineCheck } from 'orca/testing'
import { sampleReport } from './fixtures'

const report = sampleReport()
const healthy = {
  ...report,
  score: 88,
  grade: 'A' as const,
  gradeLabel: '优秀',
  headline: 'Orca 使用成熟度很高，保持当前的节奏。',
  recommendations: report.recommendations.slice(0, 2)
}

export default defineCheck({
  sample: { storage: { 'usage-report': report } },
  healthy: { storage: { 'usage-report': healthy } }
})
