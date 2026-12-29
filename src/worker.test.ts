// Runs the pure analyzer and collector tests and the worker handler tests against deterministic
// fixtures. `orca plugin check` renders the panel with seeded storage.
import { readFileSync } from 'node:fs'
import { assert, test } from 'orca/testing'
import type { JsonValue } from 'orca'
import type { OrcaWorkerApi } from 'orca/worker'
import { analyzeUsage } from './analyzer'
import { collectSnapshot } from './collector'
import { parseOrcaYamlConfig, parseWorktreeInclude, readRepoConfig } from './repo-config'
import { healthySnapshot, sampleReport, sampleSnapshot } from './fixtures'
import type { DimensionId, SourceId, UsageSnapshot } from './protocol'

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

test('scores five doc-grounded dimensions with criteria and evidence-based advice', () => {
  const report = sampleReport()
  assert.ok((report.score ?? -1) >= 0 && (report.score ?? -1) <= 100)
  assert.deepEqual(
    report.dimensions.map((dimension) => dimension.id),
    ['isolation', 'supervision', 'delivery', 'setup', 'hygiene']
  )
  assert.equal(
    report.dimensions.reduce((sum, dimension) => sum + dimension.weight, 0),
    100
  )
  for (const dimension of report.dimensions) {
    assert.ok(dimension.criteria.length >= 2, `${dimension.id} has criteria`)
    assert.ok(dimension.docs.length > 0, `${dimension.id} has docs`)
    for (const item of dimension.criteria) {
      assert.ok(item.doc.url.startsWith('https://orca.dev/docs'), `${item.id} cites Orca docs`)
    }
  }
  assert.equal(report.optionalCapabilities.length, 6)
  const ids = report.recommendations.map((recommendation) => recommendation.id)
  for (const expected of [
    'main-worktree-agents',
    'duplicate-agents',
    'delivery-links',
    'delivery-stage',
    'repo-setup',
    'repo-shared-paths',
    'repo-archive',
    'worktree-comments',
    'stale-workspaces',
    'workspace-cleanup',
    'automation-failing-auto-1',
    'mcp-idle',
    'remote-hosts'
  ]) {
    assert.ok(ids.includes(expected), `${expected} recommended`)
  }
  assert.ok(report.wins.length > 0)
  const automation = report.recommendations.find((item) => item.id === 'automation-failing-auto-1')
  assert.equal(automation?.dimension, 'optional')
  assert.equal(automation?.points, 0)
  assert.equal(automation?.severity, 'critical')
  assert.ok((automation?.detail ?? '').includes('Nightly dependency check'))
})

test('a healthy documented setup scores higher than the sample', () => {
  const healthy = analyzeUsage(healthySnapshot())
  const baseline = sampleReport()
  const score = healthy.score ?? -1
  const baselineScore = baseline.score ?? -1
  assert.ok(score > baselineScore, `${score} should beat ${baselineScore}`)
  assert.ok(score >= 85, `healthy score ${score} should reach grade A`)
  assert.equal(
    healthy.recommendations.some((item) => item.dimension !== 'optional'),
    false
  )
  assert.equal(
    healthy.recommendations.some((item) => item.id.startsWith('automation-failing')),
    false
  )
})

