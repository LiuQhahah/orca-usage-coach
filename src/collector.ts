// Reads Orca's own state through the CLI, one --json call per source. A source that fails is
// reported as a warning instead of taking the whole report down.
import type {
  AgentSession,
  Automation,
  AutomationRun,
  HostInfo,
  McpInfo,
  PluginInfo,
  RepoInfo,
  UsageSnapshot,
  Worktree
} from './protocol'

export type Runner = (args: readonly string[]) => Promise<unknown>

type ExecFileCallback = (error: Error | null, stdout: string, stderr: string) => void
type ChildProcessModule = {
  execFile: (
    file: string,
    args: readonly string[],
    options: { timeout?: number; maxBuffer?: number },
    callback: ExecFileCallback
  ) => void
}

export async function runOrcaJson(args: readonly string[]): Promise<unknown> {
  const module = (await import('node:child_process')) as unknown as ChildProcessModule
  const stdout = await new Promise<string>((resolve, reject) => {
    module.execFile(
      'orca',
      [...args, '--json'],
      { timeout: 30_000, maxBuffer: 32 * 1024 * 1024 },
      (error, out) => {
        if (error) reject(error)
        else resolve(out)
      }
    )
  })
  const parsed = JSON.parse(stdout) as { result?: unknown; ok?: boolean; error?: unknown }
  if (parsed && typeof parsed === 'object' && 'result' in parsed) return parsed.result
  return parsed
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function array(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

function text(source: Record<string, unknown> | null, key: string): string {
  const value = source?.[key]
  return typeof value === 'string' ? value : value === null || value === undefined ? '' : String(value)
}

function number(source: Record<string, unknown> | null, key: string): number {
  const value = source?.[key]
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

function boolean(source: Record<string, unknown> | null, key: string): boolean {
  return source?.[key] === true
}

function truncate(value: string, max: number): string {
  return value.length <= max ? value : value.slice(0, max) + '…'
}

function parseWorktree(value: unknown): Worktree | null {
  const item = record(value)
  if (!item) return null
  const id = text(item, 'worktreeId') || text(item, 'id')
  if (!id) return null
  return {
    id,
    repo: text(item, 'repo'),
    name: text(item, 'displayName') || text(item, 'branch') || id,
    path: text(item, 'path'),
    kind: text(item, 'workspaceKind') || 'git',
    branch: text(item, 'branch'),
    status: text(item, 'status'),
    workspaceStatus: text(item, 'workspaceStatus'),
    isMain: boolean(item, 'isMainWorktree'),
    isArchived: boolean(item, 'isArchived'),
    comment: text(item, 'comment'),
    unread: boolean(item, 'unread'),
    liveTerminals: number(item, 'liveTerminalCount'),
    agentCount: array(item.agents).length,
    createdAt: number(item, 'createdAt'),
    lastActivityAt: number(item, 'lastActivityAt')
  }
}

function parseAgent(value: unknown): AgentSession | null {
  const item = record(value)
  if (!item) return null
  const id = text(item, 'orcaSessionId') || text(item, 'id')
  if (!id) return null
  return {
    id,
    agent: text(item, 'agent'),
    kind: text(item, 'kind'),
    state: text(item, 'state'),
    title: text(item, 'title') || text(item, 'taskTitle'),
    workspace: text(item, 'workspace'),
    repo: text(item, 'repo'),
    hostId: text(item, 'hostId'),
    updatedAt: number(item, 'updatedAt')
  }
}

function parseAutomationRun(value: unknown): AutomationRun | null {
  const item = record(value)
  if (!item) return null
  const output = record(item.outputSnapshot)
  return {
    number: number(item, 'runNumber'),
    status: text(item, 'status'),
    error: text(item, 'error'),
    errorCode: text(item, 'errorCode'),
    output: truncate(text(output, 'content'), 2000),
    createdAt: number(item, 'createdAt')
  }
}

function parseAutomation(value: unknown, runs: AutomationRun[]): Automation | null {
  const item = record(value)
  if (!item) return null
  const id = text(item, 'id')
  if (!id) return null
  return {
    id,
    name: text(item, 'name') || id,
    agentId: text(item, 'agentId'),
    enabled: boolean(item, 'enabled'),
    workspaceMode: text(item, 'workspaceMode'),
    workspace: text(item, 'workspaceDisplayName') || text(item, 'workspaceId'),
    rrule: text(item, 'rrule') || text(item, 'trigger'),
    lastRunAt: number(item, 'lastRunAt'),
    runs
  }
}

function parseRepo(value: unknown): RepoInfo | null {
  const item = record(value)
  if (!item) return null
  const hooks = record(item.hookSettings)
  const scripts = record(hooks?.scripts)
  return {
    name: text(item, 'displayName') || text(item, 'path'),
    path: text(item, 'path'),
    kind: text(item, 'kind'),
    setup: text(scripts, 'setup'),
    archive: text(scripts, 'archive'),
    visibility: text(item, 'externalWorktreeVisibility')
  }
}

function parseHost(value: unknown): HostInfo | null {
  const item = record(value)
  if (!item) return null
  return {
    name: text(item, 'name') || text(item, 'machineName'),
    kind: text(item, 'kind'),
    connected: boolean(item, 'connected')
  }
}

function parsePlugin(value: unknown): PluginInfo | null {
  const item = record(value)
  if (!item) return null
  return {
    key: text(item, 'pluginKey'),
    name: text(item, 'name'),
    version: text(item, 'version'),
    status: text(item, 'status'),
    isDev: boolean(item, 'isDev'),
    official: boolean(item, 'official'),
    bundled: boolean(item, 'bundled'),
    capabilities: array(item.capabilities).length
  }
}

function parseMcp(value: unknown): McpInfo | null {
  const item = record(value)
  if (!item) return null
  return {
    name: text(item, 'name'),
    enabledForNewWorkspaces: boolean(item, 'enabledForNewWorkspaces'),
    enabledWorkspaceCount: number(item, 'enabledWorkspaceCount')
  }
}

function compact<T>(values: (T | null)[]): T[] {
  return values.filter((value): value is T => value !== null)
}

export async function collectSnapshot(run: Runner = runOrcaJson): Promise<UsageSnapshot> {
  const warnings: string[] = []
  async function safe(args: readonly string[], label: string): Promise<unknown> {
    try {
      return await run(args)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      warnings.push(`${label} 读取失败：${message}`)
      return null
    }
  }

  const definitions: { key: string; args: readonly string[]; label: string }[] = [
    { key: 'worktrees', args: ['worktree', 'ps'], label: '工作区' },
    { key: 'repos', args: ['repo', 'list'], label: '仓库' },
    { key: 'agents', args: ['agent', 'list'], label: 'Agent 会话' },
    { key: 'hosts', args: ['host', 'list'], label: '主机' },
    { key: 'automations', args: ['automations', 'list'], label: '自动化' },
    { key: 'plugins', args: ['plugin', 'list'], label: '插件' },
    { key: 'mcp', args: ['mcp', 'list'], label: 'MCP' },
    { key: 'installed', args: ['agent', 'installed'], label: '已安装 Agent' }
  ]

  const results = await Promise.all(
    definitions.map(async (definition) => ({
      key: definition.key,
      result: await safe(definition.args, definition.label)
    }))
  )
  const raw = new Map(results.map((item) => [item.key, item.result]))

  const worktrees = compact(array(record(raw.get('worktrees'))?.worktrees).map(parseWorktree))
  const agents = compact(array(record(raw.get('agents'))?.agents).map(parseAgent))
  const repos = compact(array(record(raw.get('repos'))?.repos).map(parseRepo))
  const hosts = compact(array(record(raw.get('hosts'))?.hosts).map(parseHost))
  const plugins = compact(array(record(raw.get('plugins'))?.plugins).map(parsePlugin))
  const mcp = compact(array(record(raw.get('mcp'))?.servers).map(parseMcp))
  const installedAgents = compact(
    array(record(raw.get('installed'))?.agents).map((value) => {
      const item = record(value)
      const id = text(item, 'id')
      return id || null
    })
  )

  const automationItems = array(record(raw.get('automations'))?.automations)
  const automations = compact(
    await Promise.all(
      automationItems.map(async (value) => {
        const item = record(value)
        const id = text(item, 'id')
        if (!id) return null
        const runsResult = await safe(
          ['automations', 'runs', '--id', id, '--limit', '6'],
          `自动化「${text(item, 'name') || id}」运行记录`
        )
        const runs = compact(
          array(record(runsResult)?.runs).map(parseAutomationRun)
        )
        return parseAutomation(value, runs)
      })
    )
  )

  return {
    generatedAt: Date.now(),
    worktrees,
    agents,
    automations,
    repos,
    hosts,
    plugins,
    mcp,
    installedAgents,
    warnings
  }
}
