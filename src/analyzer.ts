// Pure scoring and advice. No Orca APIs here: src/collector.ts gathers a snapshot and this file
// turns it into a score, evidence and concrete next actions.
import type {
  Dimension,
  Metric,
  Recommendation,
  UsageReport,
  UsageSnapshot,
  Worktree
} from './protocol'

const DAY = 24 * 60 * 60 * 1000
const SEVERITY_ORDER: Record<Recommendation['severity'], number> = {
  critical: 0,
  high: 1,
  medium: 2,
  low: 3
}

function clamp(value: number): number {
  return Math.max(0, Math.min(100, Math.round(value)))
}

function percent(part: number, total: number): number {
  return total > 0 ? part / total : 0
}

function unique<T>(values: Iterable<T>): T[] {
  return [...new Set(values)]
}

function workspaceKey(repo: string | null | undefined, name: string): string {
  return `${repo ?? ''}::${name}`
}

function isFailed(run: { status: string; error: string }): boolean {
  return run.error.trim() !== '' || /fail|error|timeout/i.test(run.status)
}

function runError(run: { number: number; status: string; error: string }): string {
  return `#${run.number} ${run.error.trim() || run.status}`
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

  // Resolve agent sessions to worktrees by repo + display name, then by name alone for folders.
  const byName = new Map<string, Worktree[]>()
  const byRepoName = new Map<string, Worktree>()
  for (const worktree of worktrees) {
    const list = byName.get(worktree.name) ?? []
    list.push(worktree)
    byName.set(worktree.name, list)
    byRepoName.set(`${worktree.repo}::${worktree.name}`, worktree)
  }
  function resolveWorktree(agent: (typeof agents)[number]): Worktree | undefined {
    if (agent.repo) {
      const exact = byRepoName.get(`${agent.repo}::${agent.workspace}`)
      if (exact) return exact
    }
    const candidates = byName.get(agent.workspace) ?? []
    if (agent.repo) return candidates.find((worktree) => worktree.repo === agent.repo)
    return candidates[0]
  }

  const sessionsByWorktree = new Map<string, typeof agents>()
  const mainAgentSessions = agents.filter((agent) => resolveWorktree(agent)?.isMain === true)
  const mainAgentWorkspaces = unique(mainAgentSessions.map((agent) => agent.workspace))
  const agentWorkspaces = unique(
    agents.map((agent) => workspaceKey(agent.repo, agent.workspace))
  )
  const usedAgentTypes = unique(agents.map((agent) => agent.agent).filter(Boolean))
  for (const agent of agents) {
    const worktree = resolveWorktree(agent)
    if (!worktree) continue
    const list = sessionsByWorktree.get(worktree.id) ?? []
    list.push(agent)
    sessionsByWorktree.set(worktree.id, list)
  }

  const duplicateGroups = agentWorkspaces
    .map((key) => {
      const group = agents.filter((agent) => workspaceKey(agent.repo, agent.workspace) === key)
      return {
        key,
        workspace: group[0]?.workspace ?? key,
        count: group.length,
        working: group.filter((agent) => agent.state === 'working').length
      }
    })
    .filter((group) => group.count > 1)
  const duplicateWorkingGroups = duplicateGroups.filter((group) => group.working > 1)
  const waitingAgents = agents.filter((agent) => agent.state === 'waiting')
  const blockedAgents = agents.filter((agent) => agent.state === 'blocked')
  const workingAgents = agents.filter((agent) => agent.state === 'working')

  const nonMain = worktrees.filter((worktree) => !worktree.isMain)
  const nonMainGit = nonMain.filter((worktree) => worktree.kind === 'git')
  const folderWorkspaces = worktrees.filter((worktree) => worktree.kind === 'folder-workspace')
  const archived = worktrees.filter((worktree) => worktree.isArchived)
  const commented = worktrees.filter((worktree) => worktree.comment.trim() !== '')
  const unread = worktrees.filter((worktree) => worktree.unread)
  const liveTerminals = worktrees.reduce((sum, worktree) => sum + worktree.liveTerminals, 0)
  const activeWorktrees = worktrees.filter((worktree) =>
    ['active', 'working', 'permission'].includes(worktree.status)
  )
  const nonMainWithAgents = nonMain.filter(
    (worktree) => (sessionsByWorktree.get(worktree.id) ?? []).length > 0
  )
  const nonMainNoAgents = nonMain.filter(
    (worktree) => (sessionsByWorktree.get(worktree.id) ?? []).length === 0
  )
  const stale = nonMainNoAgents.filter(
    (worktree) => worktree.lastActivityAt > 0 && worktree.lastActivityAt < now - 7 * DAY
  )
  const inactiveNonMain = nonMainNoAgents.filter(
    (worktree) => worktree.status === 'inactive' || worktree.liveTerminals === 0
  )
  const inProgressNoAgents = nonMainNoAgents.filter(
    (worktree) => worktree.workspaceStatus === 'in-progress'
  )
  const nonMainAgentSessions = agents.filter((agent) => {
    const worktree = resolveWorktree(agent)
    return worktree !== undefined && !worktree.isMain
  })

  const enabledAutomations = automations.filter((automation) => automation.enabled)
  const failedRuns = enabledAutomations.flatMap((automation) =>
    automation.runs.filter((run) => isFailed(run))
  )
  const failingEnabled = enabledAutomations.filter((automation) =>
    automation.runs.some((run) => isFailed(run))
  )

  const remoteHosts = hosts.filter((host) => host.kind !== 'local')
  const connectedRemote = remoteHosts.filter((host) => host.connected)

  // Only repos the person is actually touching matter for setup/archive coverage.
  const relevantRepos = new Set<string>()
  for (const worktree of nonMainGit) if (worktree.repo) relevantRepos.add(worktree.repo)
  for (const agent of agents) if (agent.repo) relevantRepos.add(agent.repo)
  for (const worktree of nonMain) if (worktree.repo && worktree.kind === 'git') relevantRepos.add(worktree.repo)
  const relevant = unique(relevantRepos)
  const setupRelevant = relevant.filter((repo) => {
    const match = repos.find((item) => item.name === repo || item.path.endsWith(`/${repo}`))
    return match?.setup.trim() !== ''
  }).length
  const archiveRelevant = relevant.filter((repo) => {
    const match = repos.find((item) => item.name === repo || item.path.endsWith(`/${repo}`))
    return match?.archive.trim() !== ''
  }).length

  const mcpEnabledWorkspaces = mcp.reduce(
    (sum, server) => sum + server.enabledWorkspaceCount,
    0
  )
  const mcpIdle = mcp.length > 0 && mcpEnabledWorkspaces === 0
  const externalPlugins = plugins.filter((plugin) => !plugin.official && !plugin.bundled)
  const installed = snapshot.installedAgents.filter(Boolean)

  // ---- Dimension scores -----------------------------------------------------------------

  let workspaceScore = 100
  const mainAgentRatio = percent(mainAgentSessions.length, agents.length)
  workspaceScore -= Math.min(25, mainAgentRatio * 50)
  if (nonMainGit.length === 0 && agents.length > 0) workspaceScore -= 20
  workspaceScore -= Math.min(
    25,
    duplicateGroups.reduce((sum, group) => sum + (group.working > 0 ? 12 : 6), 0)
  )
  if (nonMain.length > 0 && commented.length === 0) workspaceScore -= 5
  if (nonMainNoAgents.length > 0) {
    workspaceScore -= Math.min(10, percent(inProgressNoAgents.length, nonMainNoAgents.length) * 10)
  }

  let agentScore = 100
  if (agents.length === 0) {
    agentScore = 45
  } else {
    agentScore -= Math.min(40, blockedAgents.length * 20)
    agentScore -= Math.min(15, waitingAgents.length * 5)
    agentScore -= Math.min(
      30,
      duplicateWorkingGroups.length * 15 +
        duplicateGroups.filter((group) => group.working === 0).length * 5
    )
    if (nonMainAgentSessions.length === 0) agentScore -= 25
    if (usedAgentTypes.length === 1) agentScore -= 5
    const surplus = liveTerminals - agents.length
    if (surplus > Math.max(4, agents.length)) agentScore -= 10
  }

  let automationScore = 100
  if (enabledAutomations.length === 0) {
    automationScore = automations.length > 0 ? 55 : 45
  } else {
    const failures = failedRuns.length
    automationScore -= Math.min(35, failures * 15)
    if (failures > 0) automationScore -= 15
    if (failures >= 2) automationScore -= 10
  }

  let infrastructureScore = 100
  if (relevant.length >= 2) {
    const setupRatio = percent(setupRelevant, relevant.length)
    if (setupRatio < 0.5) infrastructureScore -= Math.min(20, (0.5 - setupRatio) * 40)
  }
  if (relevant.length >= 2 && archiveRelevant === 0) infrastructureScore -= 5
  if (remoteHosts.length > 0 && connectedRemote.length === 0) infrastructureScore -= 10
  if (mcpIdle) infrastructureScore -= 10
  if (plugins.length === 0) infrastructureScore -= 10
  if (hosts.length > 0 && remoteHosts.length > 8 && connectedRemote.length === 0) {
    infrastructureScore -= 5
  }

  let hygieneScore = 100
  if (nonMainNoAgents.length > 0) {
    hygieneScore -= Math.min(20, percent(stale.length, nonMainNoAgents.length) * 20)
    hygieneScore -= Math.min(20, percent(inactiveNonMain.length, nonMainNoAgents.length) * 20)
    hygieneScore -= Math.min(10, percent(inProgressNoAgents.length, nonMainNoAgents.length) * 10)
  }
  if (nonMain.length > 0 && commented.length === 0) hygieneScore -= 10
  if (agents.length > 0 && unread.length > 3) hygieneScore -= 5
  const terminalSurplus = liveTerminals - agents.length
  if (terminalSurplus > 2 * Math.max(1, agents.length)) hygieneScore -= 10

  const dimensions: Dimension[] = [
    {
      id: 'workspace',
      label: '工作区隔离',
      score: clamp(workspaceScore),
      weight: 25,
      summary: `非 main 工作区 ${nonMain.length} 个；${mainAgentSessions.length} 个 agent 会话落在 main；${duplicateGroups.length} 个工作区有并行会话。`
    },
    {
      id: 'agents',
      label: 'Agent 协作',
      score: clamp(agentScore),
      weight: 20,
      summary: `${agents.length} 个会话，${workingAgents.length} 个工作中 / ${waitingAgents.length} 个等待中 / ${blockedAgents.length} 个阻塞；使用 ${usedAgentTypes.length} 种 agent。`
    },
    {
      id: 'automations',
      label: '自动化可靠性',
      score: clamp(automationScore),
      weight: 20,
      summary: `${enabledAutomations.length} 个启用 / ${automations.length} 个配置；最近运行失败 ${failedRuns.length} 次。`
    },
    {
      id: 'infrastructure',
      label: '配置与集成',
      score: clamp(infrastructureScore),
      weight: 15,
      summary: `常用仓库 setup 覆盖 ${setupRelevant}/${relevant.length}；远程主机在线 ${connectedRemote.length}/${remoteHosts.length}；MCP 启用工作区 ${mcpEnabledWorkspaces}。`
    },
    {
      id: 'hygiene',
      label: '日常整理',
      score: clamp(hygieneScore),
      weight: 20,
      summary: `7 天无活动且无 agent 的非 main 工作区 ${stale.length} 个；有评论的工作区 ${commented.length}/${worktrees.length}；未归档 ${worktrees.length - archived.length} 个。`
    }
  ]

  const score = Math.round(
    dimensions.reduce((sum, dimension) => sum + dimension.score * dimension.weight, 0) / 100
  )
  const grade = score >= 85 ? 'A' : score >= 70 ? 'B' : score >= 55 ? 'C' : 'D'
  const gradeLabel =
    grade === 'A' ? '优秀' : grade === 'B' ? '良好' : grade === 'C' ? '及格' : '待改进'
  const lowest = [...dimensions].sort((left, right) => left.score - right.score)[0]
  const headline =
    score >= 85
      ? 'Orca 使用成熟度很高，保持当前的节奏。'
      : score >= 70
        ? `基础良好，优先改进「${lowest.label}」。`
        : score >= 55
          ? `已经用出了多 agent 的价值，但「${lowest.label}」在明显拉低分数。`
          : `先把基础流程跑通，重点看「${lowest.label}」。`

  const wins: string[] = []
  if (nonMainGit.length >= 2) {
    wins.push(`已用 ${nonMainGit.length} 个非 main worktree 隔离并行任务`)
  }
  if (agents.length >= 5 && activeWorktrees.length >= 3) {
    wins.push(`已形成多 agent 工作流：${agents.length} 个会话覆盖 ${agentWorkspaces.length} 个工作区`)
  }
  if (usedAgentTypes.length >= 2) {
    wins.push(`同时在使用 ${usedAgentTypes.join('、')} 等 ${usedAgentTypes.length} 种 agent`)
  }
  if (enabledAutomations.length >= 1) {
    wins.push(`已启用 ${enabledAutomations.length} 个定时自动化，具备例行任务基础`)
  }
  if (externalPlugins.length >= 1) {
    wins.push(`安装了 ${externalPlugins.length} 个扩展插件，正在扩展 Orca 工作流`)
  }
  if (mcp.length >= 1) {
    wins.push(`已接入 ${mcp.length} 个 MCP 服务`)
  }
  if (folderWorkspaces.length >= 3) {
    wins.push(`用 ${folderWorkspaces.length} 个 folder workspace 管理非 Git 工作流`)
  }

  const recommendations: Recommendation[] = []

  for (const automation of failingEnabled) {
    const failed = automation.runs.filter((run) => isFailed(run))
    const missing = automation.agentId && automation.runs.some((run) =>
      run.output.toLowerCase().includes(`command not found: ${automation.agentId.toLowerCase()}`)
    )
    recommendations.push({
      id: `automation-failing-${automation.id}`,
      severity: failed.length >= 2 ? 'critical' : 'high',
      dimension: 'automations',
      title: `修复已启用自动化「${automation.name}」的失败`,
      detail: `自动化「${automation.name}」已启用，但最近有 ${failed.length} 次失败（${failed
        .slice(0, 2)
        .map((run) => runError(run))
        .join('；')}）。${missing ? `日志显示当前环境找不到 ${automation.agentId} 命令。` : ''}`,
      action: `确认 ${automation.agentId || '目标 agent'} 的 CLI 已安装并在 PATH 中；或在 Orca 里把该自动化的 agent 改为已安装的 dsh/pi，再执行 orca automations run ${automation.id} 手动验证。`
    })
  }

  if (waitingAgents.length > 0) {
    recommendations.push({
      id: 'agent-waiting',
      severity: 'medium',
      dimension: 'agents',
      title: '处理等待中的 agent 会话',
      detail: `${waitingAgents.map((agent) => `${agent.workspace}（${agent.agent}）`).join('、')} 处于 waiting，通常是在等你确认或输入。`,
      action: '打开对应工作区回复或确认，或结束该会话，避免它继续占用并发位。'
    })
  }

  if (duplicateGroups.length > 0) {
    const first = duplicateGroups[0]
    recommendations.push({
      id: 'duplicate-agents',
      severity: duplicateWorkingGroups.length > 0 ? 'high' : 'medium',
      dimension: 'workspace',
      title: '同一工作区内有并行 agent 会话',
      detail: `${duplicateGroups.map((group) => `${group.workspace}×${group.count}`).join('、')} 共享同一个文件系统；同时写入时改动可能互相覆盖。`,
      action: '把任务拆到独立 worktree，或只保留一个写者，其余会话改为只读审查。'
    })
  }

  if (mainAgentSessions.length > 0) {
    recommendations.push({
      id: 'main-worktree-agents',
      severity: 'high',
      dimension: 'workspace',
      title: '不要让 agent 直接改 main worktree',
      detail: `${mainAgentWorkspaces.join('、')} 的 ${mainAgentSessions.length} 个会话运行在 main worktree 上，未提交改动容易混入主分支。`,
      action: '在 Orca 侧边栏为仓库新建子 worktree，或执行 orca worktree create --repo <repo> --name <name> 后把会话移过去。'
    })
  }

  if (enabledAutomations.length === 0) {
    recommendations.push({
      id: 'automation-none',
      severity: automations.length > 0 ? 'medium' : 'low',
      dimension: 'automations',
      title: '把重复性的巡检交给 Orca 自动化',
      detail:
        automations.length > 0
          ? `配置了 ${automations.length} 个自动化，但目前都没有启用。`
          : '还没有配置任何定时自动化。',
      action: '用一个每日/每周自动化承接状态巡检或依赖更新，先在已有工作区里跑通再扩大范围。'
    })
  }

  if (nonMainNoAgents.length > 0 && inProgressNoAgents.length > 0) {
    recommendations.push({
      id: 'status-hygiene',
      severity: 'medium',
      dimension: 'hygiene',
      title: '工作区状态和评论没有跟上进度',
      detail: `${inProgressNoAgents.length}/${nonMainNoAgents.length} 个没有活动 agent 的非 main 工作区仍是 in-progress；全部 ${worktrees.length} 个工作区里只有 ${commented.length} 个写了评论。`,
      action: '用 orca worktree set --worktree <selector> --workspace-status completed --comment "交接说明" 更新，或直接在侧边栏改状态/写评论。'
    })
  }

  if (inactiveNonMain.length >= 3) {
    recommendations.push({
      id: 'workspace-cleanup',
      severity: 'medium',
      dimension: 'hygiene',
      title: '清理已结束但仍留在列表里的工作区',
      detail: `${inactiveNonMain.length} 个非 main 工作区没有活动 agent，且处于 inactive 或没有 live terminal。`,
      action: '确认改动已提交/推送后，用 orca worktree rm --worktree <selector> 移除；需要跑清理脚本时加 --run-hooks。'
    })
  }

  if (stale.length > 0) {
    recommendations.push({
      id: 'stale-workspaces',
      severity: 'low',
      dimension: 'hygiene',
      title: '有工作区超过 7 天没有活动',
      detail: `${stale.length} 个非 main 工作区无 agent 且 7 天没有活动（如 ${stale
        .slice(0, 3)
        .map((worktree) => worktree.name)
        .join('、')}）。`,
      action: '确认是否还需要，不需要就归档/移除以降低侧边栏噪音。'
    })
  }

  if (relevant.length >= 2 && setupRelevant < relevant.length) {
    recommendations.push({
      id: 'repo-setup-hooks',
      severity: setupRelevant === 0 ? 'high' : 'medium',
      dimension: 'infrastructure',
      title: '为常用仓库补上 setup/archive hook',
      detail: `当前会用到的 ${relevant.length} 个仓库中，只有 ${setupRelevant} 个配置了 setup，${archiveRelevant} 个配置了 archive。新 worktree 需要手动装依赖/初始化。`,
      action: '在常用仓库的 orca.yaml 里配置 setup 与 archive 脚本，让新建/回收工作区自动完成初始化与清理。'
    })
  }

  if (remoteHosts.length > 0 && connectedRemote.length === 0) {
    recommendations.push({
      id: 'remote-hosts',
      severity: remoteHosts.length > 8 ? 'low' : 'medium',
      dimension: 'infrastructure',
      title: '审视一批未连接的远程主机',
      detail: `配置了 ${remoteHosts.length} 个 SSH host，但当前 0 个处于连接状态。`,
      action: '用 orca host list --json 核对；长期不用的用 orca host rm <name> 移除，需要时再连接。'
    })
  }

  if (mcpIdle) {
    recommendations.push({
      id: 'mcp-idle',
      severity: 'medium',
      dimension: 'infrastructure',
      title: 'MCP 服务配置了但没有应用到任何工作区',
      detail: `${mcp.length} 个 MCP 服务被标记为“新工作区默认启用”，但启用工作区数为 0。`,
      action: '在目标工作区的 MCP 设置里实际启用，或关闭“新工作区默认启用”以减少配置漂移。'
    })
  }

  if (usedAgentTypes.length === 1 && installed.length >= 3) {
    recommendations.push({
      id: 'agent-diversity',
      severity: 'low',
      dimension: 'agents',
      title: '多 agent 生态基本没用到',
      detail: `已安装 ${installed.length} 个 agent，但会话只使用了 ${usedAgentTypes[0]}。`,
      action: '按任务选择 agent：快速改动、代码审查、长链路探索可以分别试用不同 agent，减少单模型盲点。'
    })
  }

  recommendations.sort(
    (left, right) => SEVERITY_ORDER[left.severity] - SEVERITY_ORDER[right.severity]
  )

  const metrics: Metric[] = [
    {
      label: '工作区',
      value: `${worktrees.length} 个（非 main ${nonMain.length}）`
    },
    {
      label: 'Agent 会话',
      value: `${agents.length} 个（工作中 ${workingAgents.length} / 等待 ${waitingAgents.length}）`
    },
    {
      label: '自动化',
      value: `${automations.length} 个（启用 ${enabledAutomations.length}，失败 ${failedRuns.length}）`
    },
    {
      label: '仓库',
      value: `${repos.length} 个（setup ${repos.filter((repo) => repo.setup.trim() !== '').length}）`
    },
    {
      label: '远程主机',
      value: `${connectedRemote.length}/${remoteHosts.length} 在线`
    },
    {
      label: '插件 / MCP',
      value: `${plugins.length} 个插件 / ${mcp.length} 个 MCP`
    }
  ]

  return {
    generatedAt: now,
    score,
    grade,
    gradeLabel,
    headline,
    dimensions,
    recommendations: recommendations.slice(0, 10),
    wins: wins.slice(0, 4),
    metrics,
    warnings: snapshot.warnings
  }
}