test('optional capability failures do not change the score but produce advice and warnings', () => {
  const healthy = healthySnapshot()
  const clean = analyzeUsage(healthy).score
  healthy.automations[0].runs = [
    {
      number: 1,
      status: 'dispatch_failed',
      error: 'boom',
      errorCode: 'dispatch_failed',
      output: 'launch.sh:2: command not found: claude',
      createdAt: healthy.generatedAt
    }
  ]
  healthy.hosts.push({ name: 'build-host', kind: 'ssh', connected: false })
  const report = analyzeUsage(healthy)
  assert.equal(report.score, clean)
  const failing = report.recommendations.find((item) => item.id === 'automation-failing-auto-1')
  assert.equal(failing?.dimension, 'optional')
  assert.equal(failing?.points, 0)
  assert.ok(report.recommendations.some((item) => item.id === 'remote-hosts'))
  const automations = report.optionalCapabilities.find((item) => item.id === 'automations')
  assert.ok((automations?.warning ?? '').includes('Nightly dependency check 1 次'))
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

test('optional automation summary uses each automation own run list', () => {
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
  const summary =
    report.optionalCapabilities.find((item) => item.id === 'automations')?.warning ?? ''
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
  const isolation = report.dimensions.find((item) => item.id === 'isolation')
  assert.equal(isolation?.score, 0)
  assert.equal(isolation?.criteria.find((item) => item.id === 'isolation-non-main')?.status, 'unmet')
  assert.equal(report.dimensions.find((item) => item.id === 'supervision')?.score, 70)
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
  const isolation = report.dimensions.find((item) => item.id === 'isolation')
  assert.equal(isolation?.score, 0)
  assert.equal(isolation?.criteria.find((item) => item.id === 'isolation-non-main')?.status, 'unmet')
  assert.equal(report.dimensions.find((item) => item.id === 'supervision')?.score, 70)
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
  const worktreesPartial = sampleSnapshot()
  worktreesPartial.coverage = worktreesPartial.coverage.map((item) =>
    item.id === 'worktrees' ? { ...item, status: 'partial' as const, detail: 'truncated' } : item
  )
  const worktreeReport = analyzeUsage(worktreesPartial)
  assert.equal(
    worktreeReport.wins.some((win) => win.includes('非 main worktree') || win.includes('Git worktree')),
    false
  )
})

test('setup score is withheld when active repo sources are partial', () => {
  const snapshot = sampleSnapshot()
  snapshot.coverage = snapshot.coverage.map((item) =>
    item.id === 'repos' ? { ...item, status: 'partial' as const, detail: 'truncated' } : item
  )

  const report = analyzeUsage(snapshot)
  assert.equal(report.score, null)
  assert.equal(report.dimensions.find((item) => item.id === 'setup')?.score, null)
  assert.equal(
    report.recommendations.some((item) => item.dimension === 'setup'),
    false
  )
})

test('partial or failed sources withhold every dependent dimension and recommendation', () => {
  const sourceDimensions: Record<SourceId, readonly DimensionId[]> = {
    worktrees: ['isolation', 'supervision', 'delivery', 'setup', 'hygiene'],
    agents: ['isolation', 'supervision', 'setup', 'hygiene'],
    'agent-hooks': ['supervision'],
    automations: [],
    'automation-runs': [],
    repos: ['setup'],
    hosts: [],
    plugins: [],
    mcp: [],
    bots: [],
    orchestration: [],
    'orchestration-mail': []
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
        if (recommendation.dimension === 'optional') continue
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

test('recommends moving off main when only main worktrees exist', () => {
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
    (item) => item.id === 'main-worktree-agents'
  )
  assert.ok(recommendation)
  assert.ok((recommendation.action ?? '').includes('orca worktree create'))
  assert.ok((report.dimensions.find((item) => item.id === 'isolation')?.score ?? 100) < 100)
})

test('a main-worktree-only session can recover all isolation points but earns no delivery credit', () => {
  const snapshot = sampleSnapshot()
  const main = snapshot.worktrees.find((item) => item.id === 'w-atlas')!
  const agent = snapshot.agents.find((item) => item.id === 'a-atlas')!
  snapshot.worktrees = [{
    ...main,
    workspaceStatus: 'completed',
    links: [{ kind: 'pr', label: 'PR #1', state: 'open' }]
  }]
  snapshot.agents = [{ ...agent, state: 'done' }]

  const report = analyzeUsage(snapshot)
  const isolation = report.dimensions.find((item) => item.id === 'isolation')
  assert.equal(isolation?.criteria.find((item) => item.id === 'isolation-one-session')?.status, 'not-applicable')
  assert.equal(report.recommendations.find((item) => item.id === 'main-worktree-agents')?.points, 25)
  const delivery = report.dimensions.find((item) => item.id === 'delivery')
  assert.equal(delivery?.score, 0)
  assert.ok(delivery?.criteria.every((item) => item.status === 'not-applicable'))
})

test('disabling agent status hooks lowers supervision and recommends fixing hooks', () => {
  const snapshot = sampleSnapshot()
  snapshot.agentHooks = { enabled: false, statuses: [] }

  const report = analyzeUsage(snapshot)
  const supervision = report.dimensions.find((item) => item.id === 'supervision')
  assert.ok((supervision?.score ?? 100) < 100)
  const recommendation = report.recommendations.find((item) => item.id === 'agent-status-hooks')
  assert.ok(recommendation)
  assert.ok((recommendation.action ?? '').includes('orca agent hooks'))
  assert.ok((recommendation.detail ?? '').includes('未启用'))
})

test('waiting agent sessions are not penalized by supervision', () => {
  const snapshot = sampleSnapshot()
  const report = analyzeUsage(snapshot)
  assert.equal(report.dimensions.find((item) => item.id === 'supervision')?.score, 100)
  const waiting = snapshot.agents.find((agent) => agent.id === 'a-atlas')
  assert.equal(waiting?.state, 'waiting')
})

test('checkpoint and delivery recommendations cite their docs and metadata proxy limits', () => {
  const report = sampleReport()
  const comments = report.recommendations.find((item) => item.id === 'worktree-comments')
  assert.ok(comments)
  assert.ok((comments.action ?? '').includes('--comment'))
  assert.ok(comments.doc.url.includes('/cli/worktree-checkpoints'))

  const links = report.recommendations.find((item) => item.id === 'delivery-links')
  const stage = report.recommendations.find((item) => item.id === 'delivery-stage')
  assert.ok(links)
  assert.ok(stage)
  assert.ok((links.action ?? '').includes('元数据'))
  assert.ok((stage.action ?? '').includes('元数据代理'))
  assert.ok((stage.doc.url ?? '').includes('/model/worktrees#per-feature-lifecycle'))
})

test('stale and inactive workspace cleanup advice starts with a preview', () => {
  const snapshot = sampleSnapshot()
  snapshot.worktrees = snapshot.worktrees.map((worktree) =>
    worktree.id === 'w-maple'
      ? { ...worktree, status: 'active', lastActivityAt: snapshot.generatedAt - 10 * 24 * 60 * 60 * 1000 }
      : worktree
  )

  const report = analyzeUsage(snapshot)
  const stale = report.recommendations.find((item) => item.id === 'stale-workspaces')
  const cleanup = report.recommendations.find((item) => item.id === 'workspace-cleanup')
  assert.ok(stale)
  assert.ok(cleanup)
  assert.ok((stale.action ?? '').startsWith('orca workspace cleanup preview --json'))
  assert.ok((cleanup.action ?? '').startsWith('orca workspace cleanup preview --json'))
})

test('inapplicable criteria are excluded while missing practices score zero', () => {
  const snapshot = sampleSnapshot()
  snapshot.agents = []
  snapshot.agentHooks = { enabled: true, statuses: [] }

  const report = analyzeUsage(snapshot)
  const isolation = report.dimensions.find((item) => item.id === 'isolation')
  const supervision = report.dimensions.find((item) => item.id === 'supervision')
  assert.equal(isolation?.score, 0)
  assert.ok(isolation?.criteria.every((item) => item.status === 'not-applicable'))
  assert.equal(supervision?.score, 0)
  assert.equal(
    supervision?.criteria.find((item) => item.id === 'supervision-no-blocked')?.status,
    'not-applicable'
  )
  assert.equal(
    supervision?.criteria.find((item) => item.id === 'supervision-multi-agent')?.status,
    'unmet'
  )
  assert.notEqual(report.score, null)
})

test('a dimension earning 57.5 out of 100 rounds to 58 before weighting the total', () => {
  const snapshot = healthySnapshot()
  const base = snapshot.worktrees[1]
  snapshot.worktrees = Array.from({ length: 4 }, (_, index) => ({
    ...base,
    id: `w-${index}`,
    repoId: `repo-${index}`,
    workspaceStatus: 'in-progress',
    status: index >= 2 ? 'inactive' : 'working',
    lastActivityAt: snapshot.generatedAt - (index === 3 ? 8 * 86_400_000 : 0)
  }))
  snapshot.agents = snapshot.agents.slice(0, 2).map((agent, index) => ({
    ...agent,
    worktreeId: `w-${index}`
  }))
  snapshot.repos = snapshot.worktrees.map((worktree, index) => ({
    ...snapshot.repos[0],
    id: worktree.repoId,
    setup: index === 0 ? '' : 'npm ci',
    sharedDirectoryCount: 0,
    includePathCount: 0
  }))

  const report = analyzeUsage(snapshot)
  const setup = report.dimensions.find((item) => item.id === 'setup')
  assert.deepEqual(setup?.criteria.map((item) => item.earned), [37.5, 0, 20])
  assert.equal(setup?.criteria.reduce((sum, item) => sum + item.points, 0), 100)
  assert.equal(setup?.score, 58)
  assert.equal(report.score, 78)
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

test('optional capability source failures mark info unknown without affecting score', () => {
  const snapshot = sampleSnapshot()
  snapshot.coverage = snapshot.coverage.map((item) => {
    if (item.id === 'bots') return { ...item, status: 'failed' as const, detail: 'bot unavailable' }
    if (item.id === 'orchestration-mail') {
      return { ...item, status: 'failed' as const, detail: 'mail unavailable' }
    }
    return item
  })
  const report = analyzeUsage(snapshot)
  assert.equal(report.score, sampleReport().score)
  assert.equal(report.confidence, 'partial')
  assert.equal(
    report.optionalCapabilities.find((item) => item.id === 'bots')?.status,
    'unknown'
  )
  assert.equal(
    report.optionalCapabilities.find((item) => item.id === 'orchestration')?.status,
    'unknown'
  )
})

test('collector merges embedded worktree agents and maps links, hooks and repo config', async () => {
  const snapshot = await collectSnapshot(
    async (args) => {
      const key = args.join(' ')
      if (key === 'worktree ps --limit 10000') {
        return {
          worktrees: [
            {
              worktreeId: 'w1',
              repo: 'demo',
              hostId: 'h1',
              displayName: 'feature',
              isMainWorktree: false,
              lastActivityAt: Date.now(),
              linkedPR: { number: 7, state: 'open', title: 'Fix' },
              linkedItems: [{ url: 'https://linear.app/acme/issue/ENG-1', title: 'Issue' }],
              agents: [
                { orcaSessionId: 's1', agentType: 'codex', state: 'waiting', taskTitle: 'Review' },
                { orcaSessionId: 's2', agent: 'codex', title: 'Build' }
              ]
            }
          ]
        }
      }
      if (key === 'agent list') {
        return {
          agents: [{ orcaSessionId: 's1', agent: 'dsh', state: 'working' }]
        }
      }
      if (key === 'agent hooks status') {
        return {
          enabled: true,
          statuses: [
            { agent: 'codex', state: 'installed', managedHooksPresent: true },
            { agent: 'gemini', state: 'skipped', managedHooksPresent: false }
          ]
        }
      }
      if (key === 'repo list') {
        return {
          repos: [
            {
              displayName: 'demo',
              path: '/repo/demo',
              kind: 'git',
              hookSettings: { scripts: { setup: '', archive: '' } }
            }
          ]
        }
      }
      return {}
    },
    () => ({
      setup: 'pnpm install',
      archive: 'pnpm clean',
      sharedDirectories: ['.cache'],
      includePaths: ['.env', '.env.local']
    })
  )

  const merged = snapshot.agents.find((agent) => agent.id === 's1')
  const embedded = snapshot.agents.find((agent) => agent.id === 's2')
  assert.equal(snapshot.agents.length, 2)
  assert.equal(merged?.worktreeId, 'w1')
  assert.equal(merged?.workspace, 'feature')
  assert.equal(embedded?.title, 'Build')
  assert.equal(snapshot.worktrees[0].links.length, 2)
  assert.equal(snapshot.worktrees[0].links[0].kind, 'pr')
  assert.equal(snapshot.worktrees[0].links[1].kind, 'linear')
  assert.equal(snapshot.agentHooks.enabled, true)
  assert.equal(snapshot.agentHooks.statuses[1].managedHooksPresent, false)
  assert.equal(snapshot.repos[0].setup, 'pnpm install')
  assert.equal(snapshot.repos[0].archive, 'pnpm clean')
  assert.equal(snapshot.repos[0].sharedDirectoryCount, 1)
  assert.equal(snapshot.repos[0].includePathCount, 2)
})

test('invalid PR metadata and generic project links do not earn delivery credit', async () => {
  const invalidLinks = [
    false, true, {}, 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, '  ', '0', '-2',
    { number: 0 }, { number: '7' }, { number: 1.5 }, { title: ' ', url: '' }
  ]
  const snapshot = await collectSnapshot(async (args) => {
    const key = args.join(' ')
    if (key === 'worktree ps --limit 10000') {
      const lastActivityAt = Date.now()
      return {
        worktrees: [
          ...invalidLinks.map((linkedPR, index) => ({ worktreeId: `w${index}`, lastActivityAt, linkedPR })),
          { worktreeId: 'project', lastActivityAt, linkedItems: [{ kind: 'project', title: 'Roadmap' }] }
        ]
      }
    }
    return emptyCollectorSource(key)
  })

  assert.deepEqual(snapshot.worktrees.slice(0, -1).map((worktree) => worktree.links), invalidLinks.map(() => []))
  assert.equal(snapshot.worktrees.find((worktree) => worktree.id === 'project')?.links[0]?.kind, 'item')
  const delivery = analyzeUsage(snapshot).dimensions.find((item) => item.id === 'delivery')
  assert.equal(delivery?.score, 0)
  assert.ok(delivery?.criteria.every((item) => item.status === 'unmet'))
})

test('collector keeps valid scalar, object, and provider URL links', async () => {
  const linkedPRs = [
    7, 'PR-8', { id: 9 }, { key: 'ten' }, { identifier: 'eleven' },
    { title: 'Fix' }, { href: 'https://example.test/fix' }
  ]
  const snapshot = await collectSnapshot(async (args) => {
    const key = args.join(' ')
    if (key === 'worktree ps --limit 10000') {
      return {
        worktrees: [
          ...linkedPRs.map((linkedPR, index) => ({ worktreeId: `w${index}`, linkedPR })),
          {
            worktreeId: 'provider-links',
            linkedItems: [
              { type: 'pull-request' },
              { type: 'gitlab-mr' },
              { url: 'https://gitlab.example.test/group/repo/-/merge_requests/1' },
              { url: 'https://gitlab.example.test/group/repo/-/issues/2' },
              { url: 'https://jira.example.test/browse/KEY-3' },
              { url: 'https://github.example.test/group/repo/issues/4' },
              { url: 'https://github.example.test/group/repo/pull/5' }
            ]
          }
        ]
      }
    }
    return emptyCollectorSource(key)
  })
  assert.deepEqual(snapshot.worktrees.slice(0, -1).map((item) => item.links[0]?.label), [
    'PR 7', 'PR PR-8', 'PR #9', 'PR #ten', 'PR #eleven', 'PR Fix', 'PR https://example.test/fix'
  ])
  assert.deepEqual(snapshot.worktrees.at(-1)?.links.map((item) => item.kind), [
    'pr', 'gitlab-mr', 'gitlab-mr', 'gitlab-issue', 'jira', 'issue', 'pr'
  ])
})

test('collector records automation-runs coverage when automations list fails', async () => {
  const snapshot = await collectSnapshot(async (args) => {
    if (args.join(' ') === 'automations list') throw new Error('automations unavailable')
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
            repo: 'demo',
            displayName: 'feature',
            path: '/tmp/demo-feature',
            workspaceKind: 'git',
            branch: 'refs/heads/feature',
            status: 'working',
            workspaceStatus: 'in-review',
            isMainWorktree: false,
            comment: 'ready',
            linkedPR: { number: 3, state: 'open' },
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
            hookSettings: { scripts: { setup: 'npm ci', archive: '' } }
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
    if (key === 'agent hooks status') {
      return {
        enabled: true,
        statuses: [{ agent: 'dsh', state: 'installed', managedHooksPresent: true }]
      }
    }
    if (key === 'host list') throw new Error('hosts unavailable')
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
    if (key === 'bot list') {
      return {
        bots: [
          {
            id: 'b1',
            name: 'Pull request review',
            agent: 'pi',
            paused: false,
            specialty: 'Reviews pull requests',
            chats: { count: 1 }
          }
        ]
      }
    }
    if (key === 'orchestration run-list --limit 100') {
      return {
        runs: [{ id: 'run_legacy_local', objective: 'Legacy state', legacy: true }]
      }
    }
    if (key === 'orchestration inbox --limit 100') {
      return {
        messages: [
          { id: 'm1', type: 'handoff', from: 'a', to: 'b', subject: 'Take over' }
        ]
      }
    }
    throw new Error(`unexpected command: ${key}`)
  }

  const snapshot = await collectSnapshot(runner, () => null)
  assert.equal(snapshot.worktrees.length, 1)
  assert.equal(snapshot.worktrees[0].name, 'feature')
  assert.equal(snapshot.worktrees[0].links[0].label, 'PR #3')
  assert.equal(snapshot.repos[0].setup, 'npm ci')
  assert.equal(snapshot.agents[0].agent, 'dsh')
  assert.equal(snapshot.agentHooks.statuses[0].agent, 'dsh')
  assert.equal(snapshot.automations[0].runs[0].status, 'dispatch_failed')
  assert.ok(snapshot.automations[0].runs[0].output.includes('command not found'))
  assert.equal(snapshot.bots[0].name, 'Pull request review')
  assert.equal(snapshot.orchestration.runs[0].legacy, true)
  assert.equal(snapshot.orchestration.runs[0].tasks.length, 0)
  assert.equal(snapshot.orchestration.messages[0].type, 'handoff')
  assert.equal(snapshot.coverage.find((item) => item.id === 'hosts')?.status, 'failed')
  assert.ok(snapshot.warnings.some((warning) => warning.includes('主机')))
})

test('parses orca.yaml config and .worktreeinclude literal paths', () => {
  const config = parseOrcaYamlConfig(
    [
      '# repo hooks',
      'scripts:',
      '  setup: |',
      '    rustup show active-toolchain',
      '',
      '    cargo fetch --locked',
      '  archive: |-',
      '    cargo clean',
      'worktree:',
      '  sharedDirectories:',
      '    - node_modules',
      '    - .cache',
      'defaultTabs:',
      '  - title: Agent'
    ].join('\n')
  )
  assert.equal(config.setup, 'rustup show active-toolchain\n\ncargo fetch --locked')
  assert.equal(config.archive, 'cargo clean')
  assert.deepEqual(config.sharedDirectories, ['node_modules', '.cache'])

  const inline = parseOrcaYamlConfig(
    "scripts:\n  setup: 'pnpm install' # shared\n  archive: \"npm run clean\"\nworktree:\n  sharedDirectories: [.cache, 'node_modules']\n"
  )
  assert.equal(inline.setup, 'pnpm install')
  assert.equal(inline.archive, 'npm run clean')
  assert.deepEqual(inline.sharedDirectories, ['.cache', 'node_modules'])
  assert.deepEqual(parseOrcaYamlConfig('scripts:\n  setup: ""\n  archive: |\n'), {
    setup: '',
    archive: '',
    sharedDirectories: []
  })

  assert.deepEqual(
    parseWorktreeInclude(
      [
        '# local files',
        '',
        '.env',
        './.env.local',
        '.vscode\\settings.json/',
        '*.log',
        '!secret.txt',
        '../escape',
        '.git/config'
      ].join('\n')
    ),
    ['.env', '.env.local', '.vscode/settings.json']
  )
})

test('quoted orca.yaml sections and YAML flow mappings preserve config values', () => {
  assert.deepEqual(
    parseOrcaYamlConfig([
      '"scripts": { setup: "npm run setup -- a,b", archive: npm run clean } # scripts',
      "'worktree': { sharedDirectories: [node_modules, '.cache,local'] }"
    ].join('\n')),
    { setup: 'npm run setup -- a,b', archive: 'npm run clean', sharedDirectories: ['node_modules', '.cache,local'] }
  )
  assert.deepEqual(
    parseOrcaYamlConfig([
      '"scripts":',
      "  setup: 'npm ci'",
      "'worktree': # paths",
      '  sharedDirectories:',
      '  - node_modules',
      "  - '.cache,local' # keep comma",
      '  unrelated:',
      '  - ignored'
    ].join('\n')),
    { setup: 'npm ci', archive: '', sharedDirectories: ['node_modules', '.cache,local'] }
  )
})

test('repo config reads distinguish missing files from unreadable files', () => {
  assert.equal(readRepoConfig('docs'), null)
  assert.throws(() => readRepoConfig('README.md'), /README\.md\/orca\.yaml.*ENOTDIR/)
})

test('an unreadable active repo config withholds setup without discarding repo data', async () => {
  const snapshot = await collectSnapshot(async (args) => {
    const key = args.join(' ')
    if (key === 'worktree ps --limit 10000') {
      return { worktrees: [{ worktreeId: 'w1', repo: 'demo', lastActivityAt: Date.now() }] }
    }
    if (key === 'repo list') {
      return { repos: [{ kind: 'git', path: '/repo/demo', displayName: 'demo', hookSettings: { scripts: { setup: 'npm ci' } } }] }
    }
    return emptyCollectorSource(key)
  }, () => { throw new Error('orca.yaml: permission denied') })

  assert.equal(snapshot.repos[0]?.setup, 'npm ci')
  assert.equal(snapshot.coverage.find((item) => item.id === 'repos')?.status, 'partial')
  assert.ok(snapshot.warnings.some((warning) => warning.includes('demo') && warning.includes('orca.yaml')))
  const report = analyzeUsage(snapshot)
  assert.equal(report.dimensions.find((item) => item.id === 'setup')?.score, null)
  assert.equal(report.score, null)
  assert.equal(report.confidence, 'partial')
  assert.ok(!report.recommendations.some((item) => item.dimension === 'setup'))
})

test('collector reads repo config only for active repos without overriding local hooks', async () => {
  const now = Date.now()
  const readPaths: string[] = []
  const snapshot = await collectSnapshot(
    async (args) => {
      const key = args.join(' ')
      if (key === 'worktree ps --limit 10000') {
        return {
          worktrees: [
            {
              worktreeId: 'w-demo',
              repo: 'demo',
              displayName: 'demo-feature',
              kind: 'git',
              isMainWorktree: false,
              lastActivityAt: now
            },
            {
              worktreeId: 'w-local',
              repo: 'local-first',
              displayName: 'local-feature',
              kind: 'git',
              isMainWorktree: false,
              lastActivityAt: now
            }
          ]
        }
      }
      if (key === 'repo list') {
        return {
          repos: [
            {
              id: 'repo-demo',
              displayName: 'demo',
              path: '/repo/demo',
              kind: 'git',
              hookSettings: { scripts: { setup: '', archive: '' } }
            },
            {
              id: 'repo-local',
              displayName: 'local-first',
              path: '/repo/local-first',
              kind: 'git',
              hookSettings: { scripts: { setup: 'local setup', archive: '' } }
            },
            {
              id: 'repo-inactive',
              displayName: 'inactive',
              path: '/repo/inactive',
              kind: 'git',
              hookSettings: { scripts: { setup: '', archive: '' } }
            },
            {
              id: 'repo-folder',
              displayName: 'folder',
              path: '/repo/folder',
              kind: 'folder',
              hookSettings: { scripts: { setup: '', archive: '' } }
            }
          ]
        }
      }
      return {}
    },
    (repoPath) => {
      readPaths.push(repoPath)
      return repoPath === '/repo/demo'
        ? {
            setup: 'pnpm install',
            archive: 'pnpm clean',
            sharedDirectories: ['.cache'],
            includePaths: ['.env']
          }
        : repoPath === '/repo/local-first'
          ? {
              setup: 'yaml setup',
              archive: 'yaml archive',
              sharedDirectories: [],
              includePaths: []
            }
          : {
              setup: 'inactive config',
              archive: 'inactive archive',
              sharedDirectories: ['.cache'],
              includePaths: ['.env']
            }
    }
  )
  assert.deepEqual(readPaths.sort(), ['/repo/demo', '/repo/local-first'])
  assert.equal(snapshot.repos[0].setup, 'pnpm install')
  assert.equal(snapshot.repos[0].archive, 'pnpm clean')
  assert.equal(snapshot.repos[0].sharedDirectoryCount, 1)
  assert.equal(snapshot.repos[0].includePathCount, 1)
  assert.equal(snapshot.repos[1].setup, 'local setup')
  assert.equal(snapshot.repos[1].archive, 'yaml archive')
  assert.equal(snapshot.repos[2].setup, '')
  assert.equal(snapshot.repos[2].sharedDirectoryCount, 0)
  assert.equal(snapshot.repos[3].setup, '')
})

test('folder workspaces and unmatched repo names do not count as active repos', () => {
  const snapshot = sampleSnapshot()
  snapshot.worktrees = snapshot.worktrees
    .filter((worktree) => ['w-cedar', 'w-maple', 'w-old', 'w-docs'].includes(worktree.id))
    .map((worktree) => (worktree.id === 'w-docs' ? { ...worktree, repo: 'misc' } : worktree))
  snapshot.agents = [
    {
      ...snapshot.agents.find((agent) => agent.id === 'a-atlas')!,
      id: 'a-docs',
      repo: 'misc',
      workspace: 'docs workspace',
      worktreeId: 'w-docs',
      state: 'working'
    }
  ]
  snapshot.repos = [
    ...snapshot.repos
      .filter((repo) => ['metrics-db', 'dashboard-web'].includes(repo.name))
      .map((repo) => ({
        ...repo,
        kind: 'git',
        setup: repo.name === 'metrics-db' ? 'npm ci' : '',
        archive: ''
      })),
    {
      id: 'old-repo',
      name: 'old-repo',
      path: '/tmp/old-repo',
      kind: 'git',
      setup: '',
      archive: '',
      visibility: 'hide',
      sharedDirectoryCount: 0,
      includePathCount: 0
    }
  ]

  const report = analyzeUsage(snapshot)
  const recommendation = report.recommendations.find((item) => item.id === 'repo-setup')
  assert.ok(recommendation)
  assert.ok((recommendation.detail ?? '').includes('2 个'))
  assert.ok((recommendation.detail ?? '').includes('1 个配置了 setup'))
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
  assert.equal(report.dimensions.find((item) => item.id === 'isolation')?.score, null)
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
  assert.deepEqual(
    answer.dimensions.map((dimension) => dimension.id),
    report.dimensions.map((dimension) => dimension.id)
  )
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

test('recent sessions that cannot be resolved count against isolation instead of being ignored', () => {
  const baseline = analyzeUsage(sampleSnapshot())
  const baselineCriterion = baseline.dimensions
    .find((dimension) => dimension.id === 'isolation')
    ?.criteria.find((item) => item.id === 'isolation-non-main')
  const snapshot = sampleSnapshot()
  snapshot.agents.push({
    ...snapshot.agents[0],
    id: 'a-lost',
    workspace: 'missing-workspace',
    repo: '',
    worktreeId: '',
    state: 'done',
    updatedAt: snapshot.generatedAt
  })
  const report = analyzeUsage(snapshot)
  const criterion = report.dimensions
    .find((dimension) => dimension.id === 'isolation')
    ?.criteria.find((item) => item.id === 'isolation-non-main')
  assert.ok((criterion?.earned ?? 100) < (baselineCriterion?.earned ?? 0))
  assert.ok((criterion?.evidence ?? '').includes('无法定位'))
})

test('an active unresolved session lowers isolation and supervision without withholding scores', () => {
  const snapshot = healthySnapshot()
  snapshot.agents.push({
    ...snapshot.agents[0],
    id: 'a-unresolved',
    workspace: 'missing-workspace',
    worktreeId: 'missing-id',
    state: 'blocked'
  })

  const report = analyzeUsage(snapshot)
  const isolation = report.dimensions.find((item) => item.id === 'isolation')
  assert.equal(isolation?.score, 85)
  assert.equal(isolation?.criteria.find((item) => item.id === 'isolation-non-main')?.status, 'partial')
  const supervision = report.dimensions.find((item) => item.id === 'supervision')
  const blocked = supervision?.criteria.find((item) => item.id === 'supervision-no-blocked')
  assert.equal(supervision?.score, 90)
  assert.equal(blocked?.earned, 20)
  assert.ok(blocked?.evidence.includes('3 个活跃会话中 1 个 blocked'))
  assert.equal(report.dimensions.find((item) => item.id === 'hygiene')?.score, 100)
  assert.equal(report.score, 95)
  const warning = report.warnings.find((item) => item.includes('无法匹配到工作区'))
  assert.ok(warning?.includes('按未满足计'))
})

test('folder workspace agents do not activate matching git repo setup coverage', () => {
  const snapshot = sampleSnapshot()
  snapshot.worktrees = snapshot.worktrees.filter((worktree) => worktree.id === 'w-docs')
  snapshot.agents = [
    {
      ...snapshot.agents[0],
      id: 'a-docs',
      workspace: 'docs workspace',
      repo: 'metrics-db',
      worktreeId: 'w-docs',
      state: 'working',
      updatedAt: snapshot.generatedAt
    }
  ]
  snapshot.repos = snapshot.repos.filter((repo) => repo.name === 'metrics-db')
  const report = analyzeUsage(snapshot)
  const setup = report.dimensions.find((dimension) => dimension.id === 'setup')
  assert.equal(setup?.score, 0)
  assert.ok(setup?.criteria.every((item) => item.status === 'not-applicable'))
  assert.equal(
    report.recommendations.some((item) => item.dimension === 'setup'),
    false
  )
})

test('folder workspace sessions count for concurrency but do not earn Git worktree credit', () => {
  const snapshot = sampleSnapshot()
  const folder = snapshot.worktrees.find((worktree) => worktree.id === 'w-docs')!
  snapshot.worktrees = [folder]
  snapshot.agents = [{ ...snapshot.agents[0], worktreeId: folder.id, state: 'working' }]

  const single = analyzeUsage(snapshot)
  const isolation = single.dimensions.find((item) => item.id === 'isolation')
  const nonMain = isolation?.criteria.find((item) => item.id === 'isolation-non-main')
  assert.equal(nonMain?.status, 'unmet')
  assert.equal(nonMain?.earned, 0)
  assert.equal(isolation?.criteria.find((item) => item.id === 'isolation-one-session')?.status, 'met')
  assert.ok(!single.wins.some((win) => win.includes('在非 main')))

  for (const worktreeId of [folder.id, 'second-folder']) {
    snapshot.worktrees = [folder, { ...folder, id: 'second-folder', name: 'other folder' }]
    snapshot.agents = [snapshot.agents[0], { ...snapshot.agents[0], id: 'a-second', worktreeId }]
    const report = analyzeUsage(snapshot)
    const multi = report.dimensions.find((item) => item.id === 'supervision')
      ?.criteria.find((item) => item.id === 'supervision-multi-agent')
    assert.equal(multi?.status, 'unmet', worktreeId)
    assert.ok(!report.wins.some((win) => win.includes('天跨')))
  }
})

test('generic item links do not satisfy linked PR/issue context', () => {
  const snapshot = sampleSnapshot()
  snapshot.worktrees = snapshot.worktrees.map((worktree) => {
    if (worktree.id === 'w-maple') {
      return {
        ...worktree,
        links: [{ kind: 'item' as const, label: 'https://example.com/note', state: '' }]
      }
    }
    if (worktree.id === 'w-cedar' || worktree.id === 'w-release') {
      return { ...worktree, links: [] }
    }
    return worktree
  })
  const report = analyzeUsage(snapshot)
  const criterion = report.dimensions
    .find((dimension) => dimension.id === 'delivery')
    ?.criteria.find((item) => item.id === 'delivery-linked-context')
  assert.equal(criterion?.earned, 0)
  assert.equal(criterion?.status, 'unmet')
})

test('optional source failures suppress unsupported wins and counts without affecting score', () => {
  const snapshot = healthySnapshot()
  snapshot.worktrees = snapshot.worktrees.map((worktree) => ({ ...worktree, comment: '' }))
  snapshot.repos = snapshot.repos.map((repo) => ({ ...repo, setup: '' }))
  const baseline = analyzeUsage(snapshot)
  assert.ok(baseline.wins.some((win) => win.includes('最近没有失败')))
  snapshot.automations[0].runs = []
  snapshot.automations[0].runsAvailable = false
  snapshot.mcp = []
  snapshot.coverage = snapshot.coverage.map((item) =>
    ['automation-runs', 'mcp', 'bots'].includes(item.id)
      ? { ...item, status: 'failed', detail: 'source unavailable' }
      : item
  )

  const report = analyzeUsage(snapshot)
  assert.equal(report.score, baseline.score)
  assert.equal(report.confidence, 'partial')
  for (const id of ['automations', 'mcp', 'bots']) {
    assert.equal(report.optionalCapabilities.find((item) => item.id === id)?.status, 'unknown')
  }
  assert.ok(!report.wins.some((win) => win.includes('最近没有失败')))
  assert.equal(
    report.metrics.find((item) => item.label === '可选能力')?.value,
    '1 自动化 / 数据不可用 MCP / 数据不可用 Bot'
  )

  snapshot.automations = []
  snapshot.coverage = snapshot.coverage.map((item) =>
    item.id === 'automations' ? { ...item, status: 'failed', detail: 'source unavailable' } : item
  )
  assert.equal(
    analyzeUsage(snapshot).metrics.find((item) => item.label === '可选能力')?.value,
    '数据不可用 自动化 / 数据不可用 MCP / 数据不可用 Bot'
  )
})

test('unavailable dimensions keep criterion states instead of marking them not-applicable', () => {
  const snapshot = sampleSnapshot()
  snapshot.coverage = snapshot.coverage.map((item) =>
    item.id === 'worktrees' ? { ...item, status: 'partial' as const, detail: 'truncated' } : item
  )
  const report = analyzeUsage(snapshot)
  const isolation = report.dimensions.find((dimension) => dimension.id === 'isolation')
  assert.equal(isolation?.score, null)
  assert.ok(isolation?.criteria.some((item) => item.status !== 'not-applicable'))
})

test('missing lastActivityAt is not credited as fresh cleanup', () => {
  const baseline = analyzeUsage(sampleSnapshot())
  const before = baseline.dimensions
    .find((dimension) => dimension.id === 'hygiene')
    ?.criteria.find((item) => item.id === 'hygiene-stale')
  const snapshot = sampleSnapshot()
  snapshot.worktrees = snapshot.worktrees.map((worktree) =>
    worktree.id === 'w-maple' ? { ...worktree, lastActivityAt: 0 } : worktree
  )
  const report = analyzeUsage(snapshot)
  const after = report.dimensions
    .find((dimension) => dimension.id === 'hygiene')
    ?.criteria.find((item) => item.id === 'hygiene-stale')
  assert.ok((after?.earned ?? 100) < (before?.earned ?? 0))
  assert.ok((after?.evidence ?? '').includes('缺少 lastActivityAt'))
})

test('a failed required source with empty data is a partial data gap, not insufficient', () => {
  const snapshot = sampleSnapshot()
  snapshot.worktrees = []
  snapshot.agents = []
  snapshot.coverage = snapshot.coverage.map((item) =>
    item.id === 'worktrees'
      ? { ...item, status: 'failed' as const, detail: 'git unavailable' }
      : item
  )
  const report = analyzeUsage(snapshot)
  assert.equal(report.score, null)
  assert.equal(report.confidence, 'partial')
  assert.equal(report.gradeLabel, '数据不完整')
})

test('scoring docs match analyzer dimensions, criteria, points, docs and optional capabilities', () => {
  const docs = readFileSync('docs/SCORING.md', 'utf8')
  const report = sampleReport()
  const lines = docs.split('\n')
  const docDimensions = new Map<string, { weight: number; criteria: { id: string; points: number }[] }>()
  let currentDimension = ''
  for (const line of lines) {
    if (!line.startsWith('|')) continue
    const cells = line
      .split('|')
      .slice(1, -1)
      .map((cell) => cell.trim())
    if (cells.length < 5 || cells[0].toLowerCase() === 'dimension') continue
    if (cells.every((cell) => /^-+$/.test(cell))) continue
    const dimensionMatch = /^.+?\(`([a-z]+)`\)$/.exec(cells[0])
    if (dimensionMatch) {
      currentDimension = dimensionMatch[1]
      const weight = Number(String(cells[1]).replace('%', ''))
      docDimensions.set(currentDimension, { weight, criteria: [] })
    }
    const criterionMatch = /^`([^`]+)`\s*—\s*.+$/.exec(cells[2])
    if (criterionMatch && currentDimension !== '') {
      docDimensions
        .get(currentDimension)
        ?.criteria.push({ id: criterionMatch[1], points: Number(cells[3]) })
    }
  }
  assert.equal(docDimensions.size, report.dimensions.length)
  for (const dimension of report.dimensions) {
    const documented = docDimensions.get(dimension.id)
    assert.ok(documented, `${dimension.id} documented`)
    assert.equal(documented.weight, dimension.weight, `${dimension.id} weight`)
    assert.deepEqual(
      documented.criteria,
      dimension.criteria.map((item) => ({ id: item.id, points: item.points })),
      `${dimension.id} criteria and points`
    )
    for (const doc of dimension.docs) {
      assert.ok(docs.includes(doc.url), `${dimension.id} doc ${doc.url} cited in SCORING.md`)
    }
    for (const item of dimension.criteria) {
      assert.ok(docs.includes(item.doc.url), `${item.id} doc ${item.doc.url} cited in SCORING.md`)
    }
  }
  const optionalMatch = /optional-capability block contains exactly: ([^.\n]+)\./i.exec(docs)
  assert.ok(optionalMatch, 'optional capability list documented')
  const optionalIds = [...optionalMatch[1].matchAll(/`([^`]+)`/g)].map((match) => match[1])
  assert.deepEqual(
    optionalIds,
    report.optionalCapabilities.map((item) => item.id),
    'optional capabilities documented in order'
  )
})

test('analyzer recommendation copy avoids unverified host UI claims', () => {
  const source = readFileSync('src/analyzer.ts', 'utf8')
  for (const phrase of [
    'Settings →',
    'Edit Worktree Details',
    'Create Worktree',
    '审批流程',
    '侧边栏'
  ]) {
    assert.ok(!source.includes(phrase), `unverified host claim present: ${phrase}`)
  }
})

function emptyCollectorSource(key: string): unknown | undefined {
  switch (key) {
    case 'worktree ps --limit 10000':
      return { worktrees: [] }
    case 'repo list':
      return { repos: [] }
    case 'agent list':
      return { agents: [] }
    case 'agent hooks status':
      return { enabled: true, statuses: [] }
    case 'host list':
      return { hosts: [] }
    case 'automations list':
      return { automations: [] }
    case 'plugin list':
      return { plugins: [] }
    case 'mcp list':
      return { servers: [] }
    case 'bot list':
      return { bots: [] }
    case 'orchestration run-list --limit 100':
      return { runs: [] }
    case 'orchestration inbox --limit 100':
      return { messages: [] }
    default:
      return undefined
  }
}

test('a missing coverage entry makes its dependent dimensions unavailable', () => {
  const snapshot = sampleSnapshot()
  snapshot.coverage = snapshot.coverage.filter((item) => item.id !== 'agents')
  const report = analyzeUsage(snapshot)
  assert.equal(report.dimensions.find((item) => item.id === 'isolation')?.score, null)
  assert.equal(report.dimensions.find((item) => item.id === 'supervision')?.score, null)
  assert.equal(report.score, null)
})

test('collector follows automation run pagination until nextCursor is exhausted', async () => {
  const calls: string[] = []
  const snapshot = await collectSnapshot(async (args) => {
    const key = args.join(' ')
    calls.push(key)
    if (key === 'automations list') {
      return { automations: [{ id: 'a1', name: 'Daily check', enabled: true }] }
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
    const empty = emptyCollectorSource(key)
    if (empty !== undefined) return empty
    return {}
  })
  const runs = snapshot.automations[0]?.runs ?? []
  assert.equal(runs.length, 3)
  assert.deepEqual(
    runs.map((run) => run.number),
    [2, 1, 0]
  )
  assert.equal(snapshot.coverage.find((item) => item.id === 'automation-runs')?.status, 'ok')
  assert.equal(snapshot.warnings.length, 0)
  assert.equal(calls.filter((call) => call.startsWith('automations runs')).length, 2)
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
    const empty = emptyCollectorSource(key)
    if (empty !== undefined) return empty
    return {}
  })
  assert.equal(snapshot.coverage.find((item) => item.id === 'agents')?.status, 'failed')
  assert.ok(snapshot.warnings.some((warning) => warning.includes('Agent 会话 返回格式异常')))
  assert.equal(snapshot.coverage.find((item) => item.id === 'automation-runs')?.status, 'failed')
  assert.ok(snapshot.warnings.some((warning) => warning.includes('缺少 runs 数组')))
})

test('collector marks malformed rows as partial coverage', async () => {
  const snapshot = await collectSnapshot(async (args) => {
    const key = args.join(' ')
    if (key === 'worktree ps --limit 10000') {
      return { worktrees: [{ repo: 'broken-without-id' }] }
    }
    const empty = emptyCollectorSource(key)
    if (empty !== undefined) return empty
    return {}
  })
  assert.equal(snapshot.coverage.find((item) => item.id === 'worktrees')?.status, 'partial')
  assert.ok(snapshot.warnings.some((warning) => warning.includes('1 条记录无法解析')))
})

test('collector keeps terminal agents without session ids by pane key and merges them with worktrees', async () => {
  const now = Date.now()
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
            lastActivityAt: now,
            agents: [
              { paneKey: 'pane-no-id', agent: 'dsh', state: 'done', conversationName: 'No id' },
              { paneKey: 'pane-with-id', state: 'done' }
            ]
          }
        ]
      }
    }
    if (key === 'agent list') {
      return {
        agents: [
          {
            orcaSessionId: null,
            kind: 'terminal',
            agent: 'dsh',
            state: 'done',
            paneKey: 'pane-no-id',
            worktreeId: 'w1',
            title: 'No id',
            updatedAt: now
          },
          {
            orcaSessionId: 's1',
            kind: 'terminal',
            paneKey: 'pane-with-id',
            worktreeId: 'w1',
            title: 'Has id',
            updatedAt: now
          }
        ]
      }
    }
    const empty = emptyCollectorSource(key)
    if (empty !== undefined) return empty
    return {}
  })

  assert.equal(snapshot.coverage.find((item) => item.id === 'agents')?.status, 'ok')
  assert.deepEqual(
    snapshot.agents.map((agent) => agent.id).sort(),
    ['pane:pane-no-id', 's1']
  )
  assert.equal(snapshot.agents.find((agent) => agent.id === 'pane:pane-no-id')?.worktreeId, 'w1')
  assert.equal(snapshot.agents.find((agent) => agent.id === 's1')?.workspace, 'feature')
})

test('collector marks agent rows without any identifier as partial', async () => {
  const snapshot = await collectSnapshot(async (args) => {
    const key = args.join(' ')
    if (key === 'agent list') {
      return { agents: [{ kind: 'terminal', agent: 'dsh', state: 'done' }] }
    }
    const empty = emptyCollectorSource(key)
    if (empty !== undefined) return empty
    return {}
  })

  assert.equal(snapshot.coverage.find((item) => item.id === 'agents')?.status, 'partial')
  assert.ok(snapshot.warnings.some((warning) => warning.includes('1 条记录无法解析')))
  assert.equal(snapshot.agents.length, 0)
})

test('malformed agent status hooks are partial data and withhold supervision', async () => {
  const statuses = [
    { agent: 'codex', state: 'installed' },
    { agent: ' ', state: 'installed', managedHooksPresent: true },
    { agent: 'claude', state: '', managedHooksPresent: true },
    { agent: 'dsh', state: 'installed', managedHooksPresent: true }
  ]
  const snapshot = await collectSnapshot(async (args) => {
    const key = args.join(' ')
    if (key === 'worktree ps --limit 10000') {
      return { worktrees: [{ worktreeId: 'w1', lastActivityAt: Date.now(), agents: [{ agent: 'dsh', state: 'working' }] }] }
    }
    if (key === 'agent hooks status') return { statuses }
    return emptyCollectorSource(key)
  })

  assert.deepEqual(snapshot.agentHooks.statuses, [statuses[3]])
  assert.equal(snapshot.coverage.find((item) => item.id === 'agent-hooks')?.status, 'partial')
  assert.ok(snapshot.warnings.some((warning) => warning.includes('Agent 状态 hooks') && warning.includes('enabled')))
  assert.ok(snapshot.warnings.some((warning) => warning.includes('Agent 状态 hooks') && warning.includes('3 条记录无法解析')))
  const report = analyzeUsage(snapshot)
  assert.equal(report.dimensions.find((item) => item.id === 'supervision')?.score, null)
  assert.equal(report.score, null)
  assert.ok(!report.recommendations.some((item) => item.id === 'agent-status-hooks'))
})

test('worker rescans a same-schema report whose nested fields are malformed', async () => {
  const main = await import('./worker')
  const broken = {
    ...sampleReport(),
    dimensions: [{ id: 'isolation' }]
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
  assert.equal(answer.dimensions.length, 5)
  await worker.deactivate()
})

test('only complete same-schema reports can be served from cache', async () => {
  const main = await import('./worker')
  const report = sampleReport()
  const { dimensions, optionalCapabilities } = report
  const [isolation, supervision, ...rest] = dimensions
  const malformed = {
    'missing dimension': { dimensions: dimensions.slice(1) },
    'empty dimensions': { dimensions: [] },
    'duplicate dimension': { dimensions: [isolation, isolation, ...rest] },
    'empty criteria': { dimensions: [{ ...isolation, criteria: [] }, supervision, ...rest] },
    'duplicate criterion': { dimensions: [{ ...isolation, criteria: [isolation.criteria[0], isolation.criteria[0]] }, supervision, ...rest] },
    'criterion in wrong dimension': { dimensions: [{ ...isolation, criteria: [supervision.criteria[0], isolation.criteria[1]] }, supervision, ...rest] },
    'missing capability': { optionalCapabilities: optionalCapabilities.slice(1) },
    'duplicate capability': { optionalCapabilities: [optionalCapabilities[1], ...optionalCapabilities.slice(1)] }
  } satisfies Record<string, Partial<typeof report>>

  for (const [label, fields] of Object.entries(malformed)) {
    let scans = 0
    const worker = await mountWith(async () => {
      scans += 1
      return sampleSnapshot()
    }, { [main.REPORT_KEY]: { ...report, ...fields } })
    try {
      assert.deepEqual(await worker.request('usage.get'), report, label)
      assert.equal(scans, 1, label)
      assert.deepEqual(await worker.request('usage.get'), report, label)
      assert.equal(scans, 1, label)
    } finally {
      await worker.deactivate()
    }
  }
})

test('worktree resolution scopes duplicate ids and names by host', () => {
  const snapshot = sampleSnapshot()
  const base = snapshot.worktrees.find((worktree) => worktree.id === 'w-cedar')!
  snapshot.worktrees = [
    { ...base, id: 'w-shared', hostId: 'h2', repoId: 'repo-b', repo: 'repo-b', name: 'shared' },
    { ...base, id: 'w-shared', hostId: 'h1', repoId: 'repo-a', repo: 'repo-a', name: 'shared' }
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
  assert.notEqual(byIdReport.dimensions.find((item) => item.id === 'isolation')?.score, null)
  assert.equal(
    byIdReport.recommendations.some((item) => item.id === 'duplicate-agents'),
    false
  )

  snapshot.agents = snapshot.agents.map((agent) => ({ ...agent, worktreeId: '' }))
  const byNameReport = analyzeUsage(snapshot)
  assert.notEqual(byNameReport.dimensions.find((item) => item.id === 'isolation')?.score, null)
})

test('active sessions use the resolved worktree repo for setup coverage', () => {
  const snapshot = sampleSnapshot()
  snapshot.worktrees = snapshot.worktrees
    .filter((worktree) => worktree.id === 'w-cedar')
    .map((worktree) => ({ ...worktree, lastActivityAt: 0 }))
  snapshot.agents = [
    {
      ...snapshot.agents.find((agent) => agent.id === 'a-cedar-1')!,
      repo: '',
      state: 'working',
      updatedAt: snapshot.generatedAt
    }
  ]
  const report = analyzeUsage(snapshot)
  const criterion = report.dimensions
    .find((item) => item.id === 'setup')
    ?.criteria.find((item) => item.id === 'setup-hooks')
  assert.ok((criterion?.evidence ?? '').includes('1 个配置了 setup'))
})

test('repo hook coverage matches by repo identity when display names collide', () => {
  const snapshot = sampleSnapshot()
  const forkA = 'repo-fork-a'
  const forkB = 'repo-fork-b'
  snapshot.worktrees = snapshot.worktrees.map((worktree) =>
    worktree.kind === 'git' && !worktree.isMain
      ? { ...worktree, repo: 'shared', repoId: worktree.id === 'w-cedar' ? forkA : forkB }
      : worktree
  )
  snapshot.agents = snapshot.agents.map((agent) =>
    agent.id === 'a-atlas' ? { ...agent, state: 'done' } : agent
  )
  snapshot.repos = [
    {
      id: forkA,
      name: 'shared',
      path: '/tmp/fork-a/shared',
      kind: 'git',
      setup: 'npm ci',
      archive: '',
      visibility: 'hide',
      sharedDirectoryCount: 0,
      includePathCount: 0
    },
    {
      id: forkB,
      name: 'shared',
      path: '/tmp/fork-b/shared',
      kind: 'git',
      setup: '',
      archive: '',
      visibility: 'hide',
      sharedDirectoryCount: 0,
      includePathCount: 0
    }
  ]
  const report = analyzeUsage(snapshot)
  const criterion = report.dimensions
    .find((item) => item.id === 'setup')
    ?.criteria.find((item) => item.id === 'setup-hooks')
  assert.ok((criterion?.evidence ?? '').includes('2 个，1 个配置了 setup'))
})

test('unmatched repo ids do not fall back to a same-name repo hook', () => {
  const snapshot = sampleSnapshot()
  snapshot.worktrees = snapshot.worktrees
    .filter((worktree) => worktree.id === 'w-cedar')
    .map((worktree) => ({
      ...worktree,
      repoId: 'missing-repo-id',
      repo: 'metrics-db'
    }))
  snapshot.agents = []
  snapshot.repos = snapshot.repos.filter((repo) => repo.name === 'metrics-db')
  const report = analyzeUsage(snapshot)
  const setup = report.dimensions.find((dimension) => dimension.id === 'setup')
  assert.equal(setup?.score, 0)
  assert.ok(setup?.criteria.every((item) => item.status === 'not-applicable'))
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
            lastActivityAt: Date.now(),
            agents: [
              { agent: 'dsh', state: 'working', title: 'No id' },
              { orcaSessionId: 's1', state: 'working' }
            ]
          }
        ]
      }
    }
    if (key === 'agent list') {
      return { agents: [{ orcaSessionId: 's1', state: '', title: '' }] }
    }
    const empty = emptyCollectorSource(key)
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

test('automation scoring uses only the six most recent runs', () => {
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
  const capability = report.optionalCapabilities.find((item) => item.id === 'automations')
  assert.equal(capability?.warning, '')
})

test('MCP idle advice only flags servers default-enabled with no workspace use', () => {
  const snapshot = sampleSnapshot()
  snapshot.mcp = [
    { name: 'default-idle', enabledForNewWorkspaces: true, enabledWorkspaceCount: 0 },
    { name: 'intentionally-off', enabledForNewWorkspaces: false, enabledWorkspaceCount: 0 },
    { name: 'in-use', enabledForNewWorkspaces: false, enabledWorkspaceCount: 1 }
  ]
  const report = analyzeUsage(snapshot)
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
  assert.equal(report.recommendations.some((item) => item.id === 'mcp-idle'), false)
  const capability = report.optionalCapabilities.find((item) => item.id === 'mcp')
  assert.equal(capability?.warning, '')
})

test('recommendations withhold estimated points when the total score is unavailable', () => {
  const snapshot = sampleSnapshot()
  snapshot.coverage = snapshot.coverage.map((item) =>
    item.id === 'agents' ? { ...item, status: 'failed' as const, detail: 'unavailable' } : item
  )
  const report = analyzeUsage(snapshot)
  assert.equal(report.score, null)
  const recommendation = report.recommendations.find((item) => item.id === 'delivery-links')
  assert.ok(recommendation)
  assert.equal(recommendation.points, null)
})

test('a failed source does not show a zero-valued metric', () => {
  const snapshot = sampleSnapshot()
  snapshot.coverage = snapshot.coverage.map((item) =>
    item.id === 'agents' ? { ...item, status: 'failed' as const, detail: 'unavailable' } : item
  )
  const report = analyzeUsage(snapshot)
  assert.equal(report.metrics.find((metric) => metric.label === 'Agent 会话')?.value, '数据不可用')
})

test('cancelled orchestration tasks are not counted as blocked', () => {
  const snapshot = sampleSnapshot()
  snapshot.orchestration.runs[0].tasks = [
    { id: 't-cancelled', title: 'Withdrawn', status: 'failed', result: 'cancelled' }
  ]
  snapshot.orchestration.runs[0].gates = []
  const report = analyzeUsage(snapshot)
  const capability = report.optionalCapabilities.find((item) => item.id === 'orchestration')
  assert.equal(capability?.warning, '')
})

test('an unresolved gate is pending but an unblocked task is not stalled', () => {
  const snapshot = sampleSnapshot()
  const baseline = analyzeUsage(snapshot)
  const run = snapshot.orchestration.runs[0]
  run.gates[0].status = 'unresolved'
  run.tasks[1].status = 'unblocked'

  const report = analyzeUsage(snapshot)
  assert.equal(report.score, baseline.score)
  assert.equal(
    report.optionalCapabilities.find((item) => item.id === 'orchestration')?.warning,
    '1 个待处理决策门、0 个阻塞任务。'
  )
})

test('external plugin count excludes the coach itself, official, and local dev plugins', () => {
  const snapshot = sampleSnapshot()
  snapshot.plugins = [
    {
      key: 'local.usage-coach',
      name: 'Orca Usage Coach',
      version: '0.3.0',
      status: 'idle',
      isDev: true,
      official: false,
      bundled: false,
      capabilities: 1
    },
    {
      key: 'local.dev-helper',
      name: 'Dev helper',
      version: '0.1.0',
      status: 'idle',
      isDev: true,
      official: false,
      bundled: false,
      capabilities: 0
    },
    {
      key: 'stablyai.theme',
      name: 'Theme',
      version: '1.0.0',
      status: 'idle',
      isDev: false,
      official: true,
      bundled: true,
      capabilities: 0
    },
    {
      key: 'community.tool',
      name: 'Community tool',
      version: '1.0.0',
      status: 'idle',
      isDev: false,
      official: false,
      bundled: false,
      capabilities: 0
    }
  ]
  const report = analyzeUsage(snapshot)
  const capability = report.optionalCapabilities.find((item) => item.id === 'plugins')
  assert.ok((capability?.summary ?? '').includes('4 个插件（1 个扩展/社区插件）'))
})
