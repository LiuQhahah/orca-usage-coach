// Reads Orca's own state through the CLI, one --json call per source. A source that fails or
// returns an incomplete page is recorded in coverage instead of being treated as empty.
import type {
  AgentSession,
  Automation,
  AutomationRun,
  HostInfo,
  McpInfo,
  PluginInfo,
  RepoInfo,
  SourceCoverage,
  SourceId,
  UsageSnapshot,
  Worktree
} from './protocol'

export type Runner = (args: readonly string[]) => Promise<unknown>

const AUTOMATION_RUN_PAGE_SIZE = 100
const MAX_AUTOMATION_RUN_PAGES = 50

type ExecFileCallback = (error: Error | null, stdout: string, stderr: string) => void
type ChildProcessModule = {
  execFile: (
    file: string,
    args: readonly string[],
    options: { timeout?: number; maxBuffer?: number },
    callback: ExecFileCallback
  ) => void
}

function errorText(value: unknown): string {
  if (typeof value === 'string') return value
  if (value && typeof value === 'object' && 'message' in value) {
    const message = (value as { message?: unknown }).message
    if (typeof message === 'string') return message
  }
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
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
  if (parsed && typeof parsed === 'object') {
    if (parsed.ok === false) throw new Error(errorText(parsed.error ?? 'Orca CLI 返回失败'))
    if ('result' in parsed) return parsed.result
  }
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
    hostId: text(item, 'hostId'),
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

type AgentFields = {
  item: Record<string, unknown>
  id: string
  agent: string
  kind: string
  state: string
  title: string
  updatedAt: number
}

function parseAgentFields(value: unknown): AgentFields | null {
  const item = record(value)
  if (!item) return null
  const id = text(item, 'orcaSessionId') || text(item, 'id')
  if (!id) return null
  return {
    item,
    id,
    agent: text(item, 'agent') || text(item, 'agentType'),
    kind: text(item, 'kind'),
    state: text(item, 'state'),
    title: text(item, 'title') || text(item, 'taskTitle') || text(item, 'conversationName'),
    updatedAt: number(item, 'updatedAt')
  }
}

function parseAgent(value: unknown): AgentSession | null {
  const fields = parseAgentFields(value)
  if (!fields) return null
  return {
    id: fields.id,
    agent: fields.agent,
    kind: fields.kind,
    state: fields.state,
    title: fields.title,
    workspace: text(fields.item, 'workspace'),
    repo: text(fields.item, 'repo'),
    hostId: text(fields.item, 'hostId'),
    worktreeId: text(fields.item, 'worktreeId'),
    updatedAt: fields.updatedAt
  }
}

function parseEmbeddedAgent(value: unknown, worktree: Worktree): AgentSession | null {
  const fields = parseAgentFields(value)
  if (!fields) return null
  return {
    id: fields.id,
    agent: fields.agent,
    kind: fields.kind,
    state: fields.state,
    title: fields.title,
    workspace: worktree.name,
    repo: worktree.repo,
    hostId: worktree.hostId,
    worktreeId: worktree.id,
    updatedAt: fields.updatedAt || worktree.lastActivityAt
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

function parseAutomation(
  value: unknown,
  runs: AutomationRun[],
  runsAvailable: boolean
): Automation | null {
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
    runsAvailable,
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

type SourceDefinition = {
  key: string
  args: readonly string[]
  label: string
  source: SourceId
}

type SourceResult = { value: unknown; error?: string }

function sourceIssues(value: unknown): string[] {
  const item = record(value)
  if (!item) return []
  const issues: string[] = []
  if (boolean(item, 'truncated')) {
    const total = number(item, 'totalCount')
    issues.push(total > 0 ? `结果被截断（共 ${total} 条）` : '结果被截断')
  }
  const omitted = array(record(item.hostScope)?.omittedHostIds).filter(
    (host): host is string => typeof host === 'string' && host !== ''
  )
  if (omitted.length > 0) issues.push(`未覆盖主机：${omitted.join('、')}`)
  return issues
}

export async function collectSnapshot(run: Runner = runOrcaJson): Promise<UsageSnapshot> {
  const warnings: string[] = []
  async function safe(args: readonly string[], label: string): Promise<SourceResult> {
    try {
      return { value: await run(args) }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      warnings.push(`${label} 读取失败：${message}`)
      return { value: null, error: message }
    }
  }

  const definitions: SourceDefinition[] = [
    {
      key: 'worktrees',
      args: ['worktree', 'ps', '--limit', '10000'],
      label: '工作区',
      source: 'worktrees'
    },
    { key: 'repos', args: ['repo', 'list'], label: '仓库', source: 'repos' },
    { key: 'agents', args: ['agent', 'list'], label: 'Agent 会话', source: 'agents' },
    { key: 'hosts', args: ['host', 'list'], label: '主机', source: 'hosts' },
    { key: 'automations', args: ['automations', 'list'], label: '自动化', source: 'automations' },
    { key: 'plugins', args: ['plugin', 'list'], label: '插件', source: 'plugins' },
    { key: 'mcp', args: ['mcp', 'list'], label: 'MCP', source: 'mcp' }
  ]

  const results = await Promise.all(
    definitions.map(async (definition) => ({
      definition,
      result: await safe(definition.args, definition.label)
    }))
  )
  const raw = new Map(results.map((item) => [item.definition.key, item.result.value]))
  const coverage: SourceCoverage[] = []
  for (const { definition, result } of results) {
    if (result.error) {
      coverage.push({
        id: definition.source,
        label: definition.label,
        status: 'failed',
        detail: result.error
      })
      continue
    }
    const issues = sourceIssues(result.value)
    if (issues.length > 0) {
      warnings.push(`${definition.label} 覆盖不完整：${issues.join('；')}`)
    }
    coverage.push({
      id: definition.source,
      label: definition.label,
      status: issues.length > 0 ? 'partial' : 'ok',
      detail: issues.join('；')
    })
  }

  const rawWorktrees = array(record(raw.get('worktrees'))?.worktrees)
  const parsedWorktrees = rawWorktrees.map((value) => ({ value, worktree: parseWorktree(value) }))
  const worktrees = compact(parsedWorktrees.map((entry) => entry.worktree))
  const embeddedAgents: AgentSession[] = []
  for (const { value, worktree } of parsedWorktrees) {
    if (!worktree) continue
    const item = record(value)
    if (!item) continue
    for (const rawAgent of array(item.agents)) {
      const agent = parseEmbeddedAgent(rawAgent, worktree)
      if (agent) embeddedAgents.push(agent)
    }
  }

  const agents = compact(array(record(raw.get('agents'))?.agents).map(parseAgent))
  const agentById = new Map(agents.map((agent) => [agent.id, agent]))
  for (const embedded of embeddedAgents) {
    const existing = agentById.get(embedded.id)
    if (!existing) {
      agents.push(embedded)
      agentById.set(embedded.id, embedded)
      continue
    }
    if (!existing.worktreeId) existing.worktreeId = embedded.worktreeId
    if (!existing.workspace) existing.workspace = embedded.workspace
    if (!existing.repo) existing.repo = embedded.repo
    if (!existing.hostId) existing.hostId = embedded.hostId
  }

  const repos = compact(array(record(raw.get('repos'))?.repos).map(parseRepo))
  const hosts = compact(array(record(raw.get('hosts'))?.hosts).map(parseHost))
  const plugins = compact(array(record(raw.get('plugins'))?.plugins).map(parsePlugin))
  const mcp = compact(array(record(raw.get('mcp'))?.servers).map(parseMcp))

  const automationItems = array(record(raw.get('automations'))?.automations)
  const runErrors: string[] = []
  const runIssues: string[] = []
  const automations = compact(
    await Promise.all(
      automationItems.map(async (value) => {
        const item = record(value)
        const id = text(item, 'id')
        if (!id) return null
        const name = text(item, 'name') || id
        const label = `自动化「${name}」运行记录`
        const runs: AutomationRun[] = []
        const seenCursors = new Set<string>()
        let cursor: string | undefined
        let pages = 0
        let failed = false
        for (;;) {
          const args = [
            'automations',
            'runs',
            '--id',
            id,
            '--limit',
            String(AUTOMATION_RUN_PAGE_SIZE)
          ]
          if (cursor) args.push('--cursor', cursor)
          const page = await safe(args, label)
          if (page.error) {
            runErrors.push(`${name}：${page.error}`)
            failed = true
            break
          }
          pages += 1
          const issues = sourceIssues(page.value)
          if (issues.length > 0) runIssues.push(`${name}：${issues.join('；')}`)
          runs.push(...compact(array(record(page.value)?.runs).map(parseAutomationRun)))
          const next = record(page.value)?.nextCursor
          if (typeof next !== 'string' || next === '') break
          if (seenCursors.has(next)) {
            runIssues.push(`${name}：运行记录分页游标重复，已停止翻页`)
            break
          }
          if (pages >= MAX_AUTOMATION_RUN_PAGES) {
            runIssues.push(
              `${name}：运行记录超过 ${MAX_AUTOMATION_RUN_PAGES * AUTOMATION_RUN_PAGE_SIZE} 条，未继续翻页`
            )
            break
          }
          seenCursors.add(next)
          cursor = next
        }
        return parseAutomation(value, runs, !failed)
      })
    )
  )
  if (coverage.some((item) => item.id === 'automations' && item.status === 'failed')) {
    coverage.push({
      id: 'automation-runs',
      label: '自动化运行记录',
      status: 'failed',
      detail: '自动化列表读取失败，未查询运行记录'
    })
  } else {
    const details = [...runErrors, ...runIssues]
    coverage.push({
      id: 'automation-runs',
      label: '自动化运行记录',
      status: runErrors.length > 0 ? 'failed' : runIssues.length > 0 ? 'partial' : 'ok',
      detail: details.join('；')
    })
    if (runIssues.length > 0) warnings.push(`自动化运行记录覆盖不完整：${runIssues.join('；')}`)
  }

  return {
    generatedAt: Date.now(),
    worktrees,
    agents,
    automations,
    repos,
    hosts,
    plugins,
    mcp,
    coverage,
    warnings
  }
}
