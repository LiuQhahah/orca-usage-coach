// Runs the pure analyzer and collector tests and the worker handler tests against deterministic
// fixtures. `orca plugin check` renders the panel with seeded storage.
import { assert, test } from 'orca/testing'
import type { JsonValue } from 'orca'
import type { OrcaWorkerApi } from 'orca/worker'
import { analyzeUsage } from './analyzer'
import { collectSnapshot } from './collector'
import { sampleReport, sampleSnapshot } from './fixtures'
import type { UsageSnapshot } from './protocol'

async function mountWith(
  collect: () => Promise<UsageSnapshot>,
  storage: Record<string, JsonValue> = {}
) {
  const { mockHost, mountWorker } = await import('orca/testing')
  const main = await import('./worker')
  const host = mockHost({ storage })
  return mountWorker(
    { default: (orca: OrcaWorkerApi) => main.default(orca, collect) },
    { host }
  )
}

test('scores five dimensions and turns evidence into next actions', () => {
  const report = sampleReport()
  assert.ok((report.score ?? -1) >= 0 && (report.score ?? -1) <= 100)
  assert.equal(report.dimensions.length, 5)
  assert.equal(
    report.dimensions.reduce((sum, dimension) => sum + dimension.weight, 0),
    100
  )
  const ids = report.recommendations.map((recommendation) => recommendation.id)
  assert.ok(ids.includes('automation-failing-auto-1'))
  assert.ok(ids.includes('duplicate-agents'))
  assert.ok(ids.includes('main-worktree-agents'))
  assert.ok(ids.includes('status-hygiene'))
  assert.ok(report.wins.length > 0)

  const critical = report.recommendations.find((item) => item.id === 'automation-failing-auto-1')
  assert.equal(critical?.severity, 'critical')
  assert.ok((critical?.detail ?? '').includes('Nightly dependency check'))
})

test('a tidier setup scores higher than the sample', () => {
  const healthy = sampleSnapshot()
  healthy.worktrees = healthy.worktrees
    .filter((worktree) => ['w-cedar', 'w-maple', 'w-docs'].includes(worktree.id))
    .map((worktree) => ({
      ...worktree,
      comment: 'handoff note',
      workspaceStatus: 'in-progress'
    }))
  healthy.agents = [
    {
      ...healthy.agents.find((agent) => agent.id === 'a-cedar-1')!,
      state: 'working'
    }
  ]
  healthy.automations[0].runs = [
    {
      number: 13,
      status: 'completed',
      error: '',
      errorCode: '',
      output: '',
      createdAt: healthy.generatedAt
    }
  ]
  healthy.repos = healthy.repos.map((repo) => ({
    ...repo,
    setup: 'npm install',
    archive: 'npm run clean'
  }))
  healthy.hosts = healthy.hosts.map((host) => ({ ...host, connected: true }))
  healthy.mcp = [{ name: 'notion', enabledForNewWorkspaces: true, enabledWorkspaceCount: 2 }]

  const report = analyzeUsage(healthy)
  const baseline = sampleReport()
  const score = report.score ?? -1
  const baselineScore = baseline.score ?? -1
  assert.ok(score > baselineScore, `${score} should beat ${baselineScore}`)
  assert.equal(
    report.recommendations.some((item) => item.id.startsWith('automation-failing')),
    false
  )
})

test('each failing automation gets its own recommendation and failure count', () => {
  const snapshot = sampleSnapshot()
  snapshot.automations.push({
    ...snapshot.automations[0],
    id: 'auto-2',
    name: 'Second failing check',
    agentId: 'pi',
    runs: [
      {
        number: 1,
        status: 'dispatch_failed',
        error: 'boom',
        errorCode: 'dispatch_failed',
        output: 'command not found: pi',
        createdAt: snapshot.generatedAt
      }
    ]
  })

  const report = analyzeUsage(snapshot)
  const first = report.recommendations.find((item) => item.id === 'automation-failing-auto-1')
  const second = report.recommendations.find((item) => item.id === 'automation-failing-auto-2')
  assert.ok(first)
  assert.ok(second)
  assert.equal(first?.severity, 'critical')
  assert.equal(second?.severity, 'high')
  assert.ok((first?.detail ?? '').includes('2 次失败'))
  assert.ok(!(first?.detail ?? '').includes('Second failing check'))
  assert.ok((second?.detail ?? '').includes('1 次失败'))
  assert.ok((second?.detail ?? '').includes('Second failing check'))
  assert.ok(!(second?.detail ?? '').includes('Nightly dependency check'))
})

