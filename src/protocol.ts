// The panel <-> worker contract and the data types shared by the collector, analyzer and UI.
export type Severity = 'critical' | 'high' | 'medium' | 'low'

export type DimensionId = 'workspace' | 'agents' | 'automations' | 'infrastructure' | 'hygiene'

export type Confidence = 'complete' | 'partial' | 'insufficient'

export const DEDUCTION_IDS = {
  mainWorktreeAgents: 'main-worktree-agents',
  noNonMainWorktrees: 'no-non-main-worktrees',
  duplicateAgents: 'duplicate-agents',
  noActiveAgents: 'no-active-agents',
  blockedAgents: 'blocked-agents',
  waitingAgents: 'waiting-agents',
  automationNone: 'automation-none',
  repoSetup: 'repo-setup',
  repoArchive: 'repo-archive',
  remoteHosts: 'remote-hosts',
  mcpIdle: 'mcp-idle',
  staleHygiene: 'stale-hygiene',
  inactiveHygiene: 'inactive-hygiene',
  inProgressHygiene: 'in-progress-hygiene',
  commentsMissing: 'comments-missing',
  unreadWorktrees: 'unread-worktrees',
  terminalSurplus: 'terminal-surplus'
} as const

export type DeductionId =
  | (typeof DEDUCTION_IDS)[keyof typeof DEDUCTION_IDS]
  | `automation-failure-${string}`

export type Deduction = {
  id: DeductionId
  label: string
  points: number
}

export type Dimension = {
  id: DimensionId
  label: string
  score: number | null
  weight: number
  summary: string
  findings: Deduction[]
}

export type SourceId =
  | 'worktrees'
  | 'agents'
  | 'automations'
  | 'automation-runs'
  | 'repos'
  | 'hosts'
  | 'plugins'
  | 'mcp'

export type SourceCoverage = {
  id: SourceId
  label: string
  status: 'ok' | 'partial' | 'failed'
  detail: string
}

export type Recommendation = {
  id: string
  severity: Severity
  dimension: DimensionId
  title: string
  detail: string
  action: string
  /** Estimated overall points recovered by resolving this recommendation; null when no total score exists. */
  points: number | null
}

export type Metric = {
  label: string
  value: string
}

export type UsageReport = {
  schemaVersion: number
  generatedAt: number
  score: number | null
  grade: 'A' | 'B' | 'C' | 'D' | 'NA'
  gradeLabel: string
  confidence: Confidence
  headline: string
  dimensions: Dimension[]
  recommendations: Recommendation[]
  wins: string[]
  metrics: Metric[]
  warnings: string[]
  coverage: SourceCoverage[]
}

export const REPORT_SCHEMA_VERSION = 3

// ---- Raw data collected from the Orca CLI ------------------------------------------------

export type Worktree = {
  id: string
  repoId: string
  repo: string
  hostId: string
  name: string
  path: string
  kind: string
  branch: string
  status: string
  workspaceStatus: string
  isMain: boolean
  isArchived: boolean
  comment: string
  unread: boolean
  liveTerminals: number
  agentCount: number
  createdAt: number
  lastActivityAt: number
}

export type AgentSession = {
  id: string
  agent: string
  kind: string
  state: string
  title: string
  workspace: string
  repo: string
  hostId: string
  worktreeId: string
  updatedAt: number
}

export type AutomationRun = {
  number: number
  status: string
  error: string
  errorCode: string
  output: string
  createdAt: number
}

export type Automation = {
  id: string
  name: string
  agentId: string
  enabled: boolean
  workspaceMode: string
  workspace: string
  rrule: string
  lastRunAt: number
  runsAvailable: boolean
  runs: AutomationRun[]
}

export type RepoInfo = {
  id: string
  name: string
  path: string
  kind: string
  setup: string
  archive: string
  visibility: string
}

export type HostInfo = {
  name: string
  kind: string
  connected: boolean
}

export type PluginInfo = {
  key: string
  name: string
  version: string
  status: string
  isDev: boolean
  official: boolean
  bundled: boolean
  capabilities: number
}

export type McpInfo = {
  name: string
  enabledForNewWorkspaces: boolean
  enabledWorkspaceCount: number
}

export type UsageSnapshot = {
  generatedAt: number
  worktrees: Worktree[]
  agents: AgentSession[]
  automations: Automation[]
  repos: RepoInfo[]
  hosts: HostInfo[]
  plugins: PluginInfo[]
  mcp: McpInfo[]
  coverage: SourceCoverage[]
  warnings: string[]
}

export {}

declare module 'orca' {
  interface PluginRequests {
    /** Returns the last stored report, computing one on first use. */
    'usage.get': { output: UsageReport }
    /** Re-reads the Orca CLI and recomputes the report. */
    'usage.refresh': { output: UsageReport }
  }
  interface PluginPanelEvents {
    'usage.changed': { report: UsageReport }
  }
}
