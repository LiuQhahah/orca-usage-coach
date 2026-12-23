// Pure scoring and advice. No Orca APIs here: src/collector.ts gathers a snapshot and this file
// scores it against the official Orca documentation rubric in docs/SCORING.md.
import { REPORT_SCHEMA_VERSION } from './protocol'
import type {
  AgentSession,
  Criterion,
  CriterionStatus,
  Dimension,
  DimensionId,
  DocLink,
  Metric,
  OptionalCapability,
  Recommendation,
  Severity,
  SourceCoverage,
  SourceId,
  UsageReport,
  RepoInfo,
  UsageSnapshot
} from './protocol'
import {
  activeGitRepoRefs,
  buildWorktreeIndex,
  DAY,
  RECENT_DAYS,
  isRecentAgent,
  isRecentWorktree,
  matchRepoInfo,
  resolveAgentWorktree,
  STALE_DAYS,
  worktreeKey
} from './worktree-index'
const WEIGHTS: Record<DimensionId, number> = {
  isolation: 25,
  supervision: 15,
  delivery: 20,
  setup: 15,
  hygiene: 25
}
const SEVERITY_ORDER: Record<Severity, number> = {
  critical: 0,
  high: 1,
  medium: 2,
  low: 3
}
const RESOLVED_GATE_PATTERN = /\b(?:resolved|approved|denied|completed|closed|cancel(?:led|ed)?)\b/i
const STALLED_TASK_PATTERN = /\b(?:block\w*|fail\w*|stuck)\b/i
const CANCELLED_TASK_PATTERN = /\bcancel(?:led|ed)?\b/i
const RECENT_AUTOMATION_RUNS = 6

const DOCS = {
  firstSession: { title: 'Your first 3-agent session', url: 'https://orca.dev/docs/first-session' },
  worktrees: { title: 'Worktrees', url: 'https://orca.dev/docs/model/worktrees' },
  parallelAgents: {
    title: 'Race three agents on the same task',
    url: 'https://orca.dev/docs/recipes/parallel-agents'
  },
  agentsSessions: {
    title: 'Agents & sessions',
    url: 'https://orca.dev/docs/model/agents-sessions'
  },
  hooksMemory: {
    title: 'Agent hooks & memory',
    url: 'https://orca.dev/docs/agents/hooks-memory'
  },
  setupHooks: {
    title: 'Worktree setup hooks',
    url: 'https://orca.dev/docs/agents/hooks-memory#worktree-setup-hooks'
  },
  diffViewer: { title: 'Diff viewer', url: 'https://orca.dev/docs/review/diff-viewer' },
  annotateDiff: {
    title: 'Annotate AI Diff',
    url: 'https://orca.dev/docs/review/annotate-ai-diff'
  },
  commitPush: {
    title: 'Commit & push from Orca',
    url: 'https://orca.dev/docs/review/commit-push'
  },
  hostedReviews: {
    title: 'Hosted reviews, issues & Actions',
    url: 'https://orca.dev/docs/review/github'
  },
  lifecycle: {
    title: 'Worktree lifecycle',
    url: 'https://orca.dev/docs/model/worktrees#per-feature-lifecycle'
  },
  orcaYaml: {
    title: 'orca.yaml & .worktreeinclude',
    url: 'https://orca.dev/docs/model/orca-yaml'
  },
  sharedPaths: {
    title: 'Shared directories & gitignored files',
    url: 'https://orca.dev/docs/model/worktrees#shared-directories--gitignored-files'
  },
  checkpoints: {
    title: 'Worktree checkpoints',
    url: 'https://orca.dev/docs/cli/worktree-checkpoints'
  },
  jumpHygiene: {
    title: 'Jump between 10 worktrees — Hygiene',
    url: 'https://orca.dev/docs/recipes/jump-worktrees#hygiene'
  },
  cleanup: {
    title: 'Automatic workspace cleanup',
    url: 'https://orca.dev/docs/model/worktrees#automatic-workspace-cleanup'
  },
  automations: {
    title: 'Scheduled automations',
    url: 'https://orca.dev/docs/cli/automations'
  },
  mcp: { title: 'MCP servers', url: 'https://orca.dev/docs/agents/mcp-servers' },
  bots: { title: 'Bots quickstart', url: 'https://orca.dev/docs/bots' },
  orchestration: { title: 'Orchestration', url: 'https://orca.dev/docs/cli/orchestration' },
  waysToRun: { title: 'Ways to run Orca', url: 'https://orca.dev/docs/ways-to-run' },
  plugins: {
    title: 'Install and manage plugins',
    url: 'https://orca.dev/docs/plugins/overview'
  }
} satisfies Record<string, DocLink>

function round1(value: number): number {
  return Math.round(value * 10) / 10
}

function clampScore(value: number): number {
  return Math.max(0, Math.min(100, Math.round(value)))
}

function ratioOf(part: number, total: number): number | null {
  return total > 0 ? part / total : null
}

function unique<T>(values: Iterable<T>): T[] {
  return [...new Set(values)]
}

function isActiveState(state: string): boolean {
  return ['working', 'waiting', 'blocked'].includes(state.toLowerCase())
}

function isFailed(run: { status: string; error: string }): boolean {
  return run.error.trim() !== '' || /fail|error|timeout/i.test(run.status)
}

function failedRunsOf(runs: { status: string; error: string }[]): number {
  return runs.filter((run) => isFailed(run)).length
}

function recentRunsOf<T extends { createdAt: number; number: number }>(runs: readonly T[]): T[] {
  return [...runs]
    .sort((left, right) => right.createdAt - left.createdAt || right.number - left.number)
    .slice(0, RECENT_AUTOMATION_RUNS)
}

function isOwnPlugin(plugin: { key: string }): boolean {
  return plugin.key === 'usage-coach' || plugin.key.endsWith('.usage-coach')
}

function runError(run: { number: number; status: string; error: string }): string {
  return `#${run.number} ${run.error.trim() || run.status}`
}

function criterion(
  spec: { id: string; label: string; points: number; doc: DocLink },
  ratio: number | null,
  evidence: string
): Criterion {
  if (ratio === null) {
    return { ...spec, status: 'not-applicable', earned: 0, evidence }
  }
  const clamped = Math.max(0, Math.min(1, ratio))
  const earned = round1(clamped * spec.points)
  const status: CriterionStatus =
    clamped >= 1 ? 'met' : clamped <= 0 ? 'unmet' : 'partial'
  return { ...spec, status, earned, evidence }
}