test('collector maps Orca CLI payloads and survives one failing source', async () => {
  const runner = async (args: readonly string[]): Promise<unknown> => {
    const key = args.join(' ')
    if (key === 'worktree ps --limit 10000') {
      return {
        worktrees: [
          {
            worktreeId: 'w1',
            repo: 'demo',
            displayName: 'feature',
            path: '/tmp/demo-feature',
            workspaceKind: 'git',
            branch: 'refs/heads/feature',
            status: 'working',
            workspaceStatus: 'in-progress',
            isMainWorktree: false,
            liveTerminalCount: 2,
            lastActivityAt: 100
          }
        ]
      }
    }
    if (key === 'repo list') {
      return {
        repos: [
          {
            displayName: 'demo',
            path: '/tmp/demo',
            kind: 'git',
            hookSettings: { scripts: { setup: 'npm ci', archive: '' } },
            externalWorktreeVisibility: 'hide'
          }
        ]
      }
    }
    if (key === 'agent list') {
      return {
        agents: [
          {
            orcaSessionId: 's1',
            agent: 'dsh',
            kind: 'terminal',
            state: 'working',
            title: 'Build it',
            workspace: 'feature',
            repo: 'demo',
            hostId: 'local',
            updatedAt: 100
          }
        ]
      }
    }
    if (key === 'host list') {
      return { hosts: [{ name: 'this machine', kind: 'local', connected: true }] }
    }
    if (key === 'automations list') {
      return {
        automations: [
          {
            id: 'a1',
            name: 'Daily check',
            agentId: 'dsh',
            enabled: true,
            rrule: 'FREQ=DAILY',
            lastRunAt: 100
          }
        ]
      }
    }
    if (key === 'automations runs --id a1 --limit 6') {
      return {
        runs: [
          {
            runNumber: 2,
            status: 'dispatch_failed',
            error: 'watch timed out',
            outputSnapshot: { content: 'command not found: dsh' }
          }
        ]
      }
    }
    if (key === 'plugin list') {
      return {
        plugins: [
          {
            pluginKey: 'local.demo',
            name: 'Demo',
            version: '0.1.0',
            status: 'running',
            isDev: true,
            official: false,
            bundled: false,
            capabilities: ['storage:own']
          }
        ]
      }
    }
    if (key === 'mcp list') {
      return {
        servers: [{ name: 'notion', enabledForNewWorkspaces: true, enabledWorkspaceCount: 1 }]
      }
    }
    if (key === 'agent installed') {
      return { agents: [{ id: 'dsh' }, { id: 'pi' }] }
    }
    throw new Error(`unexpected command: ${key}`)
  }

  const snapshot = await collectSnapshot(runner)
  assert.equal(snapshot.worktrees.length, 1)
  assert.equal(snapshot.worktrees[0].name, 'feature')
  assert.equal(snapshot.worktrees[0].isMain, false)
  assert.equal(snapshot.worktrees[0].liveTerminals, 2)
  assert.equal(snapshot.repos[0].setup, 'npm ci')
  assert.equal(snapshot.agents[0].agent, 'dsh')
  assert.equal(snapshot.automations[0].runs[0].status, 'dispatch_failed')
  assert.ok(snapshot.automations[0].runs[0].output.includes('command not found'))
  assert.deepEqual(snapshot.installedAgents, ['dsh', 'pi'])
  assert.deepEqual(snapshot.warnings, [])
})

