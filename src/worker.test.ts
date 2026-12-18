// Runs the pure analyzer and collector tests and the worker handler tests against deterministic
// fixtures. `orca plugin check` renders the panel with seeded storage.
import { assert, test } from 'orca/testing'
import type { JsonValue } from 'orca'
import type { OrcaWorkerApi } from 'orca/worker'
import { analyzeUsage } from './analyzer'
import { collectSnapshot } from './collector'
import { sampleReport, sampleSnapshot } from './fixtures'
import { parseIssueStatus, scanWorkflowArtifacts } from './workflow-artifacts'
import type { ArtifactFs } from './workflow-artifacts'
import type { DimensionId, SourceId, UsageSnapshot } from './protocol'

function emptyProfileSource(key: string): unknown | undefined {
  if (key === 'bot list') return { bots: [] }
  if (key === 'orchestration run-list --limit 100') return { runs: [] }
  if (key === 'orchestration inbox --limit 100') return { messages: [] }
  return undefined
}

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

test('scores six dimensions and turns evidence into next actions', () => {
  const report = sampleReport()
  assert.ok((report.score ?? -1) >= 0 && (report.score ?? -1) <= 100)
  assert.equal(report.dimensions.length, 6)
  assert.equal(
    report.dimensions.reduce((sum, dimension) => sum + dimension.weight, 0),
    100
  )
  assert.equal(report.workflows.length, 8)
  assert.equal(
    report.workflows.filter((workflow) => workflow.status === 'detected').length,
    8
  )
  const ids = report.recommendations.map((recommendation) => recommendation.id)
  assert.ok(ids.includes('automation-failing-auto-1'))
  assert.ok(ids.includes('duplicate-agents'))
  assert.ok(ids.includes('main-worktree-agents'))
  assert.ok(ids.includes('status-hygiene'))
  assert.ok(ids.includes('workflow-queue-stalled'))
  assert.ok(ids.includes('workflow-gates-pending'))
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

test('automation points and summary use each automation own run list', () => {
  const baseline = analyzeUsage(sampleSnapshot())
  const baselineFirst = baseline.recommendations.find(
    (item) => item.id === 'automation-failing-auto-1'
  )
  assert.ok(baselineFirst)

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
  assert.equal(first.points, baselineFirst.points)
  assert.ok(second.points !== null)
  assert.ok(second.points > 0)

  const summary = report.dimensions.find((item) => item.id === 'automations')?.summary ?? ''
  assert.ok(summary.includes('Nightly dependency check 2 次'))
  assert.ok(summary.includes('Second failing check 1 次'))
  assert.ok(!summary.includes('失败 3 次'))
})

test('a session with a repo does not fall back to another repo same-name worktree', () => {
  const snapshot = sampleSnapshot()
  const alpha = { ...snapshot.worktrees.find((worktree) => worktree.id === 'w-cedar')! }
  alpha.id = 'w-alpha'
  alpha.repo = 'repo-a'
  alpha.name = 'alpha'
  const shared = { ...snapshot.worktrees.find((worktree) => worktree.id === 'w-maple')! }
  shared.id = 'w-shared'
  shared.repo = 'repo-b'
  shared.name = 'shared'
  snapshot.worktrees = [alpha, shared]
  snapshot.agents = [
    {
      ...snapshot.agents.find((agent) => agent.id === 'a-cedar-1')!,
      id: 'a-unresolved',
      repo: 'repo-a',
      workspace: 'shared',
      worktreeId: '',
      state: 'working'
    }
  ]

  const report = analyzeUsage(snapshot)
  assert.equal(report.dimensions.find((item) => item.id === 'workspace')?.score, null)
  assert.notEqual(report.dimensions.find((item) => item.id === 'agents')?.score, null)
  assert.notEqual(report.dimensions.find((item) => item.id === 'hygiene')?.score, null)
  assert.ok(report.warnings.some((warning) => warning.includes('无法匹配到工作区')))
})

test('duplicate repo and workspace pairs stay unresolved', () => {
  const snapshot = sampleSnapshot()
  const base = snapshot.worktrees.find((worktree) => worktree.id === 'w-cedar')!
  snapshot.worktrees = [
    { ...base, id: 'w-one', repo: 'same-repo', name: 'duplicate' },
    { ...base, id: 'w-two', repo: 'same-repo', name: 'duplicate' }
  ]
  snapshot.agents = [
    {
      ...snapshot.agents.find((agent) => agent.id === 'a-cedar-1')!,
      id: 'a-duplicate',
      repo: 'same-repo',
      workspace: 'duplicate',
      worktreeId: '',
      state: 'working'
    }
  ]

  const report = analyzeUsage(snapshot)
  assert.equal(report.dimensions.find((item) => item.id === 'workspace')?.score, null)
})

test('duplicate sessions are grouped by worktree id and avoid claiming concurrent writes', () => {
  const snapshot = sampleSnapshot()
  const cedar = snapshot.worktrees.find((worktree) => worktree.id === 'w-cedar')!
  snapshot.worktrees = [cedar]
  snapshot.agents = [
    {
      ...snapshot.agents.find((agent) => agent.id === 'a-cedar-1')!,
      id: 'a-first',
      workspace: 'cedar',
      repo: 'metrics-db',
      worktreeId: 'w-cedar',
      state: 'working'
    },
    {
      ...snapshot.agents.find((agent) => agent.id === 'a-cedar-2')!,
      id: 'a-second',
      workspace: 'renamed-elsewhere',
      repo: 'metrics-db',
      worktreeId: 'w-cedar',
      state: 'working'
    }
  ]

  const report = analyzeUsage(snapshot)
  const duplicate = report.recommendations.find((item) => item.id === 'duplicate-agents')
  assert.ok(duplicate)
  assert.ok((duplicate.detail ?? '').includes('cedar×2'))
  assert.ok(!(duplicate.detail ?? '').includes('同时写入时'))
  assert.ok(!(duplicate.action ?? '').includes('只保留一个写者'))
})

test('wins are withheld when their source is partial', () => {
  const automationPartial = sampleSnapshot()
  automationPartial.coverage = automationPartial.coverage.map((item) =>
    item.id === 'automations' ? { ...item, status: 'partial' as const, detail: 'truncated' } : item
  )
  const automationReport = analyzeUsage(automationPartial)
  assert.equal(
    automationReport.wins.some((win) => win.includes('定时自动化')),
    false
  )

  const worktreesPartial = sampleSnapshot()
  worktreesPartial.coverage = worktreesPartial.coverage.map((item) =>
    item.id === 'worktrees' ? { ...item, status: 'partial' as const, detail: 'truncated' } : item
  )
  const worktreeReport = analyzeUsage(worktreesPartial)
  assert.equal(
    worktreeReport.wins.some((win) => win.includes('非 main worktree')),
    false
  )
})

test('infrastructure score is withheld when active repo sources are partial', () => {
  const snapshot = sampleSnapshot()
  snapshot.coverage = snapshot.coverage.map((item) =>
    item.id === 'worktrees' ? { ...item, status: 'partial' as const, detail: 'truncated' } : item
  )

  const report = analyzeUsage(snapshot)
  assert.equal(report.score, null)
  assert.equal(report.dimensions.find((item) => item.id === 'infrastructure')?.score, null)
  assert.equal(
    report.recommendations.some((item) => item.dimension === 'infrastructure'),
    false
  )
})

test('partial or failed sources withhold every dependent dimension and recommendation', () => {
  const sourceDimensions: Record<SourceId, readonly DimensionId[]> = {
    worktrees: ['workspace', 'agents', 'workflows', 'hygiene', 'infrastructure'],
    agents: ['workspace', 'agents', 'workflows', 'hygiene', 'infrastructure'],
    automations: ['automations'],
    'automation-runs': ['automations'],
    repos: ['infrastructure'],
    hosts: ['infrastructure'],
    mcp: ['infrastructure'],
    plugins: [],
    bots: [],
    orchestration: [],
    'orchestration-mail': [],
    artifacts: ['workflows']
  }

  for (const status of ['partial', 'failed'] as const) {
    for (const [source, withheld] of Object.entries(sourceDimensions) as [
      SourceId,
      readonly DimensionId[]
    ][]) {
      const snapshot = sampleSnapshot()
      snapshot.coverage = snapshot.coverage.map((item) =>
        item.id === source ? { ...item, status, detail: 'test gap' } : item
      )

      const report = analyzeUsage(snapshot)
      for (const dimension of report.dimensions) {
        assert.equal(
          dimension.score === null,
          withheld.includes(dimension.id),
          `${source} ${status}: ${dimension.id} score`
        )
      }
      for (const recommendation of report.recommendations) {
        assert.equal(
          withheld.includes(recommendation.dimension),
          false,
          `${source} ${status}: ${recommendation.id}`
        )
      }
      assert.equal(report.score === null, withheld.length > 0, `${source} ${status}: total score`)
      assert.equal(report.confidence, 'partial', `${source} ${status}: confidence`)
    }
  }
})

test('recommends creating an isolated worktree when only main worktrees exist', () => {
  const snapshot = sampleSnapshot()
  snapshot.worktrees = snapshot.worktrees.filter((worktree) => worktree.isMain)
  snapshot.agents = [
    {
      ...snapshot.agents.find((agent) => agent.id === 'a-atlas')!,
      state: 'working'
    }
  ]

  const report = analyzeUsage(snapshot)
  const recommendation = report.recommendations.find(
    (item) => item.id === 'no-non-main-worktrees'
  )
  assert.ok(recommendation)
  assert.ok((recommendation.action ?? '').includes('orca worktree create'))
})

test('recommends starting an agent and handling unread worktrees', () => {
  const snapshot = sampleSnapshot()
  snapshot.agents = snapshot.agents.map((agent) => ({ ...agent, state: 'done' }))
  snapshot.worktrees = snapshot.worktrees.map((worktree) => ({ ...worktree, unread: true }))

  const report = analyzeUsage(snapshot)
  const noActive = report.recommendations.find((item) => item.id === 'agent-no-active')
  const unread = report.recommendations.find((item) => item.id === 'workspace-unread')
  assert.ok(noActive)
  assert.ok(unread)
  assert.ok((unread.action ?? '').includes('--read'))
})

test('stale workspace cleanup advice starts with a preview', () => {
  const snapshot = sampleSnapshot()
  snapshot.worktrees = snapshot.worktrees.map((worktree) =>
    worktree.id === 'w-maple'
      ? { ...worktree, status: 'active', lastActivityAt: snapshot.generatedAt - 10 * 24 * 60 * 60 * 1000 }
      : worktree
  )

  const report = analyzeUsage(snapshot)
  const recommendation = report.recommendations.find((item) => item.id === 'stale-workspaces')
  assert.ok(recommendation)
  assert.ok((recommendation.action ?? '').startsWith('orca workspace cleanup preview --json'))
})

test('collector merges embedded worktree agents and fills missing agent fields', async () => {
  const snapshot = await collectSnapshot(async (args) => {
    if (args.join(' ') === 'worktree ps --limit 10000') {
      return {
        worktrees: [
          {
            worktreeId: 'w1',
            repo: 'demo',
            hostId: 'h1',
            displayName: 'feature',
            isMainWorktree: false,
            agents: [
              { orcaSessionId: 's1', agentType: 'codex', state: 'waiting', taskTitle: 'Review' },
              { orcaSessionId: 's2', agent: 'codex', title: 'Build' }
            ]
          }
        ]
      }
    }
    if (args.join(' ') === 'agent list') {
      return {
        agents: [{ orcaSessionId: 's1', agent: 'dsh', state: 'working' }]
      }
    }
    const empty = emptyProfileSource(args.join(' '))
    if (empty !== undefined) return empty
    return {}
  })

  const merged = snapshot.agents.find((agent) => agent.id === 's1')
  const embedded = snapshot.agents.find((agent) => agent.id === 's2')
  assert.equal(snapshot.agents.length, 2)
  assert.equal(merged?.worktreeId, 'w1')
  assert.equal(merged?.workspace, 'feature')
  assert.equal(merged?.repo, 'demo')
  assert.equal(merged?.hostId, 'h1')
  assert.equal(embedded?.title, 'Build')
  assert.equal(embedded?.worktreeId, 'w1')
})

test('collector records automation-runs coverage when automations list fails', async () => {
  const snapshot = await collectSnapshot(async (args) => {
    if (args.join(' ') === 'automations list') throw new Error('automations unavailable')
    const empty = emptyProfileSource(args.join(' '))
    if (empty !== undefined) return empty
    return {}
  })
  const coverage = snapshot.coverage.find((item) => item.id === 'automation-runs')
  assert.ok(coverage)
  assert.equal(coverage.status, 'failed')
})

test('collector maps Orca CLI payloads and survives one failing source', async () => {
  const runner = async (args: readonly string[]): Promise<unknown> => {
    const key = args.join(' ')
    if (key === 'worktree ps --limit 10000') {
      return {
        worktrees: [
          {
            worktreeId: 'w1',
            repoId: 'demo-repo',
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
            id: 'demo-repo',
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
    if (key === 'automations runs --id a1 --limit 100') {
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
    const empty = emptyProfileSource(key)
    if (empty !== undefined) return empty
    throw new Error(`unexpected command: ${key}`)
  }

  const snapshot = await collectSnapshot(runner)
  assert.equal(snapshot.worktrees.length, 1)
  assert.equal(snapshot.worktrees[0].name, 'feature')
  assert.equal(snapshot.worktrees[0].isMain, false)
  assert.equal(snapshot.worktrees[0].liveTerminals, 2)
  assert.equal(snapshot.worktrees[0].repoId, 'demo-repo')
  assert.equal(snapshot.repos[0].id, 'demo-repo')
  assert.equal(snapshot.repos[0].setup, 'npm ci')
  assert.equal(snapshot.agents[0].agent, 'dsh')
  assert.equal(snapshot.automations[0].runs[0].status, 'dispatch_failed')
  assert.ok(snapshot.automations[0].runs[0].output.includes('command not found'))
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
    const empty = emptyProfileSource(args.join(' '))
    if (empty !== undefined) return empty
    return {}
  })
  const coverage = snapshot.coverage.find((item) => item.id === 'worktrees')
  assert.equal(coverage?.status, 'partial')
  assert.ok(snapshot.warnings.some((warning) => warning.includes('截断')))
})

test('collector reports a missing source as a warning', async () => {
  const snapshot = await collectSnapshot(async (args) => {
    if (args[0] === 'worktree') throw new Error('orca not found')
    const empty = emptyProfileSource(args.join(' '))
    if (empty !== undefined) return empty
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

test('main worktree advice counts sessions per worktree', () => {
  const snapshot = sampleSnapshot()
  const atlas = snapshot.agents.find((agent) => agent.id === 'a-atlas')!
  snapshot.agents.push(
    { ...atlas, id: 'a-atlas-2', state: 'working' },
    {
      ...atlas,
      id: 'a-data',
      workspace: 'main',
      repo: 'data-platform',
      worktreeId: 'w-data',
      state: 'working'
    }
  )

  const report = analyzeUsage(snapshot)
  const recommendation = report.recommendations.find(
    (item) => item.id === 'main-worktree-agents'
  )
  assert.ok(recommendation)
  assert.ok((recommendation.detail ?? '').includes('Atlas×2'))
  assert.ok((recommendation.detail ?? '').includes('main×1'))
})

test('remote host advice uses the supported host rm command', () => {
  const report = sampleReport()
  const recommendation = report.recommendations.find((item) => item.id === 'remote-hosts')
  assert.ok(recommendation)
  assert.ok(
    (recommendation.action ?? '').includes('orca host rm --host ssh:<target-id>')
  )
  assert.ok(!(recommendation.action ?? '').includes('orca host rm <name>'))
})

test('a missing coverage entry makes its dependent dimension unavailable', () => {
  const snapshot = sampleSnapshot()
  snapshot.coverage = snapshot.coverage.filter((item) => item.id !== 'mcp')

  const report = analyzeUsage(snapshot)
  assert.equal(
    report.dimensions.find((item) => item.id === 'infrastructure')?.score,
    null
  )
  assert.equal(report.score, null)
  assert.equal(report.confidence, 'partial')
})

test('collector follows automation run pagination until nextCursor is exhausted', async () => {
  const calls: string[] = []
  const snapshot = await collectSnapshot(async (args) => {
    const key = args.join(' ')
    calls.push(key)
    if (key === 'automations list') {
      return {
        automations: [{ id: 'a1', name: 'Daily check', enabled: true }]
      }
    }
    if (key === 'automations runs --id a1 --limit 100') {
      return {
        runs: [
          { runNumber: 2, status: 'completed', error: '', createdAt: 20 },
          { runNumber: 1, status: 'dispatch_failed', error: 'boom', createdAt: 10 }
        ],
        nextCursor: 'page-2'
      }
    }
    if (key === 'automations runs --id a1 --limit 100 --cursor page-2') {
      return {
        runs: [{ runNumber: 0, status: 'dispatch_failed', error: 'older', createdAt: 0 }],
        nextCursor: null
      }
    }
    if (key === 'worktree ps --limit 10000') return { worktrees: [] }
    if (key === 'repo list') return { repos: [] }
    if (key === 'agent list') return { agents: [] }
    if (key === 'host list') return { hosts: [] }
    if (key === 'plugin list') return { plugins: [] }
    if (key === 'mcp list') return { servers: [] }
    const empty = emptyProfileSource(key)
    if (empty !== undefined) return empty
    return {}
  })

  const runs = snapshot.automations[0]?.runs ?? []
  assert.equal(runs.length, 3)
  assert.deepEqual(
    runs.map((run) => run.number),
    [2, 1, 0]
  )
  const coverage = snapshot.coverage.find((item) => item.id === 'automation-runs')
  assert.equal(coverage?.status, 'ok')
  assert.equal(snapshot.warnings.length, 0)
  assert.equal(
    calls.filter((call) => call.startsWith('automations runs')).length,
    2
  )
})

test('automation scoring uses the six most recent runs', () => {
  const snapshot = sampleSnapshot()
  const automation = snapshot.automations[0]
  const makeRun = (number: number, status: string, error: string, ageDays: number) => ({
    number,
    status,
    error,
    errorCode: '',
    output: '',
    createdAt: snapshot.generatedAt - ageDays * 24 * 60 * 60 * 1000
  })
  automation.runs = [
    ...Array.from({ length: 6 }, (_, index) =>
      makeRun(100 - index, 'completed', '', index)
    ),
    makeRun(1, 'dispatch_failed', 'old failure', 30)
  ]

  const report = analyzeUsage(snapshot)
  assert.equal(
    report.recommendations.some((item) => item.id === 'automation-failing-auto-1'),
    false
  )
})

test('collector marks malformed payloads and missing run pages as failed', async () => {
  const snapshot = await collectSnapshot(async (args) => {
    const key = args.join(' ')
    if (key === 'automations list') {
      return { automations: [{ id: 'a1', name: 'Daily check' }] }
    }
    if (key === 'automations runs --id a1 --limit 100') {
      return {
        runs: [{ runNumber: 1, status: 'completed', error: '', createdAt: 10 }],
        nextCursor: 'page-2'
      }
    }
    if (key === 'automations runs --id a1 --limit 100 --cursor page-2') return {}
    if (key === 'agent list') return {}
    if (key === 'worktree ps --limit 10000') return { worktrees: [] }
    if (key === 'repo list') return { repos: [] }
    if (key === 'host list') return { hosts: [] }
    if (key === 'plugin list') return { plugins: [] }
    if (key === 'mcp list') return { servers: [] }
    const empty = emptyProfileSource(key)
    if (empty !== undefined) return empty
    return {}
  })

  assert.equal(snapshot.coverage.find((item) => item.id === 'agents')?.status, 'failed')
  assert.ok(snapshot.warnings.some((warning) => warning.includes('Agent 会话 返回格式异常')))
  const runsCoverage = snapshot.coverage.find((item) => item.id === 'automation-runs')
  assert.equal(runsCoverage?.status, 'failed')
  assert.ok(snapshot.warnings.some((warning) => warning.includes('缺少 runs 数组')))
})

test('collector marks malformed rows as partial coverage', async () => {
  const snapshot = await collectSnapshot(async (args) => {
    const key = args.join(' ')
    if (key === 'worktree ps --limit 10000') {
      return { worktrees: [{ repo: 'broken-without-id' }] }
    }
    if (key === 'repo list') return { repos: [] }
    if (key === 'agent list') return { agents: [] }
    if (key === 'host list') return { hosts: [] }
    if (key === 'automations list') return { automations: [] }
    if (key === 'plugin list') return { plugins: [] }
    if (key === 'mcp list') return { servers: [] }
    const empty = emptyProfileSource(key)
    if (empty !== undefined) return empty
    return {}
  })
  assert.equal(snapshot.coverage.find((item) => item.id === 'worktrees')?.status, 'partial')
  assert.ok(snapshot.warnings.some((warning) => warning.includes('1 条记录无法解析')))
})

test('worker rescans a same-schema report whose nested fields are malformed', async () => {
  const main = await import('./worker')
  const broken = {
    ...sampleReport(),
    dimensions: [{ id: 'workspace' }]
  } as unknown as JsonValue
  let scans = 0
  const worker = await mountWith(
    async () => {
      scans += 1
      return sampleSnapshot()
    },
    { [main.REPORT_KEY]: broken }
  )
  const answer = await worker.request('usage.get')
  assert.equal(scans, 1)
  assert.equal(answer.dimensions.length, 6)
  await worker.deactivate()
})

test('worktree resolution scopes duplicate ids and names by host', () => {
  const snapshot = sampleSnapshot()
  const base = snapshot.worktrees.find((worktree) => worktree.id === 'w-cedar')!
  snapshot.worktrees = [
    { ...base, id: 'w-shared', hostId: 'h2', repo: 'repo-b', name: 'shared' },
    { ...base, id: 'w-shared', hostId: 'h1', repo: 'repo-a', name: 'shared' }
  ]
  snapshot.agents = [
    {
      ...snapshot.agents[0],
      id: 'a-h1',
      hostId: 'h1',
      worktreeId: 'w-shared',
      repo: '',
      workspace: 'shared',
      state: 'working'
    },
    {
      ...snapshot.agents[1],
      id: 'a-h2',
      hostId: 'h2',
      worktreeId: 'w-shared',
      repo: '',
      workspace: 'shared',
      state: 'working'
    }
  ]

  const byIdReport = analyzeUsage(snapshot)
  assert.notEqual(byIdReport.dimensions.find((item) => item.id === 'workspace')?.score, null)
  assert.ok(!byIdReport.recommendations.some((item) => item.id === 'duplicate-agents'))

  snapshot.agents = snapshot.agents.map((agent) => ({ ...agent, worktreeId: '' }))
  const byNameReport = analyzeUsage(snapshot)
  assert.notEqual(byNameReport.dimensions.find((item) => item.id === 'workspace')?.score, null)
})

test('active sessions count the repo of their resolved worktree', () => {
  const snapshot = sampleSnapshot()
  const atlas = snapshot.agents.find((agent) => agent.id === 'a-atlas')!
  atlas.repo = ''
  const report = analyzeUsage(snapshot)
  const recommendation = report.recommendations.find((item) => item.id === 'repo-setup-hooks')
  assert.ok(recommendation)
  assert.ok(recommendation.detail.includes('会用到的 5 个仓库'))
})

test('an unresolved active session suppresses the multi-agent win', () => {
  const snapshot = sampleSnapshot()
  const base = snapshot.agents[0]
  snapshot.agents = [
    {
      ...base,
      id: 'a-resolved',
      hostId: 'local',
      worktreeId: 'w-cedar',
      repo: 'metrics-db',
      workspace: 'cedar',
      state: 'working'
    },
    ...Array.from({ length: 4 }, (_, index) => ({
      ...base,
      id: `a-unresolved-${index}`,
      hostId: 'local',
      worktreeId: 'missing',
      repo: '',
      workspace: 'nowhere',
      state: 'working' as const
    }))
  ]
  const report = analyzeUsage(snapshot)
  assert.equal(report.dimensions.find((item) => item.id === 'workspace')?.score, null)
  assert.ok(!report.wins.some((win) => win.includes('多 agent 工作流')))
})

test('collector keeps embedded sessions without ids and fills blank state', async () => {
  const snapshot = await collectSnapshot(async (args) => {
    const key = args.join(' ')
    if (key === 'worktree ps --limit 10000') {
      return {
        worktrees: [
          {
            worktreeId: 'w1',
            repo: 'demo',
            hostId: 'local',
            displayName: 'feature',
            agents: [
              { agent: 'dsh', state: 'working', title: 'No id' },
              { orcaSessionId: 's1', state: 'working' }
            ]
          }
        ]
      }
    }
    if (key === 'agent list') return { agents: [{ orcaSessionId: 's1', state: '', title: '' }] }
    if (key === 'repo list') return { repos: [] }
    if (key === 'host list') return { hosts: [] }
    if (key === 'automations list') return { automations: [] }
    if (key === 'plugin list') return { plugins: [] }
    if (key === 'mcp list') return { servers: [] }
    const empty = emptyProfileSource(key)
    if (empty !== undefined) return empty
    return {}
  })

  const synthetic = snapshot.agents.find((agent) =>
    agent.id.startsWith('worktree:local:w1:embedded:0')
  )
  assert.ok(synthetic)
  assert.equal(synthetic.state, 'working')
  assert.equal(snapshot.agents.find((agent) => agent.id === 's1')?.state, 'working')
})

test('a failed source does not show a zero-valued metric', () => {
  const snapshot = sampleSnapshot()
  snapshot.coverage = snapshot.coverage.map((item) =>
    item.id === 'agents' ? { ...item, status: 'failed', detail: 'unavailable' } : item
  )
  const report = analyzeUsage(snapshot)
  assert.equal(report.metrics.find((metric) => metric.label === 'Agent 会话')?.value, '数据不可用')
})

test('recommendation points equal the score recovered by removing its finding', () => {
  const snapshot = sampleSnapshot()
  const before = analyzeUsage(snapshot)
  const recommendation = before.recommendations.find(
    (item) => item.id === 'automation-failing-auto-1'
  )
  assert.ok(recommendation)
  const fixed = JSON.parse(JSON.stringify(snapshot)) as UsageSnapshot
  fixed.automations[0].runs = fixed.automations[0].runs.map((run) => ({
    ...run,
    status: 'completed',
    error: '',
    errorCode: '',
    output: ''
  }))
  const after = analyzeUsage(fixed)
  assert.equal(recommendation.points, (after.score ?? 0) - (before.score ?? 0))
})

test('recommendation points are zero when the dimension is already at the floor', () => {
  const snapshot = sampleSnapshot()
  const base = snapshot.automations[0]
  snapshot.automations = Array.from({ length: 5 }, (_, index) => ({
    ...base,
    id: `auto-${index}`,
    name: `Failing check ${index}`
  }))
  const report = analyzeUsage(snapshot)
  const recommendations = report.recommendations.filter((item) =>
    item.id.startsWith('automation-failing-')
  )
  assert.ok(recommendations.length > 0)
  assert.ok(recommendations.every((item) => item.points === 0))
})


test('MCP deduction only flags servers default-enabled with no workspace use', () => {
  const snapshot = sampleSnapshot()
  snapshot.mcp = [
    { name: 'default-idle', enabledForNewWorkspaces: true, enabledWorkspaceCount: 0 },
    { name: 'intentionally-off', enabledForNewWorkspaces: false, enabledWorkspaceCount: 0 },
    { name: 'in-use', enabledForNewWorkspaces: false, enabledWorkspaceCount: 1 }
  ]
  const report = analyzeUsage(snapshot)
  const finding = report.dimensions
    .find((dimension) => dimension.id === 'infrastructure')
    ?.findings.find((item) => item.id === 'mcp-idle')
  assert.ok(finding)
  const recommendation = report.recommendations.find((item) => item.id === 'mcp-idle')
  assert.ok(recommendation)
  assert.ok((recommendation.detail ?? '').includes('default-idle'))
  assert.ok(!(recommendation.detail ?? '').includes('intentionally-off'))
  assert.ok(!(recommendation.detail ?? '').includes('in-use'))
  assert.ok(report.wins.some((win) => win.includes('1 个 MCP 服务')))
})

test('MCP servers deliberately disabled for new workspaces are not treated as idle', () => {
  const snapshot = sampleSnapshot()
  snapshot.mcp = [
    { name: 'manual-only', enabledForNewWorkspaces: false, enabledWorkspaceCount: 0 }
  ]
  const report = analyzeUsage(snapshot)
  assert.equal(
    report.dimensions
      .find((dimension) => dimension.id === 'infrastructure')
      ?.findings.some((item) => item.id === 'mcp-idle'),
    false
  )
  assert.equal(report.recommendations.some((item) => item.id === 'mcp-idle'), false)
})

test('recommendations withhold estimated points when the total score is unavailable', () => {
  const snapshot = sampleSnapshot()
  snapshot.coverage = snapshot.coverage.map((item) =>
    item.id === 'mcp' ? { ...item, status: 'failed', detail: 'unavailable' } : item
  )
  const report = analyzeUsage(snapshot)
  assert.equal(report.score, null)
  const recommendation = report.recommendations.find(
    (item) => item.id === 'automation-failing-auto-1'
  )
  assert.ok(recommendation)
  assert.equal(recommendation.points, null)
})

test('plugin win excludes the coach itself and local dev plugins', () => {
  const snapshot = sampleSnapshot()
  snapshot.plugins = [
    {
      key: 'local.usage-coach',
      name: 'Orca Usage Coach',
      version: '0.1.0',
      status: 'running',
      isDev: true,
      official: false,
      bundled: false,
      capabilities: 1
    },
    {
      key: 'local.workbench',
      name: 'Workbench',
      version: '0.1.1',
      status: 'idle',
      isDev: true,
      official: false,
      bundled: false,
      capabilities: 2
    }
  ]
  let report = analyzeUsage(snapshot)
  assert.equal(report.wins.some((win) => win.includes('扩展插件')), false)

  snapshot.plugins.push({
    key: 'octo.usage-coach',
    name: 'Orca Usage Coach',
    version: '0.1.1',
    status: 'running',
    isDev: false,
    official: false,
    bundled: false,
    capabilities: 1
  })
  snapshot.plugins.push({
    key: 'octo.other',
    name: 'Other Plugin',
    version: '0.1.0',
    status: 'running',
    isDev: false,
    official: false,
    bundled: false,
    capabilities: 1
  })
  report = analyzeUsage(snapshot)
  const win = report.wins.find((item) => item.includes('扩展插件'))
  assert.ok(win)
  assert.ok(win.includes('1 个'))
})

test('repo hook coverage uses repo identity when display names collide', () => {
  const snapshot = sampleSnapshot()
  const forkA = 'repo-fork-a'
  const forkB = 'repo-fork-b'
  snapshot.worktrees = snapshot.worktrees.map((worktree) =>
    worktree.kind === 'git' && !worktree.isMain
      ? { ...worktree, repo: 'shared', repoId: worktree.id === 'w-cedar' ? forkA : forkB }
      : worktree
  )
  snapshot.agents = snapshot.agents.map((agent) =>
    agent.id === 'a-atlas' || agent.id === 'a-docs'
      ? { ...agent, state: 'done' }
      : agent
  )
  snapshot.repos = [
    {
      id: forkA,
      name: 'shared',
      path: '/tmp/fork-a/shared',
      kind: 'git',
      setup: 'npm ci',
      archive: '',
      visibility: 'hide'
    },
    {
      id: forkB,
      name: 'shared',
      path: '/tmp/fork-b/shared',
      kind: 'git',
      setup: '',
      archive: '',
      visibility: 'hide'
    }
  ]
  const report = analyzeUsage(snapshot)
  const summary =
    report.dimensions.find((dimension) => dimension.id === 'infrastructure')?.summary ?? ''
  assert.ok(summary.includes('setup 覆盖 1/2'), summary)
})

test('workflow profile reports unknown patterns when their source is unavailable', () => {
  const snapshot = sampleSnapshot()
  snapshot.coverage = snapshot.coverage.map((item) => {
    if (item.id === 'bots') return { ...item, status: 'failed' as const, detail: 'bot unavailable' }
    if (item.id === 'orchestration-mail') {
      return { ...item, status: 'failed' as const, detail: 'mail unavailable' }
    }
    return item
  })
  const report = analyzeUsage(snapshot)
  const byId = new Map(report.workflows.map((workflow) => [workflow.id, workflow]))
  assert.equal(byId.get('bot-roles')?.status, 'unknown')
  assert.equal(byId.get('handoff')?.status, 'unknown')
  assert.equal(byId.get('builtin-orchestration')?.status, 'detected')
  assert.ok(report.dimensions.find((dimension) => dimension.id === 'workflows')?.score !== null)
  assert.equal(report.confidence, 'partial')

  const artifactsFailed = sampleSnapshot()
  artifactsFailed.coverage = artifactsFailed.coverage.map((item) =>
    item.id === 'artifacts' ? { ...item, status: 'failed' as const, detail: 'scan failed' } : item
  )
  const withheld = analyzeUsage(artifactsFailed)
  assert.equal(withheld.dimensions.find((dimension) => dimension.id === 'workflows')?.score, null)
  assert.equal(
    withheld.recommendations.some((recommendation) => recommendation.dimension === 'workflows'),
    false
  )
})

test('workflow profile leaves optional patterns undetected when absent', () => {
  const snapshot = sampleSnapshot()
  snapshot.bots = []
  snapshot.orchestration = { runs: [], messages: [] }
  snapshot.artifacts = { features: [], reviews: [], scannedWorkspaces: 0, unreadable: 0 }

  const report = analyzeUsage(snapshot)
  const byId = new Map(report.workflows.map((workflow) => [workflow.id, workflow]))
  const absent = [
    'skill-pipeline',
    'verification-loop',
    'bot-roles',
    'builtin-orchestration',
    'handoff'
  ] as const
  for (const id of absent) {
    assert.equal(byId.get(id)?.status, 'not-detected', `${id} not-detected`)
  }
  assert.equal(report.dimensions.find((dimension) => dimension.id === 'workflows')?.score, 100)
  assert.equal(
    report.recommendations.some((recommendation) => recommendation.dimension === 'workflows'),
    false
  )
})

test('workflow queue advice uses each feature own ready count', () => {
  const snapshot = sampleSnapshot()
  snapshot.artifacts.features = [
    {
      repo: 'metrics-db',
      workspace: 'cedar',
      feature: 'large-queue',
      done: 0,
      readyForAgent: 21,
      readyForHuman: 0,
      needsTriage: 0,
      other: 0
    },
    {
      repo: 'dashboard-web',
      workspace: 'maple',
      feature: 'small-queue',
      done: 1,
      readyForAgent: 4,
      readyForHuman: 0,
      needsTriage: 0,
      other: 0
    }
  ]

  const report = analyzeUsage(snapshot)
  const recommendation = report.recommendations.find(
    (item) => item.id === 'workflow-queue-stalled'
  )
  assert.ok(recommendation)
  assert.equal(recommendation?.severity, 'high')
  assert.ok((recommendation?.detail ?? '').includes('large-queue（metrics-db）21 个'))
  assert.ok((recommendation?.detail ?? '').includes('small-queue（dashboard-web）4 个'))
  assert.ok((recommendation?.detail ?? '').includes('25 个 ready-for-agent'))
  assert.ok((recommendation?.points ?? 0) > 0)
})

test('parses issue status lines into workflow buckets', () => {
  assert.equal(parseIssueStatus('**Status:** ready-for-agent\n'), 'ready-for-agent')
  assert.equal(parseIssueStatus('- Status: done — 2026-12-08\n'), 'done')
  assert.equal(parseIssueStatus('**Status**: ready-for-human'), 'ready-for-human')
  assert.equal(parseIssueStatus('Status: needs-triage'), 'needs-triage')
  assert.equal(parseIssueStatus('Status: needs-info — waiting'), 'needs-triage')
  assert.equal(parseIssueStatus('Status: in-progress'), 'other')
  assert.equal(parseIssueStatus('no status here'), 'other')
})

test('scans scratch pipelines and pstack review artifacts with dedupe', () => {
  const files: Record<string, string> = {
    '/ws/a/.scratch/feature-a/spec.md': '# spec',
    '/ws/a/.scratch/feature-a/issues/01.md': '**Status:** ready-for-agent',
    '/ws/a/.scratch/feature-a/issues/02.md': 'Status: done — 2026-01-01',
    '/ws/a/.scratch/feature-a/issues/03.md': 'Status: needs-triage',
    '/ws/a/.scratch/ignored/notes.txt': 'not a feature',
    '/ws/a/.pstack-review/final-report.md': 'report',
    '/ws/a/.pstack-review/runner.txt': 'runner',
    '/ws/b/.scratch/feature-b/issues/01.md': 'Status: ready-for-agent',
    '/ws/c1/.scratch/shared/spec.md': '# spec',
    '/ws/c1/.scratch/shared/issues/01.md': 'Status: done',
    '/ws/c2/.scratch/shared/issues/01.md': 'Status: done',
    '/ws/c2/.scratch/shared/issues/02.md': 'Status: done',
    '/ws/c2/.scratch/shared/issues/03.md': 'Status: ready-for-agent'
  }
  const dirs = new Set<string>()
  const entries = new Map<string, Set<string>>()
  for (const file of Object.keys(files)) {
    const parts = file.split('/').filter(Boolean)
    for (let index = 0; index < parts.length; index += 1) {
      const parent = index === 0 ? '/' : `/${parts.slice(0, index).join('/')}`
      const current = entries.get(parent) ?? new Set<string>()
      current.add(parts[index])
      entries.set(parent, current)
      if (index < parts.length - 1) {
        dirs.add(`${parent === '/' ? '' : parent}/${parts[index]}`)
      }
    }
  }
  const fs: ArtifactFs = {
    isDirectory: (path) => dirs.has(path),
    list: (path) => [...(entries.get(path) ?? [])],
    read: (path) => {
      const content = files[path]
      if (content === undefined) throw new Error(`missing ${path}`)
      return content
    }
  }
  const base = sampleSnapshot().worktrees[0]
  const makeWorktree = (id: string, path: string, repo: string, name: string) => ({
    ...base,
    id,
    path,
    repo,
    name,
    kind: 'folder-workspace',
    hostId: 'local'
  })
  const artifacts = scanWorkflowArtifacts(
    [
      makeWorktree('w-a1', '/ws/a', 'misc', 'a-one'),
      makeWorktree('w-a2', '/ws/a', 'misc', 'a-two'),
      makeWorktree('w-b', '/ws/b', 'repo-b', 'b'),
      makeWorktree('w-c1', '/ws/c1', 'repo-c', 'c-main'),
      makeWorktree('w-c2', '/ws/c2', 'repo-c', 'c-work')
    ],
    fs
  )

  assert.equal(artifacts.scannedWorkspaces, 4)
  assert.equal(artifacts.unreadable, 0)
  assert.equal(artifacts.features.length, 3)
  const featureA = artifacts.features.find((feature) => feature.feature === 'feature-a')
  assert.equal(featureA?.readyForAgent, 1)
  assert.equal(featureA?.done, 1)
  assert.equal(featureA?.needsTriage, 1)
  const shared = artifacts.features.find((feature) => feature.feature === 'shared')
  assert.equal(shared?.done, 2)
  assert.equal(shared?.readyForAgent, 1)
  assert.equal(artifacts.reviews.length, 1)
  assert.equal(artifacts.reviews[0].finalReport, true)
  assert.equal(artifacts.reviews[0].files, 2)
})

test('collector parses bots, orchestration tasks/gates and artifact scan coverage', async () => {
  const snapshot = await collectSnapshot(
    async (args) => {
      const key = args.join(' ')
      if (key === 'worktree ps --limit 10000') return { worktrees: [] }
      if (key === 'bot list') {
        return {
          bots: [
            {
              id: 'b1',
              name: 'Security check',
              agent: 'pi',
              paused: true,
              specialty: 'Looks at merged changes',
              chats: { count: 2 }
            }
          ]
        }
      }
      if (key === 'orchestration run-list --limit 100') {
        return { runs: [{ id: 'r1', objective: 'Ship release', legacy: false }] }
      }
      if (key === 'orchestration task-list --run r1') {
        return { tasks: [{ id: 't1', title: 'Build', status: 'blocked' }] }
      }
      if (key === 'orchestration gate-list --run r1') {
        return { gates: [{ id: 'g1', question: 'Approve deploy?', status: 'pending' }] }
      }
      if (key === 'orchestration inbox --limit 100') {
        return {
          messages: [{ id: 'm1', type: 'handoff', from: 'a', to: 'b', subject: 'Take over' }]
        }
      }
      const empty = emptyProfileSource(key)
      if (empty !== undefined) return empty
      return {}
    },
    () => ({
      features: [],
      reviews: [
        { repo: 'demo', workspace: 'feature', kind: 'pstack-review', files: 2, finalReport: true }
      ],
      scannedWorkspaces: 3,
      unreadable: 0
    })
  )

  assert.equal(snapshot.bots[0].name, 'Security check')
  assert.equal(snapshot.bots[0].paused, true)
  assert.equal(snapshot.bots[0].chatCount, 2)
  assert.equal(snapshot.orchestration.runs[0].tasks[0].status, 'blocked')
  assert.equal(snapshot.orchestration.runs[0].gates[0].question, 'Approve deploy?')
  assert.equal(snapshot.orchestration.messages[0].subject, 'Take over')
  assert.equal(snapshot.artifacts.reviews[0].finalReport, true)
  assert.equal(snapshot.coverage.find((item) => item.id === 'artifacts')?.status, 'ok')
})

test('collector marks incomplete orchestration details and failed artifact scans', async () => {
  const snapshot = await collectSnapshot(
    async (args) => {
      const key = args.join(' ')
      if (key === 'worktree ps --limit 10000') return { worktrees: [] }
      if (key === 'orchestration run-list --limit 100') {
        return { runs: [{ id: 'r1', objective: 'Ship release', legacy: false }] }
      }
      if (key === 'orchestration task-list --run r1') throw new Error('task list failed')
      if (key === 'orchestration gate-list --run r1') return { gates: [] }
      const empty = emptyProfileSource(key)
      if (empty !== undefined) return empty
      return {}
    },
    () => {
      throw new Error('artifact scan failed')
    }
  )
  assert.equal(snapshot.coverage.find((item) => item.id === 'orchestration')?.status, 'partial')
  assert.equal(snapshot.coverage.find((item) => item.id === 'artifacts')?.status, 'failed')
  assert.ok(snapshot.warnings.some((warning) => warning.includes('编排任务/决策门')))
  assert.ok(snapshot.warnings.some((warning) => warning.includes('artifact scan failed')))
  assert.ok(snapshot.warnings.some((warning) => warning.includes('工作流产物读取失败')))
})

test('issue status uses only the current leading status token', () => {
  assert.equal(parseIssueStatus('Status: not-ready-for-agent'), 'other')
  assert.equal(
    parseIssueStatus('Status: ready-for-human (formerly ready-for-agent)'),
    'ready-for-human'
  )
  assert.equal(
    parseIssueStatus('Status: needs-triage (was ready-for-agent)'),
    'needs-triage'
  )
})

test('unreadable tickets are missing data rather than ordinary other tickets', () => {
  const files: Record<string, string> = {
    '/ws/a/.scratch/feature-a/spec.md': '# spec',
    '/ws/a/.scratch/feature-a/issues/01.md': 'Status: ready-for-agent',
    '/ws/a/.scratch/feature-a/issues/02.md': 'Status: ready-for-agent'
  }
  const dirs = new Set<string>(['/ws/a', '/ws/a/.scratch', '/ws/a/.scratch/feature-a', '/ws/a/.scratch/feature-a/issues'])
  const entries = new Map<string, string[]>([
    ['/ws/a', ['.scratch']],
    ['/ws/a/.scratch', ['feature-a']],
    ['/ws/a/.scratch/feature-a', ['spec.md', 'issues']],
    ['/ws/a/.scratch/feature-a/issues', ['01.md', '02.md']]
  ])
  const fs: ArtifactFs = {
    isDirectory: (path) => dirs.has(path),
    list: (path) => entries.get(path) ?? [],
    read: (path) => {
      if (path.endsWith('02.md')) throw new Error('EACCES')
      const content = files[path]
      if (content === undefined) throw new Error(`missing ${path}`)
      return content
    }
  }
  const base = sampleSnapshot().worktrees[0]
  const artifacts = scanWorkflowArtifacts(
    [{ ...base, id: 'w-a', path: '/ws/a', repo: 'misc', repoId: 'repo-misc', name: 'a', hostId: 'local' }],
    fs
  )
  assert.equal(artifacts.unreadable, 1)
  assert.equal(artifacts.features[0]?.other, 0)
  assert.equal(artifacts.features[0]?.readyForAgent, 1)

  const snapshot = sampleSnapshot()
  snapshot.artifacts = artifacts
  snapshot.coverage = snapshot.coverage.map((item) =>
    item.id === 'artifacts' ? { ...item, status: 'partial', detail: '1 个路径读取失败' } : item
  )
  const report = analyzeUsage(snapshot)
  assert.equal(report.dimensions.find((item) => item.id === 'workflows')?.score, null)
  assert.equal(report.score, null)
  assert.equal(report.confidence, 'partial')
  assert.ok(
    (report.metrics.find((metric) => metric.label === '技能票据')?.value ?? '').includes('部分数据')
  )
})

test('artifact merging uses repo identity rather than display name', () => {
  const dirs = new Set<string>([
    '/ws/a',
    '/ws/a/.scratch',
    '/ws/a/.scratch/shared',
    '/ws/b',
    '/ws/b/.scratch',
    '/ws/b/.scratch/shared'
  ])
  const entries = new Map<string, string[]>([
    ['/ws/a', ['.scratch']],
    ['/ws/a/.scratch', ['shared']],
    ['/ws/a/.scratch/shared', ['spec.md']],
    ['/ws/b', ['.scratch']],
    ['/ws/b/.scratch', ['shared']],
    ['/ws/b/.scratch/shared', ['spec.md']]
  ])
  const fs: ArtifactFs = {
    isDirectory: (path) => dirs.has(path),
    list: (path) => entries.get(path) ?? [],
    read: (path) => {
      if (path.endsWith('spec.md')) return '# spec'
      throw new Error(`missing ${path}`)
    }
  }
  const base = sampleSnapshot().worktrees[0]
  const artifacts = scanWorkflowArtifacts(
    [
      { ...base, id: 'w-a', path: '/ws/a', repo: 'shared', repoId: 'fork-a', name: 'a', hostId: 'local' },
      { ...base, id: 'w-b', path: '/ws/b', repo: 'shared', repoId: 'fork-b', name: 'b', hostId: 'local' }
    ],
    fs
  )
  assert.equal(artifacts.features.length, 2)
})

test('unmatched repo ids do not credit setup or archive hooks', () => {
  const snapshot = sampleSnapshot()
  snapshot.worktrees = [snapshot.worktrees[1], snapshot.worktrees[2]].map((worktree, index) => ({
    ...worktree,
    id: `id-${index + 1}`,
    repoId: `id-${index + 1}`,
    repo: `repo-${index + 1}`,
    name: `w-${index + 1}`,
    path: `/tmp/w-${index + 1}`,
    isMain: false
  }))
  snapshot.agents = []
  snapshot.repos = [
    {
      id: 'id-1',
      name: 'repo-1',
      path: '/tmp/repo-1',
      kind: 'git',
      setup: '',
      archive: '',
      visibility: 'hide'
    },
    {
      id: 'id-3',
      name: 'repo-3',
      path: '/tmp/repo-3',
      kind: 'git',
      setup: '',
      archive: '',
      visibility: 'hide'
    }
  ]
  const report = analyzeUsage(snapshot)
  const infrastructure = report.dimensions.find((item) => item.id === 'infrastructure')
  const findingIds = infrastructure?.findings.map((finding) => finding.id) ?? []
  assert.ok((infrastructure?.summary ?? '').includes('setup 覆盖 0/2'))
  assert.ok(findingIds.includes('repo-setup'))
  assert.ok(findingIds.includes('repo-archive'))
})

test('cancelled orchestration tasks are not counted as blocked', () => {
  const snapshot = sampleSnapshot()
  snapshot.orchestration.runs[0].tasks = [
    { id: 't-cancelled', title: 'Withdrawn', status: 'failed', result: 'cancelled' }
  ]
  snapshot.orchestration.runs[0].gates = []
  const report = analyzeUsage(snapshot)
  const workflows = report.dimensions.find((item) => item.id === 'workflows')
  assert.equal(
    workflows?.findings.some((finding) => finding.id === 'workflow-gates-pending'),
    false
  )
  assert.equal(
    report.recommendations.some((item) => item.id === 'workflow-gates-pending'),
    false
  )
})

test('malformed orchestration rows mark coverage partial and hide the profile', async () => {
  const snapshot = await collectSnapshot(
    async (args) => {
      const key = args.join(' ')
      if (key === 'worktree ps --limit 10000') {
        return {
          worktrees: [
            { worktreeId: 'w1', repo: 'demo', hostId: 'local', displayName: 'feature' }
          ]
        }
      }
      if (key === 'orchestration run-list --limit 100') {
        return { runs: [{ id: 'r1', objective: 'Ship release', legacy: false }] }
      }
      if (key === 'orchestration task-list --run r1') {
        return {
          tasks: [
            { title: 'missing id', status: 'blocked' },
            { id: 't1', title: 'stalled', status: 'blocked' }
          ]
        }
      }
      if (key === 'orchestration gate-list --run r1') {
        return { gates: [{ question: 'continue?', status: 'pending' }] }
      }
      const empty = emptyProfileSource(key)
      if (empty !== undefined) return empty
      return {}
    },
    () => ({ features: [], reviews: [], scannedWorkspaces: 0, unreadable: 0 })
  )
  assert.equal(snapshot.coverage.find((item) => item.id === 'orchestration')?.status, 'partial')
  assert.equal(snapshot.orchestration.runs[0].tasks.length, 1)
  assert.equal(snapshot.orchestration.runs[0].gates.length, 0)
  assert.ok(snapshot.warnings.some((warning) => warning.includes('无法解析')))
  const report = analyzeUsage(snapshot)
  assert.equal(
    report.workflows.find((workflow) => workflow.id === 'builtin-orchestration')?.status,
    'unknown'
  )
  assert.equal(report.confidence, 'partial')
})

test('failed worktree discovery makes artifacts unavailable', async () => {
  let scans = 0
  const snapshot = await collectSnapshot(
    async (args) => {
      const key = args.join(' ')
      if (key === 'worktree ps --limit 10000') throw new Error('worktree unavailable')
      const empty = emptyProfileSource(key)
      if (empty !== undefined) return empty
      return {}
    },
    () => {
      scans += 1
      return { features: [], reviews: [], scannedWorkspaces: 0, unreadable: 0 }
    }
  )
  assert.equal(scans, 0)
  assert.equal(snapshot.coverage.find((item) => item.id === 'worktrees')?.status, 'failed')
  assert.equal(snapshot.coverage.find((item) => item.id === 'artifacts')?.status, 'failed')
  assert.ok(snapshot.warnings.some((warning) => warning.includes('未扫描工作流产物')))
  const report = analyzeUsage(snapshot)
  assert.equal(
    report.workflows.find((workflow) => workflow.id === 'skill-pipeline')?.status,
    'unknown'
  )
  assert.equal(report.metrics.find((metric) => metric.label === '技能票据')?.value, '数据不可用')
})

test('analyzer does not trust artifacts when worktree coverage failed', () => {
  const snapshot = sampleSnapshot()
  snapshot.coverage = snapshot.coverage.map((item) =>
    item.id === 'worktrees' ? { ...item, status: 'failed', detail: 'worktree unavailable' } : item
  )
  const report = analyzeUsage(snapshot)
  assert.equal(
    report.workflows.find((workflow) => workflow.id === 'skill-pipeline')?.status,
    'unknown'
  )
})

test('partial bot coverage cannot invent a verification loop or win', () => {
  const snapshot = sampleSnapshot()
  snapshot.artifacts.reviews = []
  snapshot.bots = snapshot.bots.filter((bot) => bot.id === 'bot-review')
  snapshot.coverage = snapshot.coverage.map((item) =>
    item.id === 'bots' ? { ...item, status: 'partial', detail: 'bot list truncated' } : item
  )
  const report = analyzeUsage(snapshot)
  const loop = report.workflows.find((workflow) => workflow.id === 'verification-loop')
  assert.equal(loop?.status, 'unknown')
  assert.equal(loop?.count, 0)
  assert.equal(
    report.wins.some((win) => win.includes('独立评审闭环')),
    false
  )
})