function applicablePoints(criteria: Criterion[]): number {
  return criteria.reduce((sum, item) => sum + (item.status === 'not-applicable' ? 0 : item.points), 0)
}

function makeDimension(
  id: DimensionId,
  label: string,
  summary: string,
  docs: DocLink[],
  criteria: Criterion[],
  available: boolean
): Dimension {
  if (!available) {
    return { id, label, score: null, weight: WEIGHTS[id], summary, docs, criteria }
  }
  const total = applicablePoints(criteria)
  const earned = criteria.reduce((sum, item) => sum + item.earned, 0)
  const score = total === 0 ? 0 : clampScore((earned * 100) / total)
  return { id, label, score, weight: WEIGHTS[id], summary, docs, criteria }
}

function scoredRecommendation(
  dimensions: Dimension[],
  dimension: DimensionId,
  item: Criterion,
  fields: { id: string; severity: Severity; title: string; detail: string; action: string }
): Recommendation | null {
  const target = dimensions.find((entry) => entry.id === dimension)
  if (!target || target.score === null) return null
  if (item.status === 'not-applicable' || item.earned >= item.points) return null
  const lost = round1(item.points - item.earned)
  const total = applicablePoints(target.criteria)
  if (lost <= 0 || total === 0) return null
  const totalAvailable = dimensions.every((entry) => entry.score !== null)
  return {
    ...fields,
    dimension,
    points: totalAvailable ? round1((lost * target.weight) / total) : null,
    doc: item.doc
  }
}

function optionalCapability(
  id: OptionalCapability['id'],
  label: string,
  doc: DocLink,
  available: boolean,
  none: boolean,
  noneSummary: string,
  configured: { summary: string; warning: string },
  unknownSummary = '数据不可用。'
): OptionalCapability {
  if (!available) {
    return { id, label, status: 'unknown', summary: unknownSummary, warning: '', doc }
  }
  if (none) {
    return { id, label, status: 'none', summary: noneSummary, warning: '', doc }
  }
  return { id, label, status: 'configured', ...configured, doc }
}

