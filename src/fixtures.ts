// Deterministic snapshots for tests and `orca plugin check`. Not imported by the panel or worker.
import { analyzeUsage } from './analyzer'
import type {
  AgentSession,
  SourceCoverage,
  UsageReport,
  UsageSnapshot,
  Worktree
} from './protocol'

const NOW = Date.parse('2026-12-15T08:00:00Z')
const DAY = 24 * 60 * 60 * 1000

function worktree(overrides: Partial<Worktree> & { id: string; name: string }): Worktree {
  const { id, name, ...rest } = overrides
  const repo = rest.repo ?? name
  return {
    id,
    repoId: `repo:${repo}`,
    repo,
    hostId: rest.hostId ?? 'local',
    name,
    path: `/tmp/${overrides.name}`,
    kind: 'git',
    branch: 'refs/heads/main',
    status: 'active',
    workspaceStatus: 'in-progress',
    isMain: false,
    isArchived: false,
    comment: '',
    unread: false,
    liveTerminals: 1,
    agentCount: 0,
    createdAt: NOW - 30 * DAY,
    links: [],
    lastActivityAt: NOW,
    ...rest
  }
}

function agent(overrides: Partial<AgentSession> & { id: string; workspace: string }): AgentSession {
  const { id, workspace, ...rest } = overrides
  return {
    id,
    agent: 'dsh',
    kind: 'terminal',
    state: 'done',
    title: 'Task',
    workspace,
    repo: '',
    hostId: 'local',
    worktreeId: '',
    updatedAt: NOW,
    ...rest
  }
}

function okCoverage(): SourceCoverage[] {
  return [
    { id: 'worktrees', label: '工作区', status: 'ok', detail: '' },
    { id: 'repos', label: '仓库', status: 'ok', detail: '' },
    { id: 'agents', label: 'Agent 会话', status: 'ok', detail: '' },
    { id: 'agent-hooks', label: 'Agent 状态 hooks', status: 'ok', detail: '' },
    { id: 'hosts', label: '主机', status: 'ok', detail: '' },
    { id: 'automations', label: '自动化', status: 'ok', detail: '' },
    { id: 'plugins', label: '插件', status: 'ok', detail: '' },
    { id: 'mcp', label: 'MCP', status: 'ok', detail: '' },
    { id: 'bots', label: 'Bot', status: 'ok', detail: '' },
    { id: 'orchestration', label: '编排运行', status: 'ok', detail: '' },
    { id: 'orchestration-mail', label: '编排消息', status: 'ok', detail: '' },
    { id: 'automation-runs', label: '自动化运行记录', status: 'ok', detail: '' }
  ]
}