test('a failed source withholds the total score instead of scoring it as empty', () => {
  const snapshot = sampleSnapshot()
  snapshot.coverage = snapshot.coverage.map((item) =>
    item.id === 'worktrees'
      ? { ...item, status: 'failed' as const, detail: 'git unavailable' }
      : item
  )
  const report = analyzeUsage(snapshot)
  assert.equal(report.score, null)
  assert.equal(report.confidence, 'partial')
  assert.equal(report.dimensions.find((item) => item.id === 'workspace')?.score, null)
})

test('no usage is insufficient rather than a low score', () => {
  const snapshot = sampleSnapshot()
  snapshot.worktrees = []
  snapshot.agents = []
  snapshot.automations = []
  const report = analyzeUsage(snapshot)
  assert.equal(report.score, null)
  assert.equal(report.confidence, 'insufficient')
  assert.ok(report.dimensions.every((item) => item.score === null))
  assert.equal(report.recommendations.length, 0)
})

test('collector records a truncated page as partial coverage', async () => {
  const snapshot = await collectSnapshot(async (args) => {
    if (args.join(' ') === 'worktree ps --limit 10000') {
      return { worktrees: [], truncated: true, totalCount: 12000 }
    }
    return {}
  })
  const coverage = snapshot.coverage.find((item) => item.id === 'worktrees')
  assert.equal(coverage?.status, 'partial')
  assert.ok(snapshot.warnings.some((warning) => warning.includes('截断')))
})

test('collector reports a missing source as a warning', async () => {
  const snapshot = await collectSnapshot(async (args) => {
    if (args[0] === 'worktree') throw new Error('orca not found')
    return {}
  })
  assert.equal(snapshot.worktrees.length, 0)
  assert.ok(snapshot.warnings.some((warning) => warning.includes('工作区')))
})

test('worker serves the stored report without rescanning', async () => {
  const main = await import('./worker')
  const report = sampleReport()
  let scans = 0
  const worker = await mountWith(
    async () => {
      scans += 1
      return sampleSnapshot()
    },
    { [main.REPORT_KEY]: report }
  )
  const answer = await worker.request('usage.get')
  assert.equal(scans, 0)
  assert.equal(answer.score, report.score)
  assert.deepEqual(answer.dimensions.map((dimension) => dimension.id), report.dimensions.map((dimension) => dimension.id))
  await worker.deactivate()
})

test('a report stored with an older schema is rescanned', async () => {
  const main = await import('./worker')
  const old = { ...sampleReport(), schemaVersion: 0 }
  let scans = 0
  const worker = await mountWith(
    async () => {
      scans += 1
      return sampleSnapshot()
    },
    { [main.REPORT_KEY]: old }
  )
  await worker.request('usage.get')
  assert.equal(scans, 1)
  await worker.deactivate()
})

test('usage.get scans and stores a report when storage is empty', async () => {
  let scans = 0
  const worker = await mountWith(async () => {
    scans += 1
    return sampleSnapshot()
  })
  const answer = await worker.request('usage.get')
  assert.equal(scans, 1)
  assert.equal(answer.score, sampleReport().score)
  const second = await worker.request('usage.get')
  assert.equal(scans, 1)
  assert.equal(second.score, answer.score)
  await worker.deactivate()
})

test('usage.refresh rescans, replaces the stored report, and posts it to open panels', async () => {
  const main = await import('./worker')
  const stale = { ...sampleReport(), score: 0 }
  const worker = await mountWith(async () => sampleSnapshot(), {
    [main.REPORT_KEY]: stale
  })
  const answer = await worker.request('usage.refresh')
  assert.equal(answer.score, sampleReport().score)
  assert.notEqual(answer.score, stale.score)
  assert.deepEqual(worker.posts, [
    { event: 'usage.changed', payload: { report: answer } }
  ])
  const persisted = await worker.request('usage.get')
  assert.equal(persisted.score, answer.score)
  await worker.deactivate()
})
