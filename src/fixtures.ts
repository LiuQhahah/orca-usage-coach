// Deterministic snapshots for tests and `orca plugin check`. Not imported by the panel or worker.
import { analyzeUsage } from './analyzer'
import type { AgentSession, UsageReport, UsageSnapshot, Worktree } from './protocol'

const NOW = Date.parse('2026-12-15T08:00:00Z')

function worktree(overrides: Partial<Worktree> & { id: string; name: string }): Worktree {
  const { id, name, ...rest } = overrides
  return {
    id,
    repo: rest.repo ?? name,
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
    createdAt: NOW - 30 * 24 * 60 * 60 * 1000,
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
    updatedAt: NOW,
    ...rest
  }
}

export function sampleSnapshot(): UsageSnapshot {
  return {
    generatedAt: NOW,
    worktrees: [
      worktree({
        id: 'w-dwell',
        repo: 'Dwell',
        name: 'Dwell',
        isMain: true,
        status: 'working',
        liveTerminals: 3
      }),
      worktree({
        id: 'w-otter',
        repo: 'greptimedb',
        name: 'otter',
        branch: 'refs/heads/LiuQhahah/otter',
        status: 'working',
        liveTerminals: 2
      }),
      worktree({
        id: 'w-bream',
        repo: 'work-dashboard',
        name: 'bream',
        branch: 'refs/heads/qiang-liu_tmemu/bream'
      }),
      worktree({
        id: 'w-iam',
        repo: 'iam',
        name: 'iam workspace',
        kind: 'folder-workspace',
        path: '/tmp/iam',
        branch: ''
      }),
      worktree({
        id: 'w-data',
        repo: 'data-platform',
        name: 'main',
        isMain: true,
        status: 'active'
      }),
      worktree({
        id: 'w-old',
        repo: 'old-repo',
        name: 'old-worktree',
        status: 'inactive',
        liveTerminals: 0,
        lastActivityAt: NOW - 10 * 24 * 60 * 60 * 1000
      }),
      worktree({
        id: 'w-spec',
        repo: 'spec',
        name: 'Spec drafting',
        kind: 'folder-workspace',
        path: '/tmp/spec',
        branch: '',
        status: 'inactive',
        liveTerminals: 0
      })
    ],
    agents: [
      agent({ id: 'a-dwell', workspace: 'Dwell', repo: 'Dwell', state: 'waiting' }),
      agent({ id: 'a-otter-1', workspace: 'otter', repo: 'greptimedb', state: 'working' }),
      agent({ id: 'a-otter-2', workspace: 'otter', repo: 'greptimedb', state: 'done' }),
      agent({ id: 'a-bream', workspace: 'bream', repo: 'work-dashboard', state: 'done' }),
      agent({ id: 'a-iam', workspace: 'iam workspace', state: 'working' }),
      agent({ id: 'a-pi', workspace: 'Spec drafting', agent: 'pi', kind: 'chat', state: 'done' })
    ],
    automations: [
      {
        id: 'auto-1',
        name: 'Password Update 每日巡检',
        agentId: 'claude',
        enabled: true,
        workspaceMode: 'existing',
        workspace: 'iam/docs',
        rrule: 'FREQ=DAILY;BYHOUR=10;BYMINUTE=10',
        lastRunAt: NOW,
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
            createdAt: NOW - 24 * 60 * 60 * 1000
          },
          {
            number: 11,
            status: 'dispatch_failed',
            error: 'Orca stopped watching this run after 6h without a completion signal.',
            errorCode: 'watchTimedOut',
            output: 'launch.sh:2: command not found: claude',
            createdAt: NOW - 48 * 60 * 60 * 1000
          }
        ]
      }
    ],
    repos: [
      {
        name: 'Dwell',
        path: '/tmp/Dwell',
        kind: 'git',
        setup: 'npm install',
        archive: '',
        visibility: 'hide'
      },
      {
        name: 'greptimedb',
        path: '/tmp/greptimedb',
        kind: 'git',
        setup: '',
        archive: '',
        visibility: 'hide'
      },
      {
        name: 'work-dashboard',
        path: '/tmp/work-dashboard',
        kind: 'git',
        setup: '',
        archive: '',
        visibility: 'hide'
      },
      {
        name: 'iam',
        path: '/tmp/iam',
        kind: 'git',
        setup: '',
        archive: '',
        visibility: 'hide'
      }
    ],
    hosts: [
      { name: 'this machine', kind: 'local', connected: true },
      { name: 'tgu', kind: 'ssh', connected: false },
      { name: 'rius', kind: 'ssh', connected: false }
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
        key: 'local.work-dashboard',
        name: 'Work Dashboard',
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
    installedAgents: ['dsh', 'pi', 'codex'],
    warnings: []
  }
}

export function sampleReport(): UsageReport {
  return analyzeUsage(sampleSnapshot())
}