export function sampleSnapshot(): UsageSnapshot {
  return {
    generatedAt: NOW,
    worktrees: [
      worktree({
        id: 'w-atlas',
        repo: 'Atlas',
        name: 'Atlas',
        isMain: true,
        status: 'working'
      }),
      worktree({
        id: 'w-cedar',
        repo: 'metrics-db',
        name: 'cedar',
        branch: 'refs/heads/feature/cedar',
        status: 'working',
        comment: 'implemented parser; next run tests',
        links: [{ kind: 'issue', label: 'Issue #42', state: 'open' }]
      }),
      worktree({
        id: 'w-maple',
        repo: 'dashboard-web',
        name: 'maple',
        branch: 'refs/heads/feature/maple'
      }),
      worktree({
        id: 'w-release',
        repo: 'metrics-db',
        name: 'release',
        branch: 'refs/heads/feature/release',
        workspaceStatus: 'in-review',
        comment: 'ready for review',
        links: [{ kind: 'pr', label: 'PR #12', state: 'open' }]
      }),
      worktree({
        id: 'w-old',
        repo: 'dashboard-web',
        name: 'old-worktree',
        status: 'inactive',
        lastActivityAt: NOW - 20 * DAY
      }),
      worktree({
        id: 'w-data',
        repo: 'data-platform',
        name: 'main',
        isMain: true,
        status: 'inactive',
        lastActivityAt: NOW - 30 * DAY
      }),
      worktree({
        id: 'w-docs',
        repo: 'docs',
        name: 'docs workspace',
        kind: 'folder-workspace',
        path: '/tmp/docs',
        branch: ''
      })
    ],
    agents: [
      agent({
        id: 'a-atlas',
        workspace: 'Atlas',
        repo: 'Atlas',
        worktreeId: 'w-atlas',
        state: 'waiting'
      }),
      agent({
        id: 'a-cedar-1',
        workspace: 'cedar',
        repo: 'metrics-db',
        worktreeId: 'w-cedar',
        state: 'working'
      }),
      agent({
        id: 'a-cedar-2',
        workspace: 'cedar',
        repo: 'metrics-db',
        worktreeId: 'w-cedar',
        agent: 'codex',
        state: 'working'
      }),
      agent({
        id: 'a-maple',
        workspace: 'maple',
        repo: 'dashboard-web',
        worktreeId: 'w-maple',
        state: 'done'
      }),
      agent({
        id: 'a-release',
        workspace: 'release',
        repo: 'metrics-db',
        worktreeId: 'w-release',
        agent: 'codex',
        state: 'done',
        updatedAt: NOW - DAY
      })
    ],
    agentHooks: {
      enabled: true,
      statuses: [
        { agent: 'dsh', state: 'installed', managedHooksPresent: true },
        { agent: 'codex', state: 'installed', managedHooksPresent: true },
        { agent: 'claude', state: 'installed', managedHooksPresent: true }
      ]
    },
    automations: [
      {
        id: 'auto-1',
        name: 'Nightly dependency check',
        agentId: 'claude',
        enabled: true,
        workspaceMode: 'existing',
        workspace: 'docs workspace',
        rrule: 'FREQ=DAILY;BYHOUR=10;BYMINUTE=10',
        lastRunAt: NOW,
        runsAvailable: true,
        runs: [
          {
            number: 13,
            status: 'dispatched',
            error: '',
            errorCode: '',
            output: '',
            createdAt: NOW
          },
          {
            number: 12,
            status: 'dispatch_failed',
            error: 'Orca stopped watching this run after 6h without a completion signal.',
            errorCode: 'watchTimedOut',
            output: 'launch.sh:2: command not found: claude',
            createdAt: NOW - DAY
          },
          {
            number: 11,
            status: 'dispatch_failed',
            error: 'Orca stopped watching this run after 6h without a completion signal.',
            errorCode: 'watchTimedOut',
            output: 'launch.sh:2: command not found: claude',
            createdAt: NOW - 2 * DAY
          }
        ]
      }
    ],
    repos: [
      {
        id: 'repo:Atlas',
        name: 'Atlas',
        path: '/tmp/Atlas',
        kind: 'git',
        setup: 'npm ci',
        archive: 'npm run clean',
        visibility: 'hide',
        sharedDirectoryCount: 0,
        includePathCount: 2
      },
      {
        id: 'repo:metrics-db',
        name: 'metrics-db',
        path: '/tmp/metrics-db',
        kind: 'git',
        setup: 'pnpm install',
        archive: '',
        visibility: 'hide',
        sharedDirectoryCount: 2,
        includePathCount: 0
      },
      {
        id: 'repo:dashboard-web',
        name: 'dashboard-web',
        path: '/tmp/dashboard-web',
        kind: 'git',
        setup: '',
        archive: '',
        visibility: 'hide',
        sharedDirectoryCount: 0,
        includePathCount: 0
      },
      {
        id: 'repo:data-platform',
        name: 'data-platform',
        path: '/tmp/data-platform',
        kind: 'git',
        setup: '',
        archive: '',
        visibility: 'hide',
        sharedDirectoryCount: 0,
        includePathCount: 0
      },
      {
        id: 'repo:docs',
        name: 'docs',
        path: '/tmp/docs',
        kind: 'folder',
        setup: '',
        archive: '',
        visibility: 'hide',
        sharedDirectoryCount: 0,
        includePathCount: 0
      }
    ],
    hosts: [
      { name: 'this machine', kind: 'local', connected: true },
      { name: 'build-host', kind: 'ssh', connected: false },
      { name: 'gpu-host', kind: 'ssh', connected: false }
    ],
    plugins: [
      {
        key: 'stablyai.orca-github-vscode-theme',
        name: 'GitHub Themes for Orca',
        version: '1.0.0',
        status: 'idle',
        isDev: false,
        official: true,
        bundled: true,
        capabilities: 0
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
    ],
    mcp: [
      {
        name: 'notion',
        enabledForNewWorkspaces: true,
        enabledWorkspaceCount: 0
      }
    ],
    bots: [
      {
        id: 'bot-review',
        name: 'Pull request review',
        agent: 'pi',
        paused: false,
        specialty: 'Reviews pull requests and lists risky changes.',
        chatCount: 1
      },
      {
        id: 'bot-spec',
        name: 'Spec drafting',
        agent: 'pi',
        paused: false,
        specialty: 'Turns a discussion into a short spec.',
        chatCount: 1
      }
    ],
    orchestration: {
      runs: [
        {
          id: 'run-1',
          objective: 'Ship release',
          legacy: false,
          tasks: [
            { id: 't-1', title: 'Build', status: 'done', result: '' },
            { id: 't-2', title: 'Verify', status: 'blocked', result: '' }
          ],
          gates: [{ id: 'g-1', question: 'Approve deploy?', status: 'pending' }]
        }
      ],
      messages: [
        {
          id: 'm-1',
          type: 'handoff',
          from: 'coordinator',
          to: 'worker',
          subject: 'Take over verification'
        }
      ]
    },
    coverage: okCoverage(),
    warnings: []
  }
}

export function healthySnapshot(): UsageSnapshot {
  const snapshot = sampleSnapshot()
  snapshot.worktrees = [
    worktree({
      id: 'w-atlas',
      repo: 'Atlas',
      name: 'Atlas',
      isMain: true,
      lastActivityAt: NOW - 40 * DAY
    }),
    worktree({
      id: 'w-cedar',
      repo: 'metrics-db',
      name: 'cedar',
      branch: 'refs/heads/feature/cedar',
      status: 'working',
      workspaceStatus: 'in-review',
      comment: 'implemented parser; ready for review',
      links: [{ kind: 'issue', label: 'Issue #42', state: 'open' }]
    }),
    worktree({
      id: 'w-maple',
      repo: 'dashboard-web',
      name: 'maple',
      branch: 'refs/heads/feature/maple',
      status: 'working',
      workspaceStatus: 'completed',
      comment: 'shipped; cleanup notes recorded',
      links: [{ kind: 'issue', label: 'Issue #77', state: 'closed' }]
    }),
    worktree({
      id: 'w-release',
      repo: 'metrics-db',
      name: 'release',
      branch: 'refs/heads/feature/release',
      workspaceStatus: 'in-review',
      comment: 'ready for review',
      links: [{ kind: 'pr', label: 'PR #12', state: 'open' }]
    })
  ]
  snapshot.agents = [
    agent({
      id: 'a-cedar-1',
      workspace: 'cedar',
      repo: 'metrics-db',
      worktreeId: 'w-cedar',
      state: 'working'
    }),
    agent({
      id: 'a-maple',
      workspace: 'maple',
      repo: 'dashboard-web',
      worktreeId: 'w-maple',
      agent: 'codex',
      state: 'working'
    }),
    agent({
      id: 'a-release',
      workspace: 'release',
      repo: 'metrics-db',
      worktreeId: 'w-release',
      agent: 'codex',
      state: 'done',
      updatedAt: NOW - DAY
    })
  ]
  snapshot.repos = snapshot.repos.map((repo) => {
    if (repo.name === 'metrics-db' || repo.name === 'dashboard-web') {
      return {
        ...repo,
        setup: 'pnpm install',
        archive: 'pnpm clean',
        sharedDirectoryCount: 2,
        includePathCount: 1
      }
    }
    return repo
  })
  snapshot.automations = [
    {
      ...snapshot.automations[0],
      runs: [
        {
          number: 14,
          status: 'completed',
          error: '',
          errorCode: '',
          output: '',
          createdAt: NOW
        }
      ]
    }
  ]
  snapshot.hosts = [{ name: 'this machine', kind: 'local', connected: true }]
  snapshot.mcp = [{ name: 'notion', enabledForNewWorkspaces: true, enabledWorkspaceCount: 2 }]
  snapshot.bots = []
  snapshot.orchestration = { runs: [], messages: [] }
  snapshot.plugins = snapshot.plugins.filter((plugin) => plugin.official)
  return snapshot
}

export function sampleReport(): UsageReport {
  return analyzeUsage(sampleSnapshot())
}

export function healthyReport(): UsageReport {
  return analyzeUsage(healthySnapshot())
}
