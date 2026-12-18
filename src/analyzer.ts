// Pure scoring and advice. No Orca APIs here: src/collector.ts gathers a snapshot and this file
// turns it into measured scores, score deductions and concrete next actions.
import { DEDUCTION_IDS, REPORT_SCHEMA_VERSION } from './protocol'
import type {
  Confidence,
  Deduction,
  DeductionId,
  Dimension,
  DimensionId,
  Metric,
  PluginInfo,
  Recommendation,
  UsageReport,
  RepoInfo,
  UsageSnapshot,
  WorkflowPattern,
  Worktree
} from './protocol'

const DAY = 24 * 60 * 60 * 1000
const WEIGHTS: Record<DimensionId, number> = {
  workspace: 25,
  agents: 15,
  workflows: 15,
  automations: 15,
  infrastructure: 10,
  hygiene: 20
}
const REVIEW_BOT_PATTERN = /review|security|check|verify|audit|评审|审查|安全|检查|验证/i
const RESOLVED_GATE_PATTERN = /resolved|approved|denied|completed|closed|cancel/i
const STALLED_TASK_PATTERN = /block|fail|stuck/i
const SEVERITY_ORDER: Record<Recommendation['severity'], number> = {
  critical: 0,
  high: 1,
  medium: 2,
  low: 3
}
const CREATE_WORKTREE_ACTION =
  '在 Orca 侧边栏为仓库新建子 worktree，或执行 orca worktree create --repo <repo> --name <name> 后把会话移过去。'
const CLEANUP_PREVIEW_COMMAND = 'orca workspace cleanup preview --json'

function clamp(value: number): number {
  return Math.max(0, Math.min(100, Math.round(value)))
}

function round1(value: number): number {
  return Math.round(value * 10) / 10
}

function percent(part: number, total: number): number {
  return total > 0 ? part / total : 0
}

function unique<T>(values: Iterable<T>): T[] {
  return [...new Set(values)]
}