export function analyzeUsage(snapshot: UsageSnapshot): UsageReport {
  const now = snapshot.generatedAt
  const worktrees = snapshot.worktrees
  const agents = snapshot.agents
  const agentHooks = snapshot.agentHooks ?? { enabled: false, statuses: [] }
  const automations = snapshot.automations
  const repos = snapshot.repos
  const hosts = snapshot.hosts
  const plugins = snapshot.plugins
  const mcp = snapshot.mcp
  const bots = snapshot.bots
  const orchestration = snapshot.orchestration
  const coverage = snapshot.coverage ?? []
  const coverageById = new Map<SourceId, SourceCoverage>(
    coverage.map((item) => [item.id, item])
  )
  const sourceOk = (id: SourceId): boolean => coverageById.get(id)?.status === 'ok'

  const worktreeIndex = buildWorktreeIndex(worktrees)
  const worktreeByKey = new Map(worktrees.map((worktree) => [worktreeKey(worktree), worktree]))

  const hasAnyUsage = worktrees.length > 0 || agents.length > 0
  const activeAgents = agents.filter((agent) => isActiveState(agent.state))
  const historicalAgents = agents.filter((agent) => !isActiveState(agent.state))
  const activePairs = activeAgents.map((agent) => ({
    agent,
    worktree: resolveAgentWorktree(agent, worktreeIndex)
  }))
  const activeResolved = activePairs.flatMap((pair) =>
    pair.worktree ? [{ agent: pair.agent, worktree: pair.worktree }] : []
  )
  const activeUnresolvedCount = activeAgents.length - activeResolved.length
  const recentAgents = agents.filter((agent) => isRecentAgent(agent, now))
  const recentPairs = recentAgents.map((agent) => ({
    agent,
    worktree: resolveAgentWorktree(agent, worktreeIndex)
  }))
  const recentResolved = recentPairs.flatMap((pair) =>
    pair.worktree ? [{ agent: pair.agent, worktree: pair.worktree }] : []
  )
  const recentUnresolvedCount = recentAgents.length - recentResolved.length
  const recentGitPairs = recentResolved.filter((pair) => pair.worktree.kind === 'git')
  const recentNonMainPairs = recentGitPairs.filter((pair) => !pair.worktree.isMain)
  const recentMainPairs = recentGitPairs.filter((pair) => pair.worktree.isMain)
  const recentMainWorkspaces = unique(recentMainPairs.map((pair) => pair.worktree.name))
  const recentNonGitCount = recentResolved.length - recentGitPairs.length
  const recentWorktreeKeys = new Set(recentGitPairs.map((pair) => worktreeKey(pair.worktree)))

  const sessionsByWorktree = new Map<string, AgentSession[]>()
  for (const pair of activeResolved) {
    const key = worktreeKey(pair.worktree)
    const list = sessionsByWorktree.get(key) ?? []
    list.push(pair.agent)
    sessionsByWorktree.set(key, list)
  }
  const duplicateGroups = [...sessionsByWorktree.entries()]
    .map(([key, group]) => ({
      key,
      workspace: worktreeByKey.get(key)?.name ?? key,
      count: group.length,
      working: group.filter((agent) => agent.state.toLowerCase() === 'working').length
    }))
    .filter((group) => group.count > 1)
    .sort((left, right) => right.count - left.count)
  const duplicateWorkingGroups = duplicateGroups.filter((group) => group.working > 1)
  const blockedAgents = activeAgents.filter((agent) => agent.state.toLowerCase() === 'blocked')
  const waitingAgents = activeAgents.filter((agent) => agent.state.toLowerCase() === 'waiting')

  const nonArchived = worktrees.filter((worktree) => !worktree.isArchived)
  const nonMain = nonArchived.filter((worktree) => !worktree.isMain)
  const recentNonMain = nonMain.filter((worktree) => isRecentWorktree(worktree, now))
  const recentGit = recentNonMain.filter((worktree) => worktree.kind === 'git')
  const activeAgentWorktreeKeys = new Set(activeResolved.map((pair) => worktreeKey(pair.worktree)))
  const stale = nonMain.filter(
    (worktree) =>
      !activeAgentWorktreeKeys.has(worktreeKey(worktree)) &&
      (worktree.lastActivityAt <= 0 || worktree.lastActivityAt < now - STALE_DAYS * DAY)
  )
  const staleWithoutTimestamp = stale.filter((worktree) => worktree.lastActivityAt <= 0).length
  const inactiveNoAgent = nonMain.filter(
    (worktree) =>
      worktree.status === 'inactive' && !activeAgentWorktreeKeys.has(worktreeKey(worktree))
  )
  const recentCommented = recentNonMain.filter(
    (worktree) => worktree.comment.trim() !== ''
  ).length
  const recentGitWithLink = recentGit.filter((worktree) =>
    worktree.links.some((link) => link.kind !== 'item')
  ).length
  const recentGitStage = recentGit.filter(
    (worktree) =>
      ['in-review', 'completed'].includes(worktree.workspaceStatus.toLowerCase()) ||
      worktree.links.some((link) => link.kind === 'pr' || link.kind === 'gitlab-mr')
  ).length

  const activeRepos = new Set<RepoInfo>()
  for (const ref of activeGitRepoRefs(worktrees, agents, now)) {
    const matched = matchRepoInfo(ref, repos)
    if (matched) activeRepos.add(matched)
  }
  const relevantRepos = [...activeRepos]
  const setupRelevant = relevantRepos.filter((repo) => repo.setup.trim() !== '').length
  const sharedRelevant = relevantRepos.filter(
    (repo) => repo.sharedDirectoryCount > 0 || repo.includePathCount > 0
  ).length
  const archiveRelevant = relevantRepos.filter((repo) => repo.archive.trim() !== '').length
  const missingSetup = relevantRepos
    .filter((repo) => repo.setup.trim() === '')
    .map((repo) => repo.name)

  const usedAgentTypes = unique(recentAgents.map((agent) => agent.agent).filter(Boolean))
  const hookByAgent = new Map(
    agentHooks.statuses.map((status) => [status.agent.toLowerCase(), status])
  )
  const hookCoveredAgents = usedAgentTypes.filter((agent) => {
    if (!agentHooks.enabled) return false
    const status = hookByAgent.get(agent.toLowerCase())
    return status?.state === 'installed' && status.managedHooksPresent
  })
  const hookMissingAgents = usedAgentTypes.filter(
    (agent) => !hookCoveredAgents.includes(agent)
  )

  const recentDistinctWorktrees = recentWorktreeKeys.size
  const automationRunsAvailable = sourceOk('automations') && sourceOk('automation-runs')
  const enabledAutomations = automations.filter((automation) => automation.enabled)
  const failingEnabled = enabledAutomations.filter(
    (automation) => automation.runsAvailable && failedRunsOf(recentRunsOf(automation.runs)) > 0
  )
  const remoteHosts = hosts.filter((host) => host.kind !== 'local')
  const connectedRemote = remoteHosts.filter((host) => host.connected)
  const mcpEnabledWorkspaces = mcp.reduce(
    (sum, server) => sum + server.enabledWorkspaceCount,
    0
  )
  const idleMcp = mcp.filter(
    (server) => server.enabledForNewWorkspaces && server.enabledWorkspaceCount === 0
  )
  const idleMcpNames = unique(idleMcp.map((server) => server.name).filter(Boolean))
  const mcpIdle = idleMcp.length > 0
  const activeMcp = mcp.filter((server) => server.enabledWorkspaceCount > 0)
  const externalPlugins = plugins.filter(
    (plugin) => !plugin.official && !plugin.bundled && !plugin.isDev && !isOwnPlugin(plugin)
  )
  const pausedBots = bots.filter((bot) => bot.paused).length
  const nonLegacyRuns = orchestration.runs.filter((run) => !run.legacy)
  const pendingGates = nonLegacyRuns.flatMap((run) =>
    run.gates.filter(
      (gate) => gate.status.trim() !== '' && !RESOLVED_GATE_PATTERN.test(gate.status)
    )
  )
  const stalledTasks = nonLegacyRuns.flatMap((run) =>
    run.tasks.filter(
      (task) =>
        STALLED_TASK_PATTERN.test(task.status) && !CANCELLED_TASK_PATTERN.test(task.result)
    )
  )

  const baseAgentsOk = hasAnyUsage && sourceOk('worktrees') && sourceOk('agents')
  const isolationAvailable = baseAgentsOk
  const supervisionAvailable = baseAgentsOk && sourceOk('agent-hooks')
  const deliveryAvailable = hasAnyUsage && sourceOk('worktrees')
  const setupAvailable = hasAnyUsage && sourceOk('worktrees') && sourceOk('agents') && sourceOk('repos')
  const hygieneAvailable = baseAgentsOk

  // ---- Criteria -----------------------------------------------------------------------------

  const isolationNonMain = criterion(
    {
      id: 'isolation-non-main',
      label: '最近 Agent 会话运行在非 main Git worktree',
      points: 60,
      doc: DOCS.worktrees
    },
    ratioOf(recentNonMainPairs.length, recentAgents.length),
    recentAgents.length === 0
      ? `最近 ${RECENT_DAYS} 天没有 Agent 会话。`
      : `最近 ${RECENT_DAYS} 天 ${recentAgents.length} 个会话中 ${recentNonMainPairs.length} 个在非 main Git worktree${recentMainPairs.length > 0 ? `；落在 main：${recentMainWorkspaces.join('、')}` : ''}${recentNonGitCount > 0 ? `；${recentNonGitCount} 个在非 Git 工作区` : ''}${recentUnresolvedCount > 0 ? `；${recentUnresolvedCount} 个无法定位工作区（按未满足计）` : ''}。`
  )
  const isolationOneSession = criterion(
    {
      id: 'isolation-one-session',
      label: '同一工作区不并行多个活跃 Agent 会话',
      points: 40,
      doc: DOCS.parallelAgents
    },
    ratioOf(sessionsByWorktree.size - duplicateGroups.length, sessionsByWorktree.size),
    sessionsByWorktree.size === 0
      ? '当前没有可定位到工作区的活跃 Agent 会话。'
      : `${sessionsByWorktree.size} 个有活跃会话的工作区中 ${duplicateGroups.length} 个存在多个活跃会话${duplicateGroups.length > 0 ? `（${duplicateGroups.map((group) => `${group.workspace}×${group.count}`).join('、')}）` : ''}。`
  )
  const supervisionHooks = criterion(
    {
      id: 'supervision-hooks',
      label: 'Agent status hooks 已启用并覆盖在用 Agent',
      points: 40,
      doc: DOCS.hooksMemory
    },
    usedAgentTypes.length === 0 ? null : hookCoveredAgents.length / usedAgentTypes.length,
    usedAgentTypes.length === 0
      ? `最近 ${RECENT_DAYS} 天没有 Agent 会话，无法核对 hooks 覆盖。`
      : `hooks ${agentHooks.enabled ? '已启用' : '未启用'}；在用 Agent ${usedAgentTypes.join('、')}，${hookCoveredAgents.length} 个已安装 managed hooks${hookMissingAgents.length > 0 ? `（缺失：${hookMissingAgents.join('、')}）` : ''}。`
  )
  const supervisionBlocked = criterion(
    {
      id: 'supervision-no-blocked',
      label: '没有 blocked 的活跃 Agent 会话',
      points: 30,
      doc: DOCS.agentsSessions
    },
    ratioOf(activeAgents.length - blockedAgents.length, activeAgents.length),
    activeAgents.length === 0
      ? '当前没有活跃 Agent 会话。'
      : `${activeAgents.length} 个活跃会话中 ${blockedAgents.length} 个 blocked${blockedAgents.length > 0 ? `（${blockedAgents.map((agent) => `${agent.workspace}（${agent.agent}）`).join('、')}）` : ''}。`
  )
  const multiRatio =
    recentDistinctWorktrees >= 2
      ? 1
      : recentGitPairs.length >= 2
        ? 0.5
        : 0
  const supervisionMultiAgent = criterion(
    {
      id: 'supervision-multi-agent',
      label: '最近窗口内跨 Git worktree 使用多个 Agent 会话',
      points: 30,
      doc: DOCS.firstSession
    },
    multiRatio,
    `最近 ${RECENT_DAYS} 天 ${recentGitPairs.length} 个会话覆盖 ${recentDistinctWorktrees} 个 Git worktree${recentUnresolvedCount > 0 ? `；另有 ${recentUnresolvedCount} 个无法定位` : ''}。`
  )
  const deliveryLinked = criterion(
    {
      id: 'delivery-linked-context',
      label: '最近活跃非 main Git worktree 已关联 PR / issue 上下文',
      points: 50,
      doc: DOCS.hostedReviews
    },
    ratioOf(recentGitWithLink, recentGit.length),
    recentGit.length === 0
      ? `最近 ${RECENT_DAYS} 天没有活跃的非 main Git worktree。`
      : `${recentGit.length} 个最近活跃非 main Git worktree 中 ${recentGitWithLink} 个有 linked PR/issue/Linear/Jira/GitLab 元数据。`
  )
  const deliveryStage = criterion(
    {
      id: 'delivery-stage-signal',
      label: '最近活跃非 main Git worktree 有评审或交付阶段信号',
      points: 50,
      doc: DOCS.lifecycle
    },
    ratioOf(recentGitStage, recentGit.length),
    recentGit.length === 0
      ? `最近 ${RECENT_DAYS} 天没有活跃的非 main Git worktree。`
      : `${recentGit.length} 个最近活跃非 main Git worktree 中 ${recentGitStage} 个有 linked PR/MR 或 in-review/completed 状态。`
  )
  const setupHooks = criterion(
    {
      id: 'setup-hooks',
      label: '活跃 Git 仓库配置 setup hook',
      points: 50,
      doc: DOCS.setupHooks
    },
    ratioOf(setupRelevant, relevantRepos.length),
    relevantRepos.length === 0
      ? `最近 ${RECENT_DAYS} 天没有需要核对配置的活跃 Git 仓库。`
      : `活跃 Git 仓库 ${relevantRepos.length} 个，${setupRelevant} 个配置了 setup${missingSetup.length > 0 ? `（缺失：${missingSetup.slice(0, 3).join('、')}${missingSetup.length > 3 ? ' 等' : ''}）` : ''}。`
  )
  const setupShared = criterion(
    {
      id: 'setup-shared-paths',
      label: '活跃 Git 仓库配置共享目录或 .worktreeinclude',
      points: 30,
      doc: DOCS.sharedPaths
    },
    ratioOf(sharedRelevant, relevantRepos.length),
    relevantRepos.length === 0
      ? `最近 ${RECENT_DAYS} 天没有需要核对配置的活跃 Git 仓库。`
      : `活跃 Git 仓库 ${relevantRepos.length} 个，${sharedRelevant} 个配置了 worktree.sharedDirectories 或 .worktreeinclude。`
  )
  const setupArchive = criterion(
    {
      id: 'setup-archive',
      label: '活跃 Git 仓库配置 archive hook',
      points: 20,
      doc: DOCS.orcaYaml
    },
    ratioOf(archiveRelevant, relevantRepos.length),
    relevantRepos.length === 0
      ? `最近 ${RECENT_DAYS} 天没有需要核对配置的活跃 Git 仓库。`
      : `活跃 Git 仓库 ${relevantRepos.length} 个，${archiveRelevant} 个配置了 archive。`
  )
  const hygieneCheckpoints = criterion(
    {
      id: 'hygiene-checkpoints',
      label: '最近活跃非 main 工作区有 comment checkpoint',
      points: 32,
      doc: DOCS.checkpoints
    },
    ratioOf(recentCommented, recentNonMain.length),
    recentNonMain.length === 0
      ? `最近 ${RECENT_DAYS} 天没有活跃的非 main 工作区。`
      : `最近 ${RECENT_DAYS} 天 ${recentNonMain.length} 个活跃非 main 工作区中 ${recentCommented} 个有 comment。`
  )
  const hygieneStale = criterion(
    {
      id: 'hygiene-stale',
      label: '没有超过 7 天无活动的遗留非 main 工作区',
      points: 40,
      doc: DOCS.jumpHygiene
    },
    ratioOf(nonMain.length - stale.length, nonMain.length),
    nonMain.length === 0
      ? '没有非归档、非 main 工作区。'
      : `${nonMain.length} 个非归档非 main 工作区中 ${stale.length} 个超过 ${STALE_DAYS} 天无活动、缺少活动时间或没有活跃 Agent${staleWithoutTimestamp > 0 ? `（${staleWithoutTimestamp} 个缺少 lastActivityAt）` : ''}${stale.length > 0 ? `（${stale.slice(0, 3).map((worktree) => worktree.name).join('、')}${stale.length > 3 ? ' 等' : ''}）` : ''}。`
  )
  const hygieneInactive = criterion(
    {
      id: 'hygiene-inactive',
      label: '没有 inactive 的遗留非 main 工作区',
      points: 28,
      doc: DOCS.cleanup
    },
    ratioOf(nonMain.length - inactiveNoAgent.length, nonMain.length),
    nonMain.length === 0
      ? '没有非归档、非 main 工作区。'
      : `${nonMain.length} 个非归档非 main 工作区中 ${inactiveNoAgent.length} 个处于 inactive 且没有活跃 Agent。`
  )

  const dimensions: Dimension[] = [
    makeDimension(
      'isolation',
      '工作区隔离',
      isolationAvailable
        ? `最近 ${RECENT_DAYS} 天 ${recentAgents.length} 个会话中 ${recentNonMainPairs.length} 个在非 main Git worktree${recentUnresolvedCount > 0 ? `、${recentUnresolvedCount} 个无法定位` : ''}；${duplicateGroups.length} 个工作区同时有多个活跃会话。`
        : '数据缺失，未评分；需要完整的工作区和 Agent 会话数据。',
      [DOCS.worktrees, DOCS.firstSession, DOCS.parallelAgents],
      [isolationNonMain, isolationOneSession],
      isolationAvailable
    ),
    makeDimension(
      'supervision',
      'Agent 监督',
      supervisionAvailable
        ? `在用 Agent ${usedAgentTypes.length} 种，${hookCoveredAgents.length} 种已覆盖 status hooks；活跃会话 ${activeAgents.length} 个（blocked ${blockedAgents.length}、waiting ${waitingAgents.length}）；最近 ${RECENT_DAYS} 天会话覆盖 ${recentDistinctWorktrees} 个 Git worktree。`
        : '数据缺失，未评分；需要完整的工作区、Agent 会话和 Agent hooks 数据。',
      [DOCS.agentsSessions, DOCS.hooksMemory, DOCS.firstSession],
      [supervisionHooks, supervisionBlocked, supervisionMultiAgent],
      supervisionAvailable
    ),
    makeDimension(
      'delivery',
      '评审与交付',
      deliveryAvailable
        ? `最近 ${RECENT_DAYS} 天 ${recentGit.length} 个活跃非 main Git worktree 中 ${recentGitWithLink} 个有 linked 上下文、${recentGitStage} 个有 PR/评审或 in-review/completed 阶段信号。仅基于 Orca 元数据代理，无法证明实际逐行 diff 审查。`
        : '数据缺失，未评分；需要完整的工作区数据。',
      [DOCS.diffViewer, DOCS.annotateDiff, DOCS.commitPush, DOCS.hostedReviews, DOCS.lifecycle],
      [deliveryLinked, deliveryStage],
      deliveryAvailable
    ),
    makeDimension(
      'setup',
      '可复现配置',
      setupAvailable
        ? `活跃 Git 仓库 ${relevantRepos.length} 个：setup ${setupRelevant}、共享路径 ${sharedRelevant}、archive ${archiveRelevant}。`
        : '数据缺失，未评分；需要完整的工作区、Agent 和仓库数据。',
      [DOCS.orcaYaml, DOCS.sharedPaths, DOCS.setupHooks],
      [setupHooks, setupShared, setupArchive],
      setupAvailable
    ),
    makeDimension(
      'hygiene',
      '检查点与清理',
      hygieneAvailable
        ? `最近 ${RECENT_DAYS} 天 ${recentNonMain.length} 个活跃非 main 工作区中 ${recentCommented} 个有 comment；全部非归档非 main 工作区 ${nonMain.length} 个，其中 ${stale.length} 个闲置超过 ${STALE_DAYS} 天、${inactiveNoAgent.length} 个处于 inactive。`
        : '数据缺失，未评分；需要完整的工作区和 Agent 会话数据。',
      [DOCS.checkpoints, DOCS.jumpHygiene, DOCS.cleanup],
      [hygieneCheckpoints, hygieneStale, hygieneInactive],
      hygieneAvailable
    )
  ]

  const allScored = dimensions.every((dimension) => dimension.score !== null)
  const score = allScored
    ? Math.round(
        dimensions.reduce(
          (sum, dimension) => sum + (dimension.score ?? 0) * dimension.weight,
          0
        ) / 100
      )
    : null
  const requiredSources: SourceId[] = ['worktrees', 'agents', 'agent-hooks', 'repos']
  const requiredGap = requiredSources.some((id) => {
    const item = coverageById.get(id)
    return item !== undefined && item.status !== 'ok'
  })
  let confidence: 'complete' | 'partial' | 'insufficient' = 'complete'
  if (!hasAnyUsage && !requiredGap) confidence = 'insufficient'
  else if (score === null || !coverage.every((item) => item.status === 'ok')) confidence = 'partial'

  const grade = score === null ? 'NA' : score >= 85 ? 'A' : score >= 70 ? 'B' : score >= 55 ? 'C' : 'D'
  const gradeLabel =
    score === null
      ? confidence === 'insufficient'
        ? '数据不足'
        : '数据不完整'
      : grade === 'A'
        ? '优秀'
        : grade === 'B'
          ? '良好'
          : grade === 'C'
            ? '及格'
            : '待改进'
  const lowest = [...dimensions]
    .filter((dimension) => dimension.score !== null)
    .sort((left, right) => (left.score ?? 100) - (right.score ?? 100))[0]
  let headline =
    score === null
      ? confidence === 'insufficient'
        ? '没有读取到可评估的 Orca 工作区或 Agent 使用数据，暂不评分。'
        : '部分数据缺失，暂不评分；先处理下方提示。'
      : score >= 85
        ? 'Orca 核心工作流使用很成熟，保持当前节奏。'
        : score >= 70
          ? `基础良好，优先改进「${lowest?.label ?? ''}」。`
          : score >= 55
            ? `已经用出了 Orca 的价值，但「${lowest?.label ?? ''}」明显拉低分数。`
            : `先按官方核心流程补齐基础，重点看「${lowest?.label ?? ''}」。`
  if (score !== null && confidence === 'partial') headline += '（部分数据缺失，评分暂定）'

  const wins: string[] = []
  if (hasAnyUsage) {
    if (
      isolationAvailable &&
      recentAgents.length > 0 &&
      recentNonMainPairs.length === recentAgents.length
    ) {
      wins.push(`最近 ${RECENT_DAYS} 天 ${recentAgents.length} 个 Agent 会话都在非 main Git worktree`)
    }
    if (isolationAvailable && sessionsByWorktree.size > 0 && duplicateGroups.length === 0) {
      wins.push('可定位到工作区的活跃 Agent 会话没有在同一工作区并行')
    }
    if (supervisionAvailable && usedAgentTypes.length > 0 && hookMissingAgents.length === 0) {
      wins.push(`Agent status hooks 已覆盖在用 Agent：${usedAgentTypes.join('、')}`)
    }
    if (supervisionAvailable && recentDistinctWorktrees >= 2) {
      wins.push(`最近 ${RECENT_DAYS} 天跨 ${recentDistinctWorktrees} 个 Git worktree 使用了 Agent 会话`)
    }
    if (deliveryAvailable && recentGitWithLink > 0) {
      wins.push(`已为 ${recentGitWithLink}/${recentGit.length} 个最近活跃非 main Git worktree 挂接 PR/issue 上下文`)
    }
    if (setupAvailable && setupRelevant > 0) {
      wins.push(`${setupRelevant}/${relevantRepos.length} 个活跃 Git 仓库配置了 setup hook`)
    }
    if (hygieneAvailable && recentCommented > 0) {
      wins.push(`${recentCommented} 个最近活跃非 main 工作区有 comment checkpoint`)
    }
    if (automationRunsAvailable && enabledAutomations.length > 0 && failingEnabled.length === 0) {
      wins.push(`已启用 ${enabledAutomations.length} 个定时自动化，最近没有失败`)
    }
    if (sourceOk('mcp') && activeMcp.length > 0) {
      wins.push(`${activeMcp.length} 个 MCP 服务已应用到工作区`)
    }
  }

  // ---- Recommendations ----------------------------------------------------------------------

  const scored: (Recommendation | null)[] = [
    scoredRecommendation(dimensions, 'isolation', isolationNonMain, {
      id: 'main-worktree-agents',
      severity: recentMainPairs.length > Math.max(1, recentResolved.length / 2) ? 'high' : 'medium',
      title: recentMainPairs.length > 0
        ? '把 Agent 会话移出 main worktree'
        : '在非 main Git worktree 中运行 Agent 会话',
      detail: isolationNonMain.evidence + (recentMainPairs.length > 0
        ? '在 main worktree 写文件时，未提交改动容易混入主分支。'
        : ''),
      action:
        '执行 orca worktree create --repo <repo> --name <name> 创建独立 worktree，再把 Agent 会话放到独立 worktree；无法定位的会话请确认其 worktreeId 与工作区名称。'
    }),
    scoredRecommendation(dimensions, 'isolation', isolationOneSession, {
      id: 'duplicate-agents',
      severity: duplicateWorkingGroups.length > 0 ? 'high' : 'medium',
      title: '同一工作区内有多个活跃 Agent 会话',
      detail: `${duplicateGroups.map((group) => `${group.workspace}×${group.count}`).join('、')} 共享同一个文件系统；多个活跃会话若同时编辑同一批文件，改动可能互相覆盖，当前只能确认会话状态，不能确认是否正在写入。`,
      action:
        '先确认这些会话是否都在修改文件；需要并行写入时把任务拆到独立 worktree，或用只读审查、不同文件范围来分工。'
    }),
    scoredRecommendation(dimensions, 'supervision', supervisionHooks, {
      id: 'agent-status-hooks',
      severity: 'medium',
      title: '启用并修复 Orca Agent status hooks',
      detail: `Agent status hooks ${agentHooks.enabled ? '已启用' : '未启用'}；在用 Agent ${usedAgentTypes.join('、') || '（无）'} 中缺失 managed hooks：${hookMissingAgents.join('、') || '无'}。状态 hooks 让 Orca 能显示 working / waiting / done / blocked。`,
      action:
        '执行 orca agent hooks status --json 查看状态，必要时执行 orca agent hooks on --json 启用 Orca-managed status hooks。'
    }),
    scoredRecommendation(dimensions, 'supervision', supervisionBlocked, {
      id: 'agent-blocked',
      severity: 'high',
      title: '处理阻塞中的 Agent 会话',
      detail: `${blockedAgents.map((agent) => `${agent.workspace}（${agent.agent}）`).join('、')} 处于 blocked，需要你介入才能继续。`,
      action: '打开对应工作区处理阻塞原因，或结束该会话，避免并发位被长期占用。'
    }),
    scoredRecommendation(dimensions, 'supervision', supervisionMultiAgent, {
      id: 'multi-agent-workflow',
      severity: 'low',
      title: '在独立 worktree 中并行使用多个 Agent 会话',
      detail: `${supervisionMultiAgent.evidence}官方核心流程把同一任务交给多个独立 worktree 中的 Agent 并行尝试。`,
      action:
        '参考官方 3-agent 流程：为同一任务创建多个 worktree，在每个 worktree 启动 Agent，再比较结果、review diff 并交付。'
    }),
    scoredRecommendation(dimensions, 'delivery', deliveryLinked, {
      id: 'delivery-links',
      severity: 'medium',
      title: '给活跃工作区挂接 PR / issue 上下文',
      detail: `最近 ${RECENT_DAYS} 天 ${recentGit.length} 个活跃非 main Git worktree 中只有 ${recentGitWithLink} 个有 linked PR/issue/Linear/GitLab 元数据。`,
      action:
        '执行 orca worktree set --worktree <selector> --pr <n> --issue <n> --linear-issue <id>（或对应 GitLab 参数）关联 PR/issue；评分只读取 Orca 元数据，不代表逐行 diff 审查已经发生。'
    }),
    scoredRecommendation(dimensions, 'delivery', deliveryStage, {
      id: 'delivery-stage',
      severity: 'medium',
      title: '推进并标记工作区的评审 / 交付阶段',
      detail: `最近 ${RECENT_DAYS} 天 ${recentGit.length} 个活跃非 main Git worktree 中只有 ${recentGitStage} 个有 linked PR/MR 或 in-review/completed 阶段状态。`,
      action:
        '完成改动后创建或关联 PR/MR，并用 orca worktree set --worktree <selector> --workspace-status in-review（或 completed）更新阶段；该指标是元数据代理，不验证 diff 审查本身。'
    }),
    scoredRecommendation(dimensions, 'setup', setupHooks, {
      id: 'repo-setup',
      severity: setupRelevant === 0 ? 'high' : 'medium',
      title: '为活跃 Git 仓库补上 setup hook',
      detail: `活跃 Git 仓库 ${relevantRepos.length} 个中只有 ${setupRelevant} 个配置了 setup${missingSetup.length > 0 ? `（缺失：${missingSetup.slice(0, 3).join('、')}${missingSetup.length > 3 ? ' 等' : ''}）` : ''}；新 worktree 需要手动初始化依赖。`,
      action:
        '在仓库根目录 orca.yaml 的 scripts.setup 写初始化命令（如 pnpm install，字段定义见官方 orca.yaml 文档）。'
    }),
    scoredRecommendation(dimensions, 'setup', setupShared, {
      id: 'repo-shared-paths',
      severity: 'low',
      title: '为活跃 Git 仓库配置共享目录或 .worktreeinclude',
      detail: `活跃 Git 仓库 ${relevantRepos.length} 个中只有 ${sharedRelevant} 个配置了 worktree.sharedDirectories 或 .worktreeinclude；新 worktree 中的忽略文件需要重建。`,
      action:
        '在 orca.yaml 的 worktree.sharedDirectories 列出要共享的 gitignored 目录，或在仓库根目录 .worktreeinclude 逐行列出要复制的忽略文件（如 .env）。'
    }),
    scoredRecommendation(dimensions, 'setup', setupArchive, {
      id: 'repo-archive',
      severity: 'low',
      title: '为活跃 Git 仓库补上 archive hook',
      detail: `活跃 Git 仓库 ${relevantRepos.length} 个中只有 ${archiveRelevant} 个配置了 archive 脚本。`,
      action: '在仓库根目录 orca.yaml 的 scripts.archive 写回收前清理命令（字段定义见官方 orca.yaml 文档）。'
    }),
    scoredRecommendation(dimensions, 'hygiene', hygieneCheckpoints, {
      id: 'worktree-comments',
      severity: recentCommented === 0 && recentNonMain.length >= 2 ? 'medium' : 'low',
      title: '给活跃工作区写 comment checkpoint',
      detail: `最近 ${RECENT_DAYS} 天 ${recentNonMain.length} 个活跃非 main 工作区中只有 ${recentCommented} 个有 comment checkpoint。`,
      action:
        '执行 orca worktree set --worktree <selector> --comment "已完成的步骤 / 下一步"；官方推荐在实现、验证、评审和阻塞时记录。'
    }),
    scoredRecommendation(dimensions, 'hygiene', hygieneStale, {
      id: 'stale-workspaces',
      severity: stale.length >= 5 ? 'medium' : 'low',
      title: '清理超过 7 天无活动的遗留工作区',
      detail: `${stale.length} 个非归档非 main 工作区没有活跃 Agent，且超过 ${STALE_DAYS} 天无活动或缺少活动时间（如 ${stale.slice(0, 3).map((worktree) => worktree.name).join('、') || '无'}）。`,
      action:
        'orca workspace cleanup preview --json 确认 Orca 的清理规则会保留哪些工作区；确认不再需要的再按预览结果处理或归档，不要只看 inactive/时间直接删除。'
    }),
    scoredRecommendation(dimensions, 'hygiene', hygieneInactive, {
      id: 'workspace-cleanup',
      severity: inactiveNoAgent.length >= 3 ? 'medium' : 'low',
      title: '清理 inactive 的遗留工作区',
      detail: `${inactiveNoAgent.length} 个非归档非 main 工作区没有活跃 Agent，且处于 inactive 状态。`,
      action:
        'orca workspace cleanup preview --json 确认 Orca 的清理规则会保留/移除哪些工作区；需要时按预览结果处理，再执行 orca workspace cleanup run --json。'
    })
  ]

  const optionalRecommendations: Recommendation[] = []
  if (hasAnyUsage) {
    if (automationRunsAvailable) {
      for (const automation of failingEnabled) {
        const recentRuns = recentRunsOf(automation.runs)
        const failed = recentRuns.filter((run) => isFailed(run))
        const needle = automation.agentId
          ? `command not found: ${automation.agentId.toLowerCase()}`
          : ''
        const missing =
          needle !== '' &&
          recentRuns.some((run) => run.output.toLowerCase().includes(needle))
        optionalRecommendations.push({
          id: `automation-failing-${automation.id}`,
          severity: failed.length >= 2 ? 'critical' : 'high',
          dimension: 'optional',
          title: `修复已启用自动化「${automation.name}」的失败`,
          detail: `自动化「${automation.name}」已启用，但最近有 ${failed.length} 次失败（${failed
            .slice(0, 2)
            .map((run) => runError(run))
            .join('；')}）。${missing ? `日志显示当前环境找不到 ${automation.agentId} 命令。` : ''}`,
          action: `确认 ${automation.agentId || '目标 agent'} 已安装且在 PATH（可用 orca agent list / orca agent installed 核对）；在 Orca 里把该自动化的 agent 改为已安装的 agent，再执行 orca automations run ${automation.id} 手动验证。`,
          points: 0,
          doc: DOCS.automations
        })
      }
    }
    if (sourceOk('mcp') && mcpIdle) {
      optionalRecommendations.push({
        id: 'mcp-idle',
        severity: 'medium',
        dimension: 'optional',
        title: 'MCP 服务配置了但没有应用到任何工作区',
        detail: `${idleMcp.length} 个 MCP 服务被标记为“新工作区默认启用”，但启用工作区数为 0${idleMcpNames.length > 0 ? `（${idleMcpNames.join('、')}）` : ''}。`,
        action: '按 MCP 文档检查该服务的 workspace 启用范围，确认它确实应用到目标工作区；不需要时移除或关闭默认启用，减少配置漂移。',
        points: 0,
        doc: DOCS.mcp
      })
    }
    if (sourceOk('hosts') && remoteHosts.length > 0 && connectedRemote.length === 0) {
      optionalRecommendations.push({
        id: 'remote-hosts',
        severity: remoteHosts.length > 8 ? 'low' : 'medium',
        dimension: 'optional',
        title: '审视一批未连接的远程主机',
        detail: `配置了 ${remoteHosts.length} 个远程主机，但当前 0 个处于连接状态。`,
        action: '用 orca host list --json 核对；长期不用的用 orca host rm <name> 移除，需要时再连接。',
        points: 0,
        doc: DOCS.waysToRun
      })
    }
  }

  const scoredRecommendations = scored
    .filter((item): item is Recommendation => item !== null)
    .sort(
      (left, right) =>
        (right.points ?? -1) - (left.points ?? -1) ||
        SEVERITY_ORDER[left.severity] - SEVERITY_ORDER[right.severity] ||
        left.id.localeCompare(right.id)
    )
  optionalRecommendations.sort(
    (left, right) =>
      SEVERITY_ORDER[left.severity] - SEVERITY_ORDER[right.severity] ||
      left.id.localeCompare(right.id)
  )
  const recommendations = [
    ...scoredRecommendations.slice(0, 12),
    ...optionalRecommendations.slice(0, 4)
  ]

  // ---- Optional capabilities (informational, never scored) -----------------------------------

  const failingSummary =
    failingEnabled.length === 0
      ? ''
      : `失败自动化：${failingEnabled
          .map((automation) => `${automation.name} ${failedRunsOf(recentRunsOf(automation.runs))} 次`)
          .join('、')}`
  const taskCount = nonLegacyRuns.reduce((sum, run) => sum + run.tasks.length, 0)
  const gateCount = nonLegacyRuns.reduce((sum, run) => sum + run.gates.length, 0)
  const orchestrationWarning =
    pendingGates.length + stalledTasks.length > 0
      ? `${pendingGates.length} 个待处理决策门、${stalledTasks.length} 个阻塞任务。`
      : ''
  const optionalCapabilities: OptionalCapability[] = [
    optionalCapability(
      'automations',
      '定时自动化',
      DOCS.automations,
      automationRunsAvailable,
      automations.length === 0,
      '尚未配置定时自动化（可选能力，不计分）。',
      {
        summary: `${automations.length} 个自动化，启用 ${enabledAutomations.length} 个。`,
        warning: failingSummary
      },
      '自动化列表或运行记录数据不可用。'
    ),
    optionalCapability(
      'mcp',
      'MCP 服务',
      DOCS.mcp,
      sourceOk('mcp'),
      mcp.length === 0,
      '尚未配置 MCP 服务（可选能力，不计分）。',
      {
        summary: `${mcp.length} 个 MCP 服务，启用工作区 ${mcpEnabledWorkspaces} 个。`,
        warning: mcpIdle
          ? `服务被标记为新工作区默认启用，但没有应用到任何工作区${idleMcpNames.length > 0 ? `（${idleMcpNames.join('、')}）` : ''}。`
          : ''
      }
    ),
    optionalCapability(
      'bots',
      'Bot',
      DOCS.bots,
      sourceOk('bots'),
      bots.length === 0,
      '尚未配置 Bot（可选能力，不计分）。',
      { summary: `配置 ${bots.length} 个 Bot（${pausedBots} 个暂停）。`, warning: '' }
    ),
    optionalCapability(
      'orchestration',
      'Orca 编排（实验）',
      DOCS.orchestration,
      sourceOk('orchestration') && sourceOk('orchestration-mail'),
      nonLegacyRuns.length === 0 && orchestration.messages.length === 0,
      '没有正在使用的 Orca 编排 Run（实验能力，不计分）。',
      {
        summary: `Run ${nonLegacyRuns.length} 个、Task ${taskCount} 个、决策门 ${gateCount} 个、邮箱消息 ${orchestration.messages.length} 条。`,
        warning: orchestrationWarning
      },
      '编排运行或邮箱数据不可用。'
    ),
    optionalCapability(
      'remote',
      '远程主机',
      DOCS.waysToRun,
      sourceOk('hosts'),
      remoteHosts.length === 0,
      '只使用本机 Orca（可选能力，不计分）。',
      {
        summary: `配置 ${remoteHosts.length} 个远程主机，${connectedRemote.length} 个在线。`,
        warning: connectedRemote.length === 0 ? '远程主机当前都没有连接。' : ''
      }
    ),
    optionalCapability(
      'plugins',
      '插件',
      DOCS.plugins,
      sourceOk('plugins'),
      plugins.length === 0,
      '没有安装插件（可选能力，不计分）。',
      {
        summary: `${plugins.length} 个插件（${externalPlugins.length} 个扩展/社区插件）。`,
        warning: ''
      }
    )
  ]

  const agentsMetricAvailable = sourceOk('worktrees') && sourceOk('agents')
  const metrics: Metric[] = [
    {
      label: '工作区',
      value: sourceOk('worktrees')
        ? `${worktrees.length} 个（非归档非 main ${nonMain.length} 个）`
        : '数据不可用'
    },
    {
      label: 'Agent 会话',
      value: agentsMetricAvailable
        ? `${agents.length} 个（活跃 ${activeAgents.length} / 历史 ${historicalAgents.length} / 最近 ${RECENT_DAYS} 天 ${recentAgents.length}）`
        : '数据不可用'
    },
    {
      label: '最近 Git 工作区',
      value: deliveryAvailable
        ? `${recentGit.length} 个（关联 ${recentGitWithLink} / 阶段信号 ${recentGitStage}）`
        : '数据不可用'
    },
    {
      label: '活跃仓库配置',
      value: setupAvailable
        ? `${relevantRepos.length} 个（setup ${setupRelevant} / 共享 ${sharedRelevant} / archive ${archiveRelevant}）`
        : '数据不可用'
    },
    {
      label: 'Checkpoint 评论',
      value: hygieneAvailable
        ? `${recentCommented}/${recentNonMain.length} 个最近活跃非 main 工作区`
        : '数据不可用'
    },
    {
      label: '可选能力',
      value: `${sourceOk('automations') ? automations.length : '数据不可用'} 自动化 / ${sourceOk('mcp') ? mcp.length : '数据不可用'} MCP / ${sourceOk('bots') ? bots.length : '数据不可用'} Bot`
    }
  ]

  const warnings = [...snapshot.warnings]
  if (activeUnresolvedCount > 0) {
    warnings.push(
      `${activeUnresolvedCount} 个活跃 Agent 会话无法匹配到工作区；其中最近窗口内的会话在非 main Git worktree 隔离标准中按未满足计。`
    )
  }
  if (!hasAnyUsage) warnings.push('没有读取到可评估的 Orca 工作区或 Agent 使用数据。')

  return {
    schemaVersion: REPORT_SCHEMA_VERSION,
    generatedAt: now,
    score,
    grade,
    gradeLabel,
    confidence,
    headline,
    dimensions,
    optionalCapabilities,
    recommendations,
    wins: wins.slice(0, 6),
    metrics,
    warnings,
    coverage
  }
}
