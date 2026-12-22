// `orca plugin check` renders the panel with the worker on a fresh host. Seed the stored report
// so check is fast and deterministic instead of waiting for the real Orca CLI.
import { defineCheck } from 'orca/testing'
import { healthyReport, sampleReport } from './fixtures'

const report = sampleReport()
const healthy = healthyReport()

export default defineCheck({
  sample: { storage: { 'usage-report': report } },
  healthy: { storage: { 'usage-report': healthy } }
})