function isOwnPlugin(plugin: PluginInfo): boolean {
  const key = plugin.key.toLowerCase()
  return key === 'usage-coach' || key.endsWith('.usage-coach')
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

const RECENT_AUTOMATION_RUNS = 6

function recentRunsOf<T extends { createdAt: number; number: number }>(runs: readonly T[]): T[] {
  return [...runs]
    .sort((left, right) => right.createdAt - left.createdAt || right.number - left.number)
    .slice(0, RECENT_AUTOMATION_RUNS)
}

function automationFailurePenalty(failedCount: number): number {
  return Math.min(30, 10 + failedCount * 10)
}

function runError(run: { number: number; status: string; error: string }): string {
  return `#${run.number} ${run.error.trim() || run.status}`
}

function addDeduction(
  target: Deduction[],
  id: DeductionId,
  label: string,
  points: number
): void {
  const rounded = round1(points)
  if (rounded > 0) target.push({ id, label, points: rounded })
}

function scoreOf(findings: Deduction[]): number {
  return clamp(100 - findings.reduce((sum, finding) => sum + finding.points, 0))
}

function weighted(dimension: DimensionId, points: number): number {
  return round1((points * WEIGHTS[dimension]) / 100)
}

function pointsFor(
  dimension: DimensionId,
  findings: Deduction[],
  ids: readonly DeductionId[]
): number {
  return weighted(
    dimension,
    findings
      .filter((finding) => ids.includes(finding.id))
      .reduce((sum, finding) => sum + finding.points, 0)
  )
}

function overallScore(dimensions: Dimension[]): number | null {
  if (!dimensions.every((dimension) => dimension.score !== null)) return null
  return Math.round(
    dimensions.reduce(
      (sum, dimension) => sum + (dimension.score ?? 0) * dimension.weight,
      0
    ) / 100
  )
}

function recommendationFindingIds(id: string): readonly DeductionId[] {
  if (id.startsWith('automation-failing-')) {
    return [`automation-failure-${id.slice('automation-failing-'.length)}` as DeductionId]
  }
  switch (id) {
    case DEDUCTION_IDS.automationNone:
      return [DEDUCTION_IDS.automationNone]
    case 'agent-no-active':
      return [DEDUCTION_IDS.noActiveAgents]
    case 'agent-blocked':
      return [DEDUCTION_IDS.blockedAgents]
    case 'agent-waiting':
      return [DEDUCTION_IDS.waitingAgents]
    case DEDUCTION_IDS.duplicateAgents:
      return [DEDUCTION_IDS.duplicateAgents]
    case DEDUCTION_IDS.noNonMainWorktrees:
      return [DEDUCTION_IDS.noNonMainWorktrees]
    case DEDUCTION_IDS.mainWorktreeAgents:
      return [DEDUCTION_IDS.mainWorktreeAgents]
    case 'status-hygiene':
      return [DEDUCTION_IDS.inProgressHygiene]
    case 'workspace-cleanup':
      return [DEDUCTION_IDS.inactiveHygiene]
    case 'workspace-unread':
      return [DEDUCTION_IDS.unreadWorktrees]
    case 'stale-workspaces':
      return [DEDUCTION_IDS.staleHygiene]
    case 'workspace-comments':
      return [DEDUCTION_IDS.commentsMissing]
    case DEDUCTION_IDS.terminalSurplus:
      return [DEDUCTION_IDS.terminalSurplus]
    case 'repo-setup-hooks':
      return [DEDUCTION_IDS.repoSetup, DEDUCTION_IDS.repoArchive]
    case DEDUCTION_IDS.remoteHosts:
      return [DEDUCTION_IDS.remoteHosts]
    case DEDUCTION_IDS.mcpIdle:
      return [DEDUCTION_IDS.mcpIdle]
    case DEDUCTION_IDS.workflowQueueStalled:
      return [DEDUCTION_IDS.workflowQueueStalled]
    case DEDUCTION_IDS.workflowGatesPending:
      return [DEDUCTION_IDS.workflowGatesPending]
    default:
      return []
  }
}

export function analyzeUsage(snapshot: UsageSnapshot): UsageReport {
  const now = snapshot.generatedAt
  const worktrees = snapshot.worktrees
  const agents = snapshot.agents
  const automations = snapshot.automations
  const repos = snapshot.repos
  const hosts = snapshot.hosts
  const plugins = snapshot.plugins
  const mcp = snapshot.mcp
  const bots = snapshot.bots ?? []
  const orchestration = snapshot.orchestration ?? { runs: [], messages: [] }
  const artifacts = snapshot.artifacts ?? {
    features: [],
    reviews: [],
    scannedWorkspaces: 0,
    unreadable: 0
  }
  const coverage = snapshot.coverage ?? []
  const coverageById = new Map(coverage.map((item) => [item.id, item]))
  const sourceOk = (id: (typeof coverage)[number]['id']): boolean => {
    return coverageById.get(id)?.status === 'ok'
  }

  const worktreeKey = (worktree: Worktree): string => `${worktree.hostId}\u0000${worktree.id}`
  const byKey = new Map(worktrees.map((worktree) => [worktreeKey(worktree), worktree]))
  const byId = new Map<string, Worktree[]>()
  const byName = new Map<string, Worktree[]>()
  const byRepoName = new Map<string, Worktree[]>()
  for (const worktree of worktrees) {
    const idList = byId.get(worktree.id) ?? []
    idList.push(worktree)
    byId.set(worktree.id, idList)
    const nameList = byName.get(worktree.name) ?? []
    nameList.push(worktree)
    byName.set(worktree.name, nameList)
    const key = `${worktree.repo}::${worktree.name}`
    const repoList = byRepoName.get(key) ?? []
    repoList.push(worktree)
    byRepoName.set(key, repoList)
  }

  function hostCompatible(agent: (typeof agents)[number], worktree: Worktree): boolean {
    return !agent.hostId || !worktree.hostId || agent.hostId === worktree.hostId
  }

  // A session resolves by stable id/name only when the host-compatible candidates point to one
  // workspace. Duplicate ids or names are ambiguous rather than silently picking a row.
  function resolveWorktree(agent: (typeof agents)[number]): Worktree | undefined {
    let candidates: Worktree[]
    if (agent.worktreeId) {
      candidates = byId.get(agent.worktreeId) ?? []
    } else if (agent.repo) {
      candidates = byRepoName.get(`${agent.repo}::${agent.workspace}`) ?? []
    } else {
      candidates = byName.get(agent.workspace) ?? []
    }
    const compatible = candidates.filter((worktree) => hostCompatible(agent, worktree))
    return compatible.length === 1 ? compatible[0] : undefined
  }

  const activeAgents = agents.filter((agent) => isActiveState(agent.state))
  const historicalAgents = agents.filter((agent) => !isActiveState(agent.state))
  const activeUnresolved = activeAgents.filter((agent) => resolveWorktree(agent) === undefined)
  const activeMainSessions = activeAgents.filter(
    (agent) => resolveWorktree(agent)?.isMain === true
  )
  const usedAgentTypes = unique(activeAgents.map((agent) => agent.agent).filter(Boolean))
  const sessionsByWorktree = new Map<string, typeof agents>()
  for (const agent of activeAgents) {
    const worktree = resolveWorktree(agent)
    if (!worktree) continue
    const key = worktreeKey(worktree)
    const list = sessionsByWorktree.get(key) ?? []
    list.push(agent)
    sessionsByWorktree.set(key, list)
  }
  const mainSessionGroups = [...sessionsByWorktree.entries()]
    .filter(([key]) => byKey.get(key)?.isMain === true)
    .map(([key, group]) => ({
      name: byKey.get(key)?.name ?? key,
      count: group.length
    }))
    .sort((left, right) => right.count - left.count || left.name.localeCompare(right.name))

  const duplicateGroups = [...sessionsByWorktree.entries()]
    .map(([key, group]) => ({
      key,
      workspace: byKey.get(key)?.name ?? key,
      count: group.length,
      working: group.filter((agent) => agent.state.toLowerCase() === 'working').length
    }))
    .filter((group) => group.count > 1)
    .sort((left, right) => right.count - left.count)
  const duplicateWorkingGroups = duplicateGroups.filter((group) => group.working > 1)
  const waitingAgents = activeAgents.filter((agent) => agent.state.toLowerCase() === 'waiting')
  const blockedAgents = activeAgents.filter((agent) => agent.state.toLowerCase() === 'blocked')
  const workingAgents = activeAgents.filter((agent) => agent.state.toLowerCase() === 'working')

  const nonMain = worktrees.filter((worktree) => !worktree.isMain)
  const nonMainGit = nonMain.filter((worktree) => worktree.kind === 'git')
  const folderWorkspaces = worktrees.filter((worktree) => worktree.kind === 'folder-workspace')
  const commentedNonMain = nonMain.filter((worktree) => worktree.comment.trim() !== '')
  const unread = worktrees.filter((worktree) => worktree.unread)
  const liveTerminals = worktrees.reduce((sum, worktree) => sum + worktree.liveTerminals, 0)
  const activeWorktrees = worktrees.filter((worktree) =>
    ['active', 'working', 'permission'].includes(worktree.status)
  )
  const nonMainNoAgents = nonMain.filter(
    (worktree) => (sessionsByWorktree.get(worktreeKey(worktree)) ?? []).length === 0
  )
  const inactiveNonMain = nonMainNoAgents.filter((worktree) => worktree.status === 'inactive')
  const stale = nonMainNoAgents.filter(
    (worktree) =>
      worktree.status !== 'inactive' &&
      worktree.lastActivityAt > 0 &&
      worktree.lastActivityAt < now - 7 * DAY
  )
  const staleKeys = new Set(stale.map((worktree) => worktreeKey(worktree)))
  const inProgressNoAgents = nonMainNoAgents.filter(
    (worktree) =>
      worktree.status !== 'inactive' &&
      !staleKeys.has(worktreeKey(worktree)) &&
      worktree.workspaceStatus === 'in-progress'
  )
  const terminalSurplus = liveTerminals - activeAgents.length
  const terminalThreshold = 2 * Math.max(1, activeAgents.length)
  const terminalOverloaded = terminalSurplus > terminalThreshold

  const enabledAutomations = automations.filter((automation) => automation.enabled)
  const failingEnabled = enabledAutomations.filter(
    (automation) =>
      automation.runsAvailable && failedRunsOf(recentRunsOf(automation.runs)) > 0
  )
  const automationRunsKnown =
    sourceOk('automation-runs') && enabledAutomations.every((automation) => automation.runsAvailable)

  const remoteHosts = hosts.filter((host) => host.kind !== 'local')
  const connectedRemote = remoteHosts.filter((host) => host.connected)

  // Only repos the person is actually touching matter for setup/archive coverage.
  type RelevantRepo = { id: string; name: string }
  const relevantRepos = new Map<string, RelevantRepo>()
  const addRelevantRepo = (id: string, name: string): void => {
    if (!id && !name) return
    const key = id ? `id:${id}` : `name:${name}`
    if (!relevantRepos.has(key)) relevantRepos.set(key, { id, name })
  }
  for (const worktree of nonMainGit) addRelevantRepo(worktree.repoId, worktree.repo)
  for (const agent of activeAgents) {
    const worktree = resolveWorktree(agent)
    if (worktree) addRelevantRepo(worktree.repoId, worktree.repo)
    else if (agent.repo) addRelevantRepo('', agent.repo)
  }
  const relevant = [...relevantRepos.values()]
  const matchRepo = (repo: RelevantRepo): RepoInfo | undefined => {
    if (repo.id) {
      const byId = repos.find((item) => item.id === repo.id)
      if (byId) return byId
      // A repo list with IDs must not fall back to a display name that may collide.
      if (repos.some((item) => item.id)) return undefined
    }
    if (!repo.name) return undefined
    return repos.find((item) => item.name === repo.name || item.path.endsWith(`/${repo.name}`))
  }
  const hasHook = (repo: RelevantRepo, hook: 'setup' | 'archive'): boolean => {
    const matched = matchRepo(repo)
    return matched !== undefined && matched[hook].trim() !== ''
  }
  const setupRelevant = relevant.filter((repo) => hasHook(repo, 'setup')).length
  const archiveRelevant = relevant.filter((repo) => hasHook(repo, 'archive')).length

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

  const features = artifacts.features
  const reviews = artifacts.reviews
  const doneIssues = features.reduce((sum, feature) => sum + feature.done, 0)
  const pendingReady = features.reduce((sum, feature) => sum + feature.readyForAgent, 0)
  const pendingHuman = features.reduce((sum, feature) => sum + feature.readyForHuman, 0)
  const pendingTriage = features.reduce((sum, feature) => sum + feature.needsTriage, 0)
  const otherIssues = features.reduce((sum, feature) => sum + feature.other, 0)
  const featureIssues = doneIssues + pendingReady + pendingHuman + pendingTriage + otherIssues
  const realRuns = orchestration.runs.filter((run) => !run.legacy)
  const orchestrationMessages = orchestration.messages
  const reviewBots = bots.filter((bot) =>
    REVIEW_BOT_PATTERN.test(`${bot.name} ${bot.specialty}`)
  )
  const pausedBots = bots.filter((bot) => bot.paused).length
  const pendingGates = realRuns.flatMap((run) =>
    run.gates
      .filter(
        (gate) => gate.status.trim() !== '' && !RESOLVED_GATE_PATTERN.test(gate.status)
      )
      .map((gate) => ({ run, gate }))
  )
  const stalledTasks = realRuns.flatMap((run) =>
    run.tasks
      .filter(
        (task) =>
          task.result.trim().toLowerCase() !== 'cancelled' &&
          STALLED_TASK_PATTERN.test(task.status)
      )
      .map((task) => ({ run, task }))
  )
  const gitWorktreeCounts = new Map<string, { name: string; count: number }>()
  for (const worktree of worktrees) {
    if (worktree.kind !== 'git') continue
    const key = `${worktree.hostId}\u0000${worktree.repoId || worktree.repo || worktree.id}`
    const entry = gitWorktreeCounts.get(key)
    if (entry) entry.count += 1
    else {
      gitWorktreeCounts.set(key, {
        name: worktree.repo || worktree.repoId || worktree.id,
        count: 1
      })
    }
  }
  const multiWorktreeRepos = [...gitWorktreeCounts.values()]
    .filter((entry) => entry.count > 1)
    .sort((left, right) => right.count - left.count)
  const agentTypeCounts = new Map<string, number>()
  for (const agent of agents) {
    if (!agent.agent) continue
    agentTypeCounts.set(agent.agent, (agentTypeCounts.get(agent.agent) ?? 0) + 1)
  }
  const topAgentTypes = [...agentTypeCounts.entries()]
    .sort((left, right) => right[1] - left[1])
    .slice(0, 3)
    .map(([agent, count]) => `${agent} ×${count}`)

  const hasAnyUsage = worktrees.length > 0 || agents.length > 0 || automations.length > 0
  const agentsAvailable = hasAnyUsage && sourceOk('agents') && sourceOk('worktrees')
  const workspaceAvailable = agentsAvailable && activeUnresolved.length === 0
  const hygieneAvailable = agentsAvailable
  const workflowAvailable = agentsAvailable && sourceOk('artifacts')
  const automationAvailable =
    hasAnyUsage && sourceOk('automations') && automationRunsKnown
  const infrastructureAvailable =
    hasAnyUsage &&
    sourceOk('repos') &&
    sourceOk('hosts') &&
    sourceOk('mcp') &&
    sourceOk('worktrees') &&
    sourceOk('agents')

  // ---- Workflow profile --------------------------------------------------------------------
  // Detects the orchestration shapes currently visible in Orca state. These are descriptive:
  // using more patterns is not inherently better, so only stalled queues/gates are penalized.
  const workflowsSourceOk = sourceOk('worktrees') && sourceOk('agents')
  const artifactsSourceOk = sourceOk('artifacts')
  const artifactsTrusted = artifactsSourceOk && sourceOk('worktrees')
  const botsSourceOk = sourceOk('bots')
  const orchestrationSourceOk = sourceOk('orchestration')
  const mailSourceOk = sourceOk('orchestration-mail')
  const trustedReviews = artifactsTrusted ? reviews : []
  const trustedReviewBots = botsSourceOk ? reviewBots : []
  const workflowPatterns: WorkflowPattern[] = []

  if (!workflowsSourceOk) {
    workflowPatterns.push({
      id: 'serial',
      label: '串行 Pipeline',
      status: 'unknown',
      count: 0,
      summary: '工作区或 Agent 会话数据不完整，无法判断。',
      evidence: []
    })
  } else if (agents.length === 0) {
    workflowPatterns.push({
      id: 'serial',
      label: '串行 Pipeline',
      status: 'not-detected',
      count: 0,
      summary: '还没有检测到 Agent 会话。',
      evidence: []
    })
  } else {
    workflowPatterns.push({
      id: 'serial',
      label: '串行 Pipeline',
      status: 'detected',
      count: agents.length,
      summary: `${agents.length} 个 Agent 会话（活跃 ${activeAgents.length} / 历史 ${historicalAgents.length}）；活跃会话分布在 ${sessionsByWorktree.size} 个工作区，同一工作区并行活跃会话 ${duplicateGroups.length} 组。`,
      evidence: topAgentTypes.length > 0 ? [`agent 分布：${topAgentTypes.join('、')}`] : []
    })
  }

  if (!sourceOk('worktrees')) {
    workflowPatterns.push({
      id: 'parallel-worktrees',
      label: '并行工作区',
      status: 'unknown',
      count: 0,
      summary: '工作区数据不完整，无法判断。',
      evidence: []
    })
  } else if (nonMain.length >= 2) {
    workflowPatterns.push({
      id: 'parallel-worktrees',
      label: '并行工作区',
      status: 'detected',
      count: nonMain.length,
      summary: `${nonMain.length} 个非 main 工作区（git ${nonMainGit.length} / folder ${folderWorkspaces.length}），${multiWorktreeRepos.length} 个仓库存在多个 worktree。`,
      evidence: multiWorktreeRepos
        .slice(0, 3)
        .map((repo) => `${repo.name} ×${repo.count}`)
    })
  } else {
    workflowPatterns.push({
      id: 'parallel-worktrees',
      label: '并行工作区',
      status: 'not-detected',
      count: nonMain.length,
      summary: `非 main 工作区只有 ${nonMain.length} 个，尚未形成多工作区并行。`,
      evidence: []
    })
  }

  if (!artifactsTrusted) {
    workflowPatterns.push({
      id: 'skill-pipeline',
      label: '技能阶段流水线',
      status: 'unknown',
      count: 0,
      summary: '工作区或工作流产物数据不完整，无法判断。',
      evidence: []
    })
  } else if (features.length > 0) {
    const stageParts = [
      `done ${doneIssues}`,
      `ready-for-agent ${pendingReady}`,
      `ready-for-human ${pendingHuman}`,
      `needs-triage ${pendingTriage}`
    ]
    if (otherIssues > 0) stageParts.push(`其他 ${otherIssues}`)
    workflowPatterns.push({
      id: 'skill-pipeline',
      label: '技能阶段流水线',
      status: 'detected',
      count: features.length,
      summary: `${features.length} 个 .scratch 技能流水线，共 ${featureIssues} 个票据：${stageParts.join('、')}。`,
      evidence: [...features]
        .filter((feature) => feature.readyForAgent + feature.readyForHuman + feature.needsTriage > 0)
        .sort(
          (left, right) =>
            right.readyForAgent +
              right.needsTriage -
              (left.readyForAgent + left.needsTriage)
        )
        .slice(0, 3)
        .map((feature) => {
          const parts: string[] = []
          if (feature.readyForAgent > 0) parts.push(`${feature.readyForAgent} ready-for-agent`)
          if (feature.readyForHuman > 0) parts.push(`${feature.readyForHuman} ready-for-human`)
          if (feature.needsTriage > 0) parts.push(`${feature.needsTriage} 待分诊`)
          return `${feature.feature}（${feature.repo || feature.workspace}）：${parts.join(' / ')}`
        })
    })
  } else {
    workflowPatterns.push({
      id: 'skill-pipeline',
      label: '技能阶段流水线',
      status: 'not-detected',
      count: 0,
      summary: '未检测到项目根目录下的 .scratch 特性产物。',
      evidence: []
    })
  }

  const verificationEvidence = trustedReviews.length + trustedReviewBots.length
  if (verificationEvidence === 0 && (!artifactsTrusted || !botsSourceOk)) {
    workflowPatterns.push({
      id: 'verification-loop',
      label: '独立验证闭环',
      status: 'unknown',
      count: 0,
      summary: '评审产物或 Bot 数据不完整，无法判断。',
      evidence: []
    })
  } else if (verificationEvidence > 0) {
    const parts: string[] = []
    if (artifactsTrusted) {
      const finalReports = trustedReviews.filter((review) => review.finalReport).length
      parts.push(
        `${trustedReviews.length} 个 .pstack-review 评审产物${finalReports > 0 ? `（${finalReports} 个含 final-report）` : ''}`
      )
    }
    if (botsSourceOk) parts.push(`${trustedReviewBots.length} 个评审/安全类 Bot`)
    const evidence: string[] = []
    if (artifactsTrusted) {
      for (const review of trustedReviews.slice(0, 3)) {
        const location =
          review.repo && review.repo !== review.workspace
            ? `${review.repo}/${review.workspace}`
            : review.workspace
        evidence.push(
          `${location}：${review.files} 个文件${review.finalReport ? '（含 final-report）' : ''}`
        )
      }
    }
    if (botsSourceOk) {
      for (const bot of trustedReviewBots.slice(0, 3)) evidence.push(`Bot：${bot.name}`)
    }
    workflowPatterns.push({
      id: 'verification-loop',
      label: '独立验证闭环',
      status: 'detected',
      count: verificationEvidence,
      summary: `${parts.join('；')}。`,
      evidence
    })
  } else {
    workflowPatterns.push({
      id: 'verification-loop',
      label: '独立验证闭环',
      status: 'not-detected',
      count: 0,
      summary: '未检测到 .pstack-review 评审产物或评审/安全类 Bot。',
      evidence: []
    })
  }

  if (!sourceOk('automations')) {
    workflowPatterns.push({
      id: 'scheduled-automation',
      label: '定时自动化',
      status: 'unknown',
      count: 0,
      summary: '自动化数据不完整，无法判断。',
      evidence: []
    })
  } else if (automations.length > 0) {
    workflowPatterns.push({
      id: 'scheduled-automation',
      label: '定时自动化',
      status: 'detected',
      count: automations.length,
      summary: `配置 ${automations.length} 个定时自动化，启用 ${enabledAutomations.length} 个${failingEnabled.length > 0 ? `，${failingEnabled.length} 个最近有失败` : ''}。`,
      evidence: automations
        .slice(0, 3)
        .map(
          (automation) =>
            `${automation.name}（${automation.enabled ? '已启用' : '未启用'}${automation.agentId ? `，${automation.agentId}` : ''}）`
        )
    })
  } else {
    workflowPatterns.push({
      id: 'scheduled-automation',
      label: '定时自动化',
      status: 'not-detected',
      count: 0,
      summary: '尚未配置定时自动化。',
      evidence: []
    })
  }

  if (!botsSourceOk) {
    workflowPatterns.push({
      id: 'bot-roles',
      label: 'Bot 角色工作流',
      status: 'unknown',
      count: 0,
      summary: 'Bot 数据不可用，无法判断。',
      evidence: []
    })
  } else if (bots.length > 0) {
    const botAgents = unique(bots.map((bot) => bot.agent).filter(Boolean))
    workflowPatterns.push({
      id: 'bot-roles',
      label: 'Bot 角色工作流',
      status: 'detected',
      count: bots.length,
      summary: `配置 ${bots.length} 个 Bot（${pausedBots} 个暂停${botAgents.length > 0 ? `；agent：${botAgents.join('、')}` : ''}）。`,
      evidence: bots
        .slice(0, 4)
        .map((bot) => `${bot.name}${bot.agent ? `（${bot.agent}）` : ''}`)
    })
  } else {
    workflowPatterns.push({
      id: 'bot-roles',
      label: 'Bot 角色工作流',
      status: 'not-detected',
      count: 0,
      summary: '还没有配置 Orca Bot。',
      evidence: []
    })
  }

  if (!orchestrationSourceOk) {
    workflowPatterns.push({
      id: 'builtin-orchestration',
      label: 'Orca 内置编排',
      status: 'unknown',
      count: 0,
      summary: '编排运行数据不可用，无法判断。',
      evidence: []
    })
  } else if (realRuns.length > 0) {
    const taskCount = realRuns.reduce((sum, run) => sum + run.tasks.length, 0)
    const gateCount = realRuns.reduce((sum, run) => sum + run.gates.length, 0)
    workflowPatterns.push({
      id: 'builtin-orchestration',
      label: 'Orca 内置编排',
      status: 'detected',
      count: realRuns.length,
      summary: `Orca 内置编排 Run ${realRuns.length} 个：Task ${taskCount} 个、决策门 ${gateCount} 个，其中待处理决策门 ${pendingGates.length} 个、阻塞任务 ${stalledTasks.length} 个。`,
      evidence: realRuns
        .slice(0, 3)
        .map((run) => `${run.objective}（${run.id}）`)
    })
  } else {
    workflowPatterns.push({
      id: 'builtin-orchestration',
      label: 'Orca 内置编排',
      status: 'not-detected',
      count: 0,
      summary: '没有正在使用 Orca 内置编排 Run（legacy 状态不计）。',
      evidence: []
    })
  }

  if (!mailSourceOk) {
    workflowPatterns.push({
      id: 'handoff',
      label: '交接 / 消息协作',
      status: 'unknown',
      count: 0,
      summary: '编排邮箱数据不可用，无法判断。',
      evidence: []
    })
  } else if (orchestrationMessages.length > 0) {
    const typeCounts = new Map<string, number>()
    for (const message of orchestrationMessages) {
      const type = message.type || 'status'
      typeCounts.set(type, (typeCounts.get(type) ?? 0) + 1)
    }
    const typeSummary = [...typeCounts.entries()]
      .sort((left, right) => right[1] - left[1])
      .map(([type, count]) => `${type} ${count}`)
      .join('、')
    workflowPatterns.push({
      id: 'handoff',
      label: '交接 / 消息协作',
      status: 'detected',
      count: orchestrationMessages.length,
      summary: `当前编排邮箱有 ${orchestrationMessages.length} 条消息：${typeSummary}。`,
      evidence: orchestrationMessages
        .slice(0, 3)
        .map((message) => `${message.type}${message.subject ? ` · ${message.subject}` : ''}`)
    })
  } else {
    workflowPatterns.push({
      id: 'handoff',
      label: '交接 / 消息协作',
      status: 'not-detected',
      count: 0,
      summary: '当前编排邮箱没有消息。',
      evidence: []
    })
  }

  // ---- Rule deductions ---------------------------------------------------------------------

  const workspaceFindings: Deduction[] = []
  if (workspaceAvailable) {
    if (activeMainSessions.length > 0) {
      addDeduction(
        workspaceFindings,
        DEDUCTION_IDS.mainWorktreeAgents,
        '活跃 agent 会话落在 main worktree',
        Math.min(25, percent(activeMainSessions.length, activeAgents.length) * 50)
      )
    }
    if (nonMainGit.length === 0 && activeAgents.length > 0) {
      addDeduction(
        workspaceFindings,
        DEDUCTION_IDS.noNonMainWorktrees,
        '有 agent 会话但没有非 main worktree',
        20
      )
    }
    const duplicatePenalty = Math.min(
      25,
      duplicateGroups.reduce((sum, group) => sum + (group.working > 0 ? 12 : 6), 0)
    )
    addDeduction(
      workspaceFindings,
      DEDUCTION_IDS.duplicateAgents,
      '同一工作区内有并行活跃 agent 会话',
      duplicatePenalty
    )
  }

  const agentFindings: Deduction[] = []
  if (agentsAvailable) {
    if (activeAgents.length === 0) {
      addDeduction(agentFindings, DEDUCTION_IDS.noActiveAgents, '没有活跃的 agent 会话', 40)
    } else {
      addDeduction(
        agentFindings,
        DEDUCTION_IDS.blockedAgents,
        '阻塞的 agent 会话',
        Math.min(40, blockedAgents.length * 20)
      )
      addDeduction(
        agentFindings,
        DEDUCTION_IDS.waitingAgents,
        '等待确认的 agent 会话',
        Math.min(15, waitingAgents.length * 5)
      )
    }
  }

  const automationFindings: Deduction[] = []
  if (automationAvailable) {
    if (enabledAutomations.length === 0) {
      addDeduction(
        automationFindings,
        DEDUCTION_IDS.automationNone,
        automations.length > 0 ? '配置了自动化但均未启用' : '尚未配置自动化',
        automations.length > 0 ? 45 : 55
      )
    } else {
      for (const automation of failingEnabled) {
        const failedCount = failedRunsOf(recentRunsOf(automation.runs))
        addDeduction(
          automationFindings,
          `automation-failure-${automation.id}`,
          `自动化「${automation.name}」最近有 ${failedCount} 次失败运行`,
          automationFailurePenalty(failedCount)
        )
      }
    }
  }

  const workflowFindings: Deduction[] = []
  if (workflowAvailable) {
    if (pendingReady >= 3) {
      addDeduction(
        workflowFindings,
        DEDUCTION_IDS.workflowQueueStalled,
        `${features.length} 个技能流水线有 ${pendingReady} 个 ready-for-agent 票据待派发`,
        Math.min(15, 4 + Math.ceil(pendingReady / 5))
      )
    }
    if (orchestrationSourceOk && pendingGates.length + stalledTasks.length > 0) {
      addDeduction(
        workflowFindings,
        DEDUCTION_IDS.workflowGatesPending,
        `${pendingGates.length} 个决策门和 ${stalledTasks.length} 个阻塞任务待处理`,
        Math.min(15, 5 + (pendingGates.length + stalledTasks.length) * 3)
      )
    }
  }

  const infrastructureFindings: Deduction[] = []
  if (infrastructureAvailable) {
    const setupRatio = percent(setupRelevant, relevant.length)
    if (relevant.length >= 2 && setupRatio < 0.5) {
      addDeduction(
        infrastructureFindings,
        DEDUCTION_IDS.repoSetup,
        '常用仓库的 setup 覆盖不足',
        Math.min(20, (0.5 - setupRatio) * 40)
      )
    }
    if (relevant.length >= 2 && archiveRelevant === 0) {
      addDeduction(
        infrastructureFindings,
        DEDUCTION_IDS.repoArchive,
        '常用仓库缺少 archive hook',
        5
      )
    }
    if (remoteHosts.length > 0 && connectedRemote.length === 0) {
      addDeduction(
        infrastructureFindings,
        DEDUCTION_IDS.remoteHosts,
        '远程主机都没有连接',
        remoteHosts.length > 8 ? 15 : 10
      )
    }
    addDeduction(
      infrastructureFindings,
      DEDUCTION_IDS.mcpIdle,
      'MCP 服务标记为默认启用，但没有应用到工作区',
      mcpIdle ? 10 : 0
    )
  }

  const hygieneFindings: Deduction[] = []
  if (hygieneAvailable) {
    const noAgentTotal = nonMainNoAgents.length
    addDeduction(
      hygieneFindings,
      DEDUCTION_IDS.staleHygiene,
      '超过 7 天无活动的非 main 工作区',
      Math.min(20, percent(stale.length, noAgentTotal) * 20)
    )
    addDeduction(
      hygieneFindings,
      DEDUCTION_IDS.inactiveHygiene,
      '处于 inactive 且无活跃 agent 的工作区',
      Math.min(20, percent(inactiveNonMain.length, noAgentTotal) * 20)
    )
    addDeduction(
      hygieneFindings,
      DEDUCTION_IDS.inProgressHygiene,
      '没有活跃 agent 却仍为 in-progress 的工作区',
      Math.min(10, percent(inProgressNoAgents.length, noAgentTotal) * 10)
    )
    addDeduction(
      hygieneFindings,
      DEDUCTION_IDS.commentsMissing,
      '非 main 工作区没有交接评论',
      nonMain.length > 0 && commentedNonMain.length === 0 ? 10 : 0
    )
    addDeduction(
      hygieneFindings,
      DEDUCTION_IDS.unreadWorktrees,
      '未读工作区过多',
      unread.length > 3 ? 5 : 0
    )
    addDeduction(
      hygieneFindings,
      DEDUCTION_IDS.terminalSurplus,
      '终端数量明显超过活跃会话',
      terminalOverloaded ? 10 : 0
    )
  }

  const workspaceScore = workspaceAvailable ? scoreOf(workspaceFindings) : null
  const agentScore = agentsAvailable ? scoreOf(agentFindings) : null
  const workflowScore = workflowAvailable ? scoreOf(workflowFindings) : null
  const automationScore = automationAvailable ? scoreOf(automationFindings) : null
  const infrastructureScore = infrastructureAvailable ? scoreOf(infrastructureFindings) : null
  const hygieneScore = hygieneAvailable ? scoreOf(hygieneFindings) : null
  const detectedWorkflows = workflowPatterns.filter((pattern) => pattern.status === 'detected')

  const workspaceSummary = workspaceAvailable
    ? `非 main 工作区 ${nonMain.length} 个；活跃 agent 会话 ${activeAgents.length} 个，其中 ${activeMainSessions.length} 个落在 main；${duplicateGroups.length} 个工作区有并行活跃会话。`
    : '数据缺失，未评分；需要完整的工作区和 Agent 会话数据。'
  const agentSummary = agentsAvailable
    ? `${activeAgents.length} 个活跃会话（${workingAgents.length} 工作中 / ${waitingAgents.length} 等待 / ${blockedAgents.length} 阻塞），另有 ${historicalAgents.length} 个历史会话；使用 ${usedAgentTypes.length} 种 agent。`
    : '数据缺失，未评分；需要完整的 Agent 会话数据。'
  const workflowSummary = workflowAvailable
    ? `已识别 ${detectedWorkflows.length}/${workflowPatterns.length} 种工作流${detectedWorkflows.length > 0 ? `（${detectedWorkflows.map((pattern) => pattern.label).join('、')}）` : ''}；技能票据 ${featureIssues} 个，其中 ready-for-agent ${pendingReady} 个。`
    : '数据缺失，未评分；需要完整的工作区、Agent 会话和工作流产物数据。'
  const automationFailuresSummary =
    failingEnabled.length === 0
      ? '最近没有失败'
      : `失败自动化：${failingEnabled
          .map((automation) => `${automation.name} ${failedRunsOf(recentRunsOf(automation.runs))} 次`)
          .join('、')}`
  const automationSummary = automationAvailable
    ? `${enabledAutomations.length} 个启用 / ${automations.length} 个配置；${automationFailuresSummary}。`
    : '数据缺失，未评分；需要自动化和运行记录数据。'
  const infrastructureSummary = infrastructureAvailable
    ? `常用仓库 setup 覆盖 ${setupRelevant}/${relevant.length}；远程主机在线 ${connectedRemote.length}/${remoteHosts.length}；MCP 启用工作区 ${mcpEnabledWorkspaces}。`
    : '数据缺失，未评分；需要仓库、主机和 MCP 数据。'
  const hygieneSummary = hygieneAvailable
    ? `无活跃 agent 的非 main 工作区 ${nonMainNoAgents.length} 个：inactive ${inactiveNonMain.length}、7 天无活动 ${stale.length}、仍为 in-progress ${inProgressNoAgents.length}；有评论的非 main 工作区 ${commentedNonMain.length}/${nonMain.length}。`
    : '数据缺失，未评分；需要工作区和 Agent 会话数据。'

  const dimensions: Dimension[] = [
    {
      id: 'workspace',
      label: '工作区隔离',
      score: workspaceScore,
      weight: WEIGHTS.workspace,
      summary: workspaceSummary,
      findings: workspaceFindings
    },
    {
      id: 'agents',
      label: 'Agent 协作',
      score: agentScore,
      weight: WEIGHTS.agents,
      summary: agentSummary,
      findings: agentFindings
    },
    {
      id: 'workflows',
      label: '工作流编排',
      score: workflowScore,
      weight: WEIGHTS.workflows,
      summary: workflowSummary,
      findings: workflowFindings
    },
    {
      id: 'automations',
      label: '自动化可靠性',
      score: automationScore,
      weight: WEIGHTS.automations,
      summary: automationSummary,
      findings: automationFindings
    },
    {
      id: 'infrastructure',
      label: '配置与集成',
      score: infrastructureScore,
      weight: WEIGHTS.infrastructure,
      summary: infrastructureSummary,
      findings: infrastructureFindings
    },
    {
      id: 'hygiene',
      label: '日常整理',
      score: hygieneScore,
      weight: WEIGHTS.hygiene,
      summary: hygieneSummary,
      findings: hygieneFindings
    }
  ]

  const score = overallScore(dimensions)
  let confidence: Confidence = 'complete'
  if (!hasAnyUsage) confidence = 'insufficient'
  else if (!coverage.every((item) => item.status === 'ok') || score === null) confidence = 'partial'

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
        ? '没有读取到可评估的 Orca 使用数据，暂不评分。'
        : '部分数据缺失，暂不评分；先处理下方提示。'
      : score >= 85
        ? 'Orca 使用成熟度很高，保持当前的节奏。'
        : score >= 70
          ? `基础良好，优先改进「${lowest?.label ?? ''}」。`
          : score >= 55
            ? `已经用出了多 agent 的价值，但「${lowest?.label ?? ''}」在明显拉低分数。`
            : `先把基础流程跑通，重点看「${lowest?.label ?? ''}」。`
  if (score !== null && confidence === 'partial') headline += '（部分数据缺失，评分暂定）'

  const wins: string[] = []
  if (!hasAnyUsage) {
    // No usage evidence: do not call configuration alone a win.
  } else {
    if (sourceOk('worktrees') && nonMainGit.length >= 2) {
      wins.push(`已用 ${nonMainGit.length} 个非 main worktree 隔离并行任务`)
    }
    if (
      workspaceAvailable &&
      activeAgents.length >= 5 &&
      activeWorktrees.length >= 3 &&
      sessionsByWorktree.size > 0
    ) {
      wins.push(`已形成多 agent 工作流：${activeAgents.length} 个活跃会话覆盖 ${sessionsByWorktree.size} 个工作区`)
    }
    if (agentsAvailable && usedAgentTypes.length >= 2) {
      wins.push(`同时在使用 ${usedAgentTypes.join('、')} 等 ${usedAgentTypes.length} 种 agent`)
    }
    if (automationAvailable && enabledAutomations.length >= 1 && failingEnabled.length === 0) {
      wins.push(`已启用 ${enabledAutomations.length} 个定时自动化，最近没有失败`)
    }
    if (sourceOk('plugins') && externalPlugins.length >= 1) {
      wins.push(`安装了 ${externalPlugins.length} 个扩展插件，正在扩展 Orca 工作流`)
    }
    if (sourceOk('mcp') && activeMcp.length >= 1) {
      wins.push(`已接入 ${activeMcp.length} 个 MCP 服务`)
    }
    if (sourceOk('worktrees') && folderWorkspaces.length >= 3) {
      wins.push(`用 ${folderWorkspaces.length} 个 folder workspace 管理非 Git 工作流`)
    }
    if (workflowAvailable && features.length > 0) {
      wins.push(`用 ${features.length} 个 .scratch 技能流水线管理 ${featureIssues} 个票据`)
    }
    if (workflowAvailable && trustedReviews.length + trustedReviewBots.length > 0) {
      wins.push(
        `已形成独立评审闭环：${trustedReviews.length} 个 .pstack-review 产物、${trustedReviewBots.length} 个评审类 Bot`
      )
    }
    if (botsSourceOk && bots.length > 0) {
      wins.push(`配置了 ${bots.length} 个 Bot 角色`)
    }
    if (orchestrationSourceOk && realRuns.length > 0) {
      wins.push(`使用 Orca 内置编排：${realRuns.length} 个 Run`)
    }
  }

  const recommendations: Recommendation[] = []

  if (workflowAvailable) {
    if (pendingReady >= 3) {
      const topFeatures = [...features]
        .filter((feature) => feature.readyForAgent > 0)
        .sort((left, right) => right.readyForAgent - left.readyForAgent)
        .slice(0, 3)
      recommendations.push({
        id: DEDUCTION_IDS.workflowQueueStalled,
        severity: pendingReady >= 20 ? 'high' : 'medium',
        dimension: 'workflows',
        title: '派发或分诊技能流水线中待处理的票据',
        detail: `技能流水线中有 ${pendingReady} 个 ready-for-agent 票据尚未推进（${topFeatures
          .map(
            (feature) =>
              `${feature.feature}（${feature.repo || feature.workspace}）${feature.readyForAgent} 个`
          )
          .join('、')}）。`,
        action:
          '用 Orca agent/worktree 把 ready-for-agent 票据派发出去；不再做的先改状态或分诊到 ready-for-human，避免待办队列一直堆积。',
        points: pointsFor('workflows', workflowFindings, [DEDUCTION_IDS.workflowQueueStalled])
      })
    }
    if (orchestrationSourceOk && pendingGates.length + stalledTasks.length > 0) {
      const examples = [
        ...pendingGates
          .slice(0, 2)
          .map(({ run, gate }) => `「${run.objective}」决策门：${gate.question}`),
        ...stalledTasks
          .slice(0, 2)
          .map(({ run, task }) => `「${run.objective}」任务：${task.title}（${task.status}）`)
      ]
      recommendations.push({
        id: DEDUCTION_IDS.workflowGatesPending,
        severity: pendingGates.length + stalledTasks.length >= 3 ? 'high' : 'medium',
        dimension: 'workflows',
        title: '处理 Orca 编排中等待决策或阻塞的任务',
        detail: `当前有 ${pendingGates.length} 个待处理决策门、${stalledTasks.length} 个阻塞任务（${examples.join('；')}）。`,
        action:
          '打开对应编排 Run，用 orca orchestration gate-list --run <id> / task-list --run <id> 查看并处理阻塞项，或恢复对应 worker。',
        points: pointsFor('workflows', workflowFindings, [DEDUCTION_IDS.workflowGatesPending])
      })
    }
  }

  if (automationAvailable) {
    for (const automation of failingEnabled) {
      const recentRuns = recentRunsOf(automation.runs)
      const failed = recentRuns.filter((run) => isFailed(run))
      const needle = automation.agentId
        ? `command not found: ${automation.agentId.toLowerCase()}`
        : ''
      const missing = needle !== '' && recentRuns.some((run) =>
        run.output.toLowerCase().includes(needle)
      )
      const points = weighted('automations', automationFailurePenalty(failed.length))
      recommendations.push({
        id: `automation-failing-${automation.id}`,
        severity: failed.length >= 2 ? 'critical' : 'high',
        dimension: 'automations',
        title: `修复已启用自动化「${automation.name}」的失败`,
        detail: `自动化「${automation.name}」已启用，但最近有 ${failed.length} 次失败（${failed
          .slice(0, 2)
          .map((run) => runError(run))
          .join('；')}）。${missing ? `日志显示当前环境找不到 ${automation.agentId} 命令。` : ''}`,
        action: `确认 ${automation.agentId || '目标 agent'} 已安装且在 PATH（可用 orca agent list / orca agent installed 核对）；在 Orca 里把该自动化的 agent 改为已安装的 agent，再执行 orca automations run ${automation.id} 手动验证。`,
        points
      })
    }

    if (enabledAutomations.length === 0) {
      recommendations.push({
        id: DEDUCTION_IDS.automationNone,
        severity: automations.length > 0 ? 'medium' : 'low',
        dimension: 'automations',
        title: '把重复性的巡检交给 Orca 自动化',
        detail:
          automations.length > 0
            ? `配置了 ${automations.length} 个自动化，但目前都没有启用。`
            : '还没有配置任何定时自动化。',
        action: '用一个每日/每周自动化承接状态巡检或依赖更新，先在已有工作区里跑通再扩大范围。',
        points: pointsFor('automations', automationFindings, [DEDUCTION_IDS.automationNone])
      })
    }
  }

  if (agentsAvailable) {
    if (activeAgents.length === 0) {
      recommendations.push({
        id: 'agent-no-active',
        severity: 'medium',
        dimension: 'agents',
        title: '启动一个活跃的 agent 会话',
        detail: `当前只有 ${historicalAgents.length} 个历史会话，没有正在进行的 agent 会话。`,
        action: '在目标 worktree 里启动一个 agent 并给它明确任务；完成后再结束会话，避免只剩历史记录。',
        points: pointsFor('agents', agentFindings, [DEDUCTION_IDS.noActiveAgents])
      })
    }
    if (blockedAgents.length > 0) {
      recommendations.push({
        id: 'agent-blocked',
        severity: 'high',
        dimension: 'agents',
        title: '处理阻塞中的 agent 会话',
        detail: `${blockedAgents.map((agent) => `${agent.workspace}（${agent.agent}）`).join('、')} 处于 blocked，需要你介入才能继续。`,
        action: '打开对应工作区处理阻塞原因，或结束该会话，避免并发位被长期占用。',
        points: pointsFor('agents', agentFindings, [DEDUCTION_IDS.blockedAgents])
      })
    }
    if (waitingAgents.length > 0) {
      recommendations.push({
        id: 'agent-waiting',
        severity: 'medium',
        dimension: 'agents',
        title: '处理等待中的 agent 会话',
        detail: `${waitingAgents.map((agent) => `${agent.workspace}（${agent.agent}）`).join('、')} 处于 waiting，通常是在等你确认或输入。`,
        action: '打开对应工作区回复或确认，或结束该会话，避免它继续占用并发位。',
        points: pointsFor('agents', agentFindings, [DEDUCTION_IDS.waitingAgents])
      })
    }
  }

  if (workspaceAvailable) {
    if (duplicateGroups.length > 0) {
      recommendations.push({
        id: DEDUCTION_IDS.duplicateAgents,
        severity: duplicateWorkingGroups.length > 0 ? 'high' : 'medium',
        dimension: 'workspace',
        title: '同一工作区内有多个活跃 agent 会话',
        detail: `${duplicateGroups.map((group) => `${group.workspace}×${group.count}`).join('、')} 共享同一个文件系统；多个活跃会话若同时编辑同一批文件，改动可能互相覆盖，当前只能确认会话状态，不能确认是否正在写入。`,
        action: '先确认这些会话是否都在修改文件；需要并行写入时把任务拆到独立 worktree，或用只读审查、不同文件范围来分工。',
        points: pointsFor('workspace', workspaceFindings, [DEDUCTION_IDS.duplicateAgents])
      })
    }
    if (nonMainGit.length === 0 && activeAgents.length > 0) {
      recommendations.push({
        id: DEDUCTION_IDS.noNonMainWorktrees,
        severity: 'medium',
        dimension: 'workspace',
        title: '为隔离任务创建非 main worktree',
        detail: `当前没有非 main 的 Git worktree，${activeAgents.length} 个活跃会话没有可隔离的 Git 工作区。`,
        action: CREATE_WORKTREE_ACTION,
        points: pointsFor('workspace', workspaceFindings, [DEDUCTION_IDS.noNonMainWorktrees])
      })
    }
    if (activeMainSessions.length > 0) {
      recommendations.push({
        id: DEDUCTION_IDS.mainWorktreeAgents,
        severity: 'high',
        dimension: 'workspace',
        title: '活跃 agent 会话运行在 main worktree',
        detail: `运行在 main worktree 上的活跃会话：${mainSessionGroups
          .map((group) => `${group.name}×${group.count}`)
          .join('、')}；如果这些会话会写文件，未提交改动容易混入主分支。`,
        action: CREATE_WORKTREE_ACTION,
        points: pointsFor('workspace', workspaceFindings, [DEDUCTION_IDS.mainWorktreeAgents])
      })
    }
  }

  if (hygieneAvailable) {
    if (inProgressNoAgents.length > 0) {
      recommendations.push({
        id: 'status-hygiene',
        severity: 'medium',
        dimension: 'hygiene',
        title: '工作区状态和评论没有跟上进度',
        detail: `${inProgressNoAgents.length}/${nonMainNoAgents.length} 个没有活跃 agent 的非 main 工作区仍是 in-progress；有评论的非 main 工作区 ${commentedNonMain.length}/${nonMain.length}。`,
        action: '用 orca worktree set --worktree <selector> --workspace-status completed --comment "交接说明" 更新，或直接在侧边栏改状态/写评论。',
        points: pointsFor('hygiene', hygieneFindings, [DEDUCTION_IDS.inProgressHygiene])
      })
    }
    if (inactiveNonMain.length >= 3) {
      recommendations.push({
        id: 'workspace-cleanup',
        severity: 'medium',
        dimension: 'hygiene',
        title: '清理已结束但仍留在列表里的工作区',
        detail: `${inactiveNonMain.length} 个非 main 工作区没有活跃 agent，且处于 inactive 状态。`,
        action: `${CLEANUP_PREVIEW_COMMAND} 确认 Orca 的清理规则会保留/移除哪些工作区；需要时按预览结果处理，再执行 orca workspace cleanup run --json。`,
        points: pointsFor('hygiene', hygieneFindings, [DEDUCTION_IDS.inactiveHygiene])
      })
    }
    if (unread.length > 3) {
      recommendations.push({
        id: 'workspace-unread',
        severity: 'low',
        dimension: 'hygiene',
        title: '清理未读工作区',
        detail: `有 ${unread.length} 个工作区仍标记为未读。`,
        action: '处理完后用 orca worktree set --worktree <selector> --read 标记已读，或在侧边栏直接清除未读。',
        points: pointsFor('hygiene', hygieneFindings, [DEDUCTION_IDS.unreadWorktrees])
      })
    }
    if (stale.length > 0) {
      recommendations.push({
        id: 'stale-workspaces',
        severity: 'low',
        dimension: 'hygiene',
        title: '有工作区超过 7 天没有活动',
        detail: `${stale.length} 个非 main 工作区无活跃 agent 且 7 天没有活动（如 ${stale
          .slice(0, 3)
          .map((worktree) => worktree.name)
          .join('、')}）。`,
        action: `${CLEANUP_PREVIEW_COMMAND} 确认 Orca 的清理规则会保留哪些工作区；确认不再需要的再按预览结果处理或归档，不要只看 inactive/时间直接删除。`,
        points: pointsFor('hygiene', hygieneFindings, [DEDUCTION_IDS.staleHygiene])
      })
    }
    if (nonMain.length > 0 && commentedNonMain.length === 0) {
      recommendations.push({
        id: 'workspace-comments',
        severity: 'low',
        dimension: 'hygiene',
        title: '给进行中的工作区留下交接评论',
        detail: `非 main 工作区中还没有任何评论，后续接手时缺少任务上下文。`,
        action: '在 Orca 侧边栏给正在推进的工作区写一句状态/交接说明，或在状态更新时同步评论。',
        points: pointsFor('hygiene', hygieneFindings, [DEDUCTION_IDS.commentsMissing])
      })
    }
    if (terminalOverloaded) {
      recommendations.push({
        id: DEDUCTION_IDS.terminalSurplus,
        severity: 'low',
        dimension: 'hygiene',
        title: '清理闲置终端',
        detail: `当前有 ${liveTerminals} 个 live terminal，但只有 ${activeAgents.length} 个活跃 agent 会话。`,
        action: '关闭不再需要的终端，保留与活跃任务对应的会话。',
        points: pointsFor('hygiene', hygieneFindings, [DEDUCTION_IDS.terminalSurplus])
      })
    }
  }

  if (infrastructureAvailable) {
    const repoHookPoints = pointsFor('infrastructure', infrastructureFindings, [DEDUCTION_IDS.repoSetup, DEDUCTION_IDS.repoArchive])
    if (repoHookPoints > 0) {
      recommendations.push({
        id: 'repo-setup-hooks',
        severity: setupRelevant === 0 ? 'high' : 'medium',
        dimension: 'infrastructure',
        title: '为常用仓库补上 setup/archive hook',
        detail: `当前会用到的 ${relevant.length} 个仓库中，只有 ${setupRelevant} 个配置了 setup，${archiveRelevant} 个配置了 archive。新 worktree 需要手动装依赖/初始化。`,
        action: '在常用仓库的 orca.yaml 里配置 setup 与 archive 脚本，让新建/回收工作区自动完成初始化与清理。',
        points: repoHookPoints
      })
    }
    if (remoteHosts.length > 0 && connectedRemote.length === 0) {
      recommendations.push({
        id: DEDUCTION_IDS.remoteHosts,
        severity: remoteHosts.length > 8 ? 'low' : 'medium',
        dimension: 'infrastructure',
        title: '审视一批未连接的远程主机',
        detail: `配置了 ${remoteHosts.length} 个 SSH host，但当前 0 个处于连接状态。`,
        action: '用 orca host list --json 核对；长期不用的用 orca host rm --host ssh:<target-id> 移除，需要时再连接。',
        points: pointsFor('infrastructure', infrastructureFindings, [DEDUCTION_IDS.remoteHosts])
      })
    }
    if (mcpIdle) {
      recommendations.push({
        id: DEDUCTION_IDS.mcpIdle,
        severity: 'medium',
        dimension: 'infrastructure',
        title: 'MCP 服务标记为默认启用，但没有应用到工作区',
        detail: `${idleMcpNames.length > 0 ? idleMcpNames.join('、') : `${idleMcp.length} 个 MCP 服务`} 被标记为“新工作区默认启用”，但启用工作区数为 0。`,
        action: '在目标工作区的 MCP 设置里实际启用，或关闭“新工作区默认启用”以减少配置漂移。',
        points: pointsFor('infrastructure', infrastructureFindings, [DEDUCTION_IDS.mcpIdle])
      })
    }
  }

  for (const recommendation of recommendations) {
    const findingIds = recommendationFindingIds(recommendation.id)
    const withoutFindings = dimensions.map((dimension) =>
      dimension.id === recommendation.dimension
        ? {
            ...dimension,
            score: scoreOf(
              dimension.findings.filter((finding) => !findingIds.includes(finding.id))
            )
          }
        : dimension
    )
    const simulated = overallScore(withoutFindings)
    recommendation.points =
      score === null || simulated === null ? null : Math.max(0, simulated - score)
  }

  recommendations.sort(
    (left, right) =>
      (right.points ?? -1) - (left.points ?? -1) ||
      SEVERITY_ORDER[left.severity] - SEVERITY_ORDER[right.severity]
  )

  function metricValue(
    source: (typeof coverage)[number]['id'],
    value: string
  ): string {
    const status = coverageById.get(source)?.status
    if (status === 'ok') return value
    if (status === 'partial') return `${value}（部分数据）`
    return '数据不可用'
  }

  const metrics: Metric[] = [
    {
      label: '工作区',
      value: metricValue('worktrees', `${worktrees.length} 个（非 main ${nonMain.length}）`)
    },
    {
      label: 'Agent 会话',
      value: metricValue(
        'agents',
        `${agents.length} 个（活跃 ${activeAgents.length} / 历史 ${historicalAgents.length}）`
      )
    },
    {
      label: '自动化',
      value: metricValue('automations', `${automations.length} 个（启用 ${enabledAutomations.length}）`)
    },
    {
      label: '仓库',
      value: metricValue(
        'repos',
        `${repos.length} 个（setup ${repos.filter((repo) => repo.setup.trim() !== '').length}）`
      )
    },
    {
      label: '远程主机',
      value: metricValue('hosts', `${connectedRemote.length}/${remoteHosts.length} 在线`)
    },
    {
      label: '插件 / MCP',
      value: `${metricValue('plugins', `${plugins.length} 个插件`)} / ${metricValue('mcp', `${mcp.length} 个 MCP`)}`
    },
    {
      label: '工作流画像',
      value: metricValue('artifacts', `${detectedWorkflows.length}/${workflowPatterns.length} 种已识别`)
    },
    {
      label: '技能票据',
      value: metricValue(
        'artifacts',
        `${features.length} 个特性 / ${featureIssues} 个票据（待派发 ${pendingReady}）`
      )
    }
  ]

  const warnings = [...snapshot.warnings]
  if (activeUnresolved.length > 0) {
    warnings.push(
      `${activeUnresolved.length} 个活跃 agent 会话无法匹配到工作区，工作区相关评分暂停。`
    )
  }
  if (!hasAnyUsage) warnings.push('没有读取到可评估的 Orca 使用数据。')

  return {
    schemaVersion: REPORT_SCHEMA_VERSION,
    generatedAt: now,
    score,
    grade,
    gradeLabel,
    confidence,
    headline,
    dimensions,
    workflows: workflowPatterns,
    recommendations: recommendations.slice(0, 12),
    wins: wins.slice(0, 6),
    metrics,
    warnings,
    coverage
  }
}
