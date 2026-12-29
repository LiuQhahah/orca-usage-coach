// Reads Orca's own state through the CLI, one --json call per source. A source that fails or
// returns an incomplete page is recorded in coverage instead of being treated as empty.
import type {
  AgentHookStatus,
  AgentSession,
  Automation,
  AutomationRun,
  BotInfo,
  DecisionGate,
  HostInfo,
  McpInfo,
  OrchestrationMessage,
  OrchestrationRun,
  OrchestrationTask,
  PluginInfo,
  RepoInfo,
  SourceCoverage,
  SourceId,
  UsageSnapshot,
  Worktree,
  WorktreeLink,
  WorktreeLinkKind
} from './protocol'
import { readRepoConfig } from './repo-config'
import type { RepoConfigReader } from './repo-config'
import { activeGitRepoRefs, matchRepoInfo } from './worktree-index'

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

function scalarText(value: unknown): string {
  if (typeof value === 'string') return value.trim()
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return ''
}

function trimmedString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function linkNumber(value: unknown): string {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? String(value) : ''
}

function parseLinkValue(
  value: unknown,
  kind: WorktreeLinkKind,
  prefix: string
): WorktreeLink | null {
  const scalar = trimmedString(value) || linkNumber(value)
  if (scalar !== '') {
    if (/^-?\d+$/.test(scalar) && Number(scalar) <= 0) return null
    return { kind, label: `${prefix} ${scalar}`, state: '' }
  }
  const item = record(value)
  if (!item) return null
  const identifier =
    linkNumber(item.number) ||
    scalarText(item.id) ||
    scalarText(item.key) ||
    scalarText(item.identifier)
  const title = trimmedString(item.title) || trimmedString(item.subject)
  const url = trimmedString(item.url) || trimmedString(item.href)
  const label = identifier ? `#${identifier}` : title || url
  if (!label) return null
  const state = text(item, 'state') || text(item, 'status')
  return { kind, label: `${prefix} ${label}`, state }
}

function inferLinkKind(item: Record<string, unknown>, url: string): WorktreeLinkKind {
  const hint = [item.kind, item.type, item.source]
    .map(trimmedString).join(' ').toLowerCase().split(/[^a-z0-9]+/)
  const lowerUrl = url.toLowerCase()
  if (lowerUrl.includes('/pull/')) return 'pr'
  if (lowerUrl.includes('/merge_requests/')) return 'gitlab-mr'
  if (lowerUrl.includes('linear.app')) return 'linear'
  if (lowerUrl.includes('/browse/')) return 'jira'
  if (lowerUrl.includes('/-/issues/')) return 'gitlab-issue'
  if (lowerUrl.includes('/issues/')) return hint.includes('gitlab') ? 'gitlab-issue' : 'issue'
  if (hint.includes('pull') || hint.includes('pr')) return 'pr'
  if (hint.includes('merge') || (hint.includes('gitlab') && hint.includes('mr'))) return 'gitlab-mr'
  if (hint.includes('linear')) return 'linear'
  if (hint.includes('jira')) return 'jira'
  if (hint.includes('issue')) return hint.includes('gitlab') ? 'gitlab-issue' : 'issue'
  return 'item'
}

function parseWorktreeLinks(item: Record<string, unknown>): WorktreeLink[] {
  const links: WorktreeLink[] = []
  const add = (link: WorktreeLink | null): void => {
    if (link) links.push(link)
  }
  add(parseLinkValue(item.linkedPR, 'pr', 'PR'))
  add(parseLinkValue(item.linkedIssue, 'issue', 'Issue'))
  add(parseLinkValue(item.linkedLinearIssue, 'linear', 'Linear'))
  add(parseLinkValue(item.linkedGitLabMR, 'gitlab-mr', 'MR'))
  add(parseLinkValue(item.linkedGitLabIssue, 'gitlab-issue', 'Issue'))
  for (const rawItem of array(item.linkedItems)) {
    const linked = record(rawItem)
    if (!linked) continue
    const url = text(linked, 'url') || text(linked, 'href')
    const kind = inferLinkKind(linked, url)
    const label =
      text(linked, 'title') ||
      text(linked, 'label') ||
      text(linked, 'key') ||
      scalarText(linked.number) ||
      url ||
      'linked item'
    const state = text(linked, 'state') || text(linked, 'status')
    links.push({ kind, label, state })
  }
  const seen = new Set<string>()
  return links.filter((link) => {
    const key = `${link.kind}:${link.label}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

function parseWorktree(value: unknown): Worktree | null {
  const item = record(value)
  if (!item) return null
  const id = text(item, 'worktreeId') || text(item, 'id')
  if (!id) return null
  return {
    id,
    repoId: text(item, 'repoId'),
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
    links: parseWorktreeLinks(item),
    lastActivityAt: number(item, 'lastActivityAt')
  }
}

type AgentFields = {
  item: Record<string, unknown>
  id: string
  paneKey: string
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
  return {
    item,
    id,
    paneKey: trimmedString(item.paneKey),
    agent: text(item, 'agent') || text(item, 'agentType'),
    kind: text(item, 'kind'),
    state: text(item, 'state'),
    title: text(item, 'title') || text(item, 'taskTitle') || text(item, 'conversationName'),
    updatedAt: number(item, 'updatedAt')
  }
}

function paneAgentId(paneKey: string): string {
  return paneKey ? `pane:${paneKey}` : ''
}

function parseAgent(value: unknown): AgentSession | null {
  const fields = parseAgentFields(value)
  if (!fields) return null
  const id = fields.id || paneAgentId(fields.paneKey)
  if (!id) return null
  return {
    id,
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

function parseEmbeddedAgent(
  value: unknown,
  worktree: Worktree,
  index: number,
  agentIdByPaneKey: ReadonlyMap<string, string>
): AgentSession | null {
  const fields = parseAgentFields(value)
  if (!fields) return null
  const id =
    fields.id ||
    (fields.paneKey
      ? agentIdByPaneKey.get(fields.paneKey) ?? paneAgentId(fields.paneKey)
      : `worktree:${worktree.hostId}:${worktree.id}:embedded:${index}`)
  return {
    id,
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

function parseAgentHookStatus(value: unknown): AgentHookStatus | null {
  const item = record(value)
  if (!item) return null
  const agent = trimmedString(item.agent)
  const state = trimmedString(item.state)
  const managedHooksPresent = item.managedHooksPresent
  if (!agent || !state || typeof managedHooksPresent !== 'boolean') return null
  return { agent, state, managedHooksPresent }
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
    id: text(item, 'id'),
    name: text(item, 'displayName') || text(item, 'path'),
    path: text(item, 'path'),
    kind: text(item, 'kind'),
    setup: text(scripts, 'setup'),
    archive: text(scripts, 'archive'),
    visibility: text(item, 'externalWorktreeVisibility'),
    sharedDirectoryCount: 0,
    includePathCount: 0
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

function parseBot(value: unknown): BotInfo | null {
  const item = record(value)
  if (!item) return null
  const id = text(item, 'id')
  if (!id) return null
  return {
    id,
    name: text(item, 'name') || id,
    agent: text(item, 'agent'),
    paused: boolean(item, 'paused'),
    specialty: text(item, 'specialty'),
    chatCount: number(record(item.chats), 'count')
  }
}

type OrchestrationRunMeta = {
  id: string
  objective: string
  legacy: boolean
}

function parseOrchestrationRunMeta(value: unknown): OrchestrationRunMeta | null {
  const item = record(value)
  if (!item) return null
  const id = text(item, 'id')
  if (!id) return null
  return {
    id,
    objective: text(item, 'objective') || id,
    legacy: boolean(item, 'legacy')
  }
}

function parseOrchestrationTask(value: unknown): OrchestrationTask | null {
  const item = record(value)
  if (!item) return null
  const id = text(item, 'id')
  if (!id) return null
  return {
    id,
    title: text(item, 'title') || text(item, 'taskTitle') || id,
    status: text(item, 'status'),
    result: text(item, 'result')
  }
}

function parseDecisionGate(value: unknown): DecisionGate | null {
  const item = record(value)
  if (!item) return null
  const id = text(item, 'id')
  if (!id) return null
  return {
    id,
    question: text(item, 'question') || text(item, 'title') || id,
    status: text(item, 'status')
  }
}

function parseOrchestrationMessage(value: unknown): OrchestrationMessage | null {
  const item = record(value)
  if (!item) return null
  const id = text(item, 'id')
  if (!id) return null
  return {
    id,
    type: text(item, 'type') || 'status',
    from: text(item, 'from') || text(item, 'from_handle'),
    to: text(item, 'to') || text(item, 'to_handle'),
    subject: text(item, 'subject')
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
  listKey: string
}

type SourceResult = { value: unknown; error?: string }

function payloadArray(
  value: unknown,
  key: string
): { ok: true; items: unknown[] } | { ok: false; detail: string } {
  const item = record(value)
  if (!item) return { ok: false, detail: '返回结果不是 JSON 对象' }
  const items = item[key]
  if (!Array.isArray(items)) return { ok: false, detail: `缺少 ${key} 数组` }
  return { ok: true, items }
}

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

export async function collectSnapshot(
  run: Runner = runOrcaJson,
  readConfig: RepoConfigReader = readRepoConfig
): Promise<UsageSnapshot> {
  const generatedAt = Date.now()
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
  async function attempt(args: readonly string[]): Promise<SourceResult> {
    try {
      return { value: await run(args) }
    } catch (error) {
      return { value: null, error: error instanceof Error ? error.message : String(error) }
    }
  }

  const definitions: SourceDefinition[] = [
    {
      key: 'worktrees',
      args: ['worktree', 'ps', '--limit', '10000'],
      label: '工作区',
      source: 'worktrees',
      listKey: 'worktrees'
    },
    { key: 'repos', args: ['repo', 'list'], label: '仓库', source: 'repos', listKey: 'repos' },
    {
      key: 'agents',
      args: ['agent', 'list'],
      label: 'Agent 会话',
      source: 'agents',
      listKey: 'agents'
    },
    {
      key: 'agent-hooks',
      args: ['agent', 'hooks', 'status'],
      label: 'Agent 状态 hooks',
      source: 'agent-hooks',
      listKey: 'statuses'
    },
    { key: 'hosts', args: ['host', 'list'], label: '主机', source: 'hosts', listKey: 'hosts' },
    {
      key: 'automations',
      args: ['automations', 'list'],
      label: '自动化',
      source: 'automations',
      listKey: 'automations'
    },
    {
      key: 'plugins',
      args: ['plugin', 'list'],
      label: '插件',
      source: 'plugins',
      listKey: 'plugins'
    },
    { key: 'mcp', args: ['mcp', 'list'], label: 'MCP', source: 'mcp', listKey: 'servers' },
    { key: 'bots', args: ['bot', 'list'], label: 'Bot', source: 'bots', listKey: 'bots' },
    {
      key: 'orchestration',
      args: ['orchestration', 'run-list', '--limit', '100'],
      label: '编排运行',
      source: 'orchestration',
      listKey: 'runs'
    },
    {
      key: 'orchestration-mail',
      args: ['orchestration', 'inbox', '--limit', '100'],
      label: '编排消息',
      source: 'orchestration-mail',
      listKey: 'messages'
    }
  ]

  const results = await Promise.all(
    definitions.map(async (definition) => ({
      definition,
      result: await safe(definition.args, definition.label)
    }))
  )
  const raw = new Map<string, unknown[]>()
  const payloads = new Map<string, unknown>()
  const coverage: SourceCoverage[] = []
  for (const { definition, result } of results) {
    if (result.error) {
      raw.set(definition.key, [])
      coverage.push({
        id: definition.source,
        label: definition.label,
        status: 'failed',
        detail: result.error
      })
      continue
    }
    const payload = payloadArray(result.value, definition.listKey)
    if (!payload.ok) {
      raw.set(definition.key, [])
      coverage.push({
        id: definition.source,
        label: definition.label,
        status: 'failed',
        detail: payload.detail
      })
      warnings.push(`${definition.label} 返回格式异常：${payload.detail}`)
      continue
    }
    raw.set(definition.key, payload.items)
    payloads.set(definition.key, result.value)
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

  function markPartial(source: SourceId, detail: string): void {
    const item = coverage.find((entry) => entry.id === source)
    if (!item || item.status === 'failed') return
    if (item.status === 'ok') {
      item.status = 'partial'
      item.detail = detail
    } else if (!item.detail.includes(detail)) {
      item.detail = item.detail ? `${item.detail}；${detail}` : detail
    }
    warnings.push(`${item.label} 覆盖不完整：${detail}`)
  }

  function droppedDetail(count: number): string {
    return `有 ${count} 条记录无法解析，已跳过`
  }

  const rawWorktrees = raw.get('worktrees') ?? []
  const parsedWorktrees = rawWorktrees.map((value) => ({ value, worktree: parseWorktree(value) }))
  const worktrees = compact(parsedWorktrees.map((entry) => entry.worktree))
  const droppedWorktrees = parsedWorktrees.length - worktrees.length
  if (droppedWorktrees > 0) markPartial('worktrees', droppedDetail(droppedWorktrees))

  const rawAgents = raw.get('agents') ?? []
  const parsedAgents = rawAgents.map((value) => ({ value, agent: parseAgent(value) }))
  const agents = compact(parsedAgents.map((entry) => entry.agent))
  const droppedAgents = parsedAgents.length - agents.length
  if (droppedAgents > 0) markPartial('agents', droppedDetail(droppedAgents))
  const agentIdByPaneKey = new Map<string, string>()
  for (const { value, agent } of parsedAgents) {
    if (!agent) continue
    const item = record(value)
    const paneKey = item ? trimmedString(item.paneKey) : ''
    if (paneKey) agentIdByPaneKey.set(paneKey, agent.id)
  }

  const embeddedAgents: AgentSession[] = []
  for (const { value, worktree } of parsedWorktrees) {
    if (!worktree) continue
    const item = record(value)
    if (!item) continue
    const rawEmbeddedAgents = array(item.agents)
    for (const [index, rawAgent] of rawEmbeddedAgents.entries()) {
      const agent = parseEmbeddedAgent(rawAgent, worktree, index, agentIdByPaneKey)
      if (agent) embeddedAgents.push(agent)
    }
  }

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
    if (!existing.state) existing.state = embedded.state
    if (!existing.title) existing.title = embedded.title
    if (!existing.agent) existing.agent = embedded.agent
    if (!existing.kind) existing.kind = embedded.kind
    if (!existing.updatedAt) existing.updatedAt = embedded.updatedAt
  }

  const rawAgentHookStatuses = raw.get('agent-hooks') ?? []
  const agentHookStatuses = compact(rawAgentHookStatuses.map(parseAgentHookStatus))
  const droppedHooks = rawAgentHookStatuses.length - agentHookStatuses.length
  if (droppedHooks > 0) markPartial('agent-hooks', droppedDetail(droppedHooks))
  const hooksPayload = payloads.get('agent-hooks')
  const hooksEnabled = record(hooksPayload)?.enabled
  if (hooksPayload !== undefined && typeof hooksEnabled !== 'boolean') {
    markPartial('agent-hooks', 'enabled 缺失或不是布尔值')
  }
  const agentHooks = { enabled: hooksEnabled === true, statuses: agentHookStatuses }

  const rawRepos = raw.get('repos') ?? []
  const parsedRepos = compact(rawRepos.map(parseRepo))
  const droppedRepos = rawRepos.length - parsedRepos.length
  if (droppedRepos > 0) markPartial('repos', droppedDetail(droppedRepos))
  const activeRefs = activeGitRepoRefs(worktrees, agents, generatedAt)
  const activeRepos = new Set<RepoInfo>()
  for (const ref of activeRefs) {
    const matched = matchRepoInfo(ref, parsedRepos)
    if (matched) activeRepos.add(matched)
  }
  const repos = parsedRepos.map((repo) => {
    if (repo.kind !== 'git' || !activeRepos.has(repo)) return repo
    try {
      const config = readConfig(repo.path)
      if (!config) return repo
      return {
        ...repo,
        setup: repo.setup.trim() !== '' ? repo.setup : config.setup,
        archive: repo.archive.trim() !== '' ? repo.archive : config.archive,
        sharedDirectoryCount: config.sharedDirectories.length,
        includePathCount: config.includePaths.length
      }
    } catch (error) {
      markPartial('repos', `仓库配置「${repo.name}」读取失败：${errorText(error)}`)
      return repo
    }
  })

  const rawHosts = raw.get('hosts') ?? []
  const hosts = compact(rawHosts.map(parseHost))
  const droppedHosts = rawHosts.length - hosts.length
  if (droppedHosts > 0) markPartial('hosts', droppedDetail(droppedHosts))
  const rawPlugins = raw.get('plugins') ?? []
  const plugins = compact(rawPlugins.map(parsePlugin))
  const droppedPlugins = rawPlugins.length - plugins.length
  if (droppedPlugins > 0) markPartial('plugins', droppedDetail(droppedPlugins))
  const rawMcp = raw.get('mcp') ?? []
  const mcp = compact(rawMcp.map(parseMcp))
  const droppedMcp = rawMcp.length - mcp.length
  if (droppedMcp > 0) markPartial('mcp', droppedDetail(droppedMcp))

  const rawBots = raw.get('bots') ?? []
  const bots = compact(rawBots.map(parseBot))
  const droppedBots = rawBots.length - bots.length
  if (droppedBots > 0) markPartial('bots', droppedDetail(droppedBots))

  const rawMessages = raw.get('orchestration-mail') ?? []
  const orchestrationMessages = compact(rawMessages.map(parseOrchestrationMessage))
  const droppedMessages = rawMessages.length - orchestrationMessages.length
  if (droppedMessages > 0) markPartial('orchestration-mail', droppedDetail(droppedMessages))

  const rawRuns = raw.get('orchestration') ?? []
  const orchestrationMeta = compact(rawRuns.map(parseOrchestrationRunMeta))
  const droppedRuns = rawRuns.length - orchestrationMeta.length
  if (droppedRuns > 0) markPartial('orchestration', droppedDetail(droppedRuns))
  const orchestrationDetailErrors: string[] = []
  const orchestrationRuns: OrchestrationRun[] = await Promise.all(
    orchestrationMeta.map(async (run) => {
      if (run.legacy) return { ...run, tasks: [], gates: [] }
      const [tasksResult, gatesResult] = await Promise.all([
        attempt(['orchestration', 'task-list', '--run', run.id]),
        attempt(['orchestration', 'gate-list', '--run', run.id])
      ])
      const tasks: OrchestrationTask[] = []
      if (tasksResult.error) {
        orchestrationDetailErrors.push(`${run.id} 任务：${tasksResult.error}`)
      } else {
        const payload = payloadArray(tasksResult.value, 'tasks')
        if (!payload.ok) orchestrationDetailErrors.push(`${run.id} 任务：${payload.detail}`)
        else {
          const parsedTasks = compact(payload.items.map(parseOrchestrationTask))
          const droppedTasks = payload.items.length - parsedTasks.length
          if (droppedTasks > 0) {
            orchestrationDetailErrors.push(`${run.id} 任务：${droppedDetail(droppedTasks)}`)
          }
          tasks.push(...parsedTasks)
        }
      }
      const gates: DecisionGate[] = []
      if (gatesResult.error) {
        orchestrationDetailErrors.push(`${run.id} 决策门：${gatesResult.error}`)
      } else {
        const payload = payloadArray(gatesResult.value, 'gates')
        if (!payload.ok) orchestrationDetailErrors.push(`${run.id} 决策门：${payload.detail}`)
        else {
          const parsedGates = compact(payload.items.map(parseDecisionGate))
          const droppedGates = payload.items.length - parsedGates.length
          if (droppedGates > 0) {
            orchestrationDetailErrors.push(`${run.id} 决策门：${droppedDetail(droppedGates)}`)
          }
          gates.push(...parsedGates)
        }
      }
      return { ...run, tasks, gates }
    })
  )
  if (orchestrationDetailErrors.length > 0) {
    markPartial(
      'orchestration',
      `编排任务/决策门读取不完整：${orchestrationDetailErrors.join('；')}`
    )
  }

  const automationItems = raw.get('automations') ?? []
  const runErrors: string[] = []
  const runIssues: string[] = []
  const parsedAutomations = await Promise.all(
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
        const pageRecord = record(page.value)
        const pageRuns = pageRecord?.runs
        if (!Array.isArray(pageRuns)) {
          runErrors.push(`${name}：运行记录返回格式异常（缺少 runs 数组）`)
          failed = true
          break
        }
        const parsedRuns = compact(pageRuns.map(parseAutomationRun))
        if (parsedRuns.length < pageRuns.length) {
          runIssues.push(`${name}：有 ${pageRuns.length - parsedRuns.length} 条运行记录无法解析，已跳过`)
        }
        runs.push(...parsedRuns)
        const next = pageRecord?.nextCursor
        if (next === undefined || next === null || next === '') break
        if (typeof next !== 'string') {
          runIssues.push(`${name}：分页游标格式异常，已停止翻页`)
          break
        }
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
  const automations = compact(parsedAutomations)
  const droppedAutomations = automationItems.length - automations.length
  if (droppedAutomations > 0) markPartial('automations', droppedDetail(droppedAutomations))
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
    if (runErrors.length > 0) warnings.push(`自动化运行记录读取失败：${runErrors.join('；')}`)
    if (runIssues.length > 0) warnings.push(`自动化运行记录覆盖不完整：${runIssues.join('；')}`)
  }

  return {
    generatedAt,
    worktrees,
    agents,
    agentHooks,
    automations,
    repos,
    hosts,
    plugins,
    mcp,
    bots,
    orchestration: { runs: orchestrationRuns, messages: orchestrationMessages },
    coverage,
    warnings
  }
}
