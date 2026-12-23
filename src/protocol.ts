// The panel <-> worker contract and the data types shared by the collector, analyzer and UI.
export type Severity = 'critical' | 'high' | 'medium' | 'low'

export type DimensionId = 'isolation' | 'supervision' | 'delivery' | 'setup' | 'hygiene'

export type RecommendationDimension = DimensionId | 'optional'

export type Confidence = 'complete' | 'partial' | 'insufficient'

export type CriterionStatus = 'met' | 'partial' | 'unmet' | 'not-applicable'

export type DocLink = {
  title: string
  url: string
}

export type Criterion = {
  id: string
  label: string
  status: CriterionStatus
  /** Dimension-local points earned out of `points`. */
  earned: number
  /** Dimension-local points available when the criterion applies. */
  points: number
  evidence: string
  doc: DocLink
}

export type Dimension = {
  id: DimensionId
  label: string
  score: number | null
  weight: number
  summary: string
  docs: DocLink[]
  criteria: Criterion[]
}

export type OptionalCapabilityId =
  | 'automations'
  | 'mcp'
  | 'bots'
  | 'orchestration'
  | 'remote'
  | 'plugins'

export type OptionalCapabilityStatus = 'configured' | 'none' | 'unknown'

export type OptionalCapability = {
  id: OptionalCapabilityId
  label: string
  status: OptionalCapabilityStatus
  summary: string
  warning: string
  doc: DocLink
}

export type SourceId =
  | 'worktrees'
  | 'agents'
  | 'agent-hooks'
  | 'automations'
  | 'automation-runs'
  | 'repos'
  | 'hosts'
  | 'plugins'
  | 'mcp'
  | 'bots'
  | 'orchestration'
  | 'orchestration-mail'

export type SourceCoverage = {
  id: SourceId
  label: string
  status: 'ok' | 'partial' | 'failed'
  detail: string
}

export type Recommendation = {
  id: string
  severity: Severity
  dimension: RecommendationDimension
  title: string
  detail: string
  action: string
  /** Estimated overall points recovered; 0 for optional advice; null when the total score is withheld. */
  points: number | null
  doc: DocLink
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
  optionalCapabilities: OptionalCapability[]
  recommendations: Recommendation[]
  wins: string[]
  metrics: Metric[]
  warnings: string[]
  coverage: SourceCoverage[]
}

export const REPORT_SCHEMA_VERSION = 3

// ---- Raw data collected from the Orca CLI ------------------------------------------------

export type WorktreeLinkKind =
  | 'pr'
  | 'issue'
  | 'linear'
  | 'jira'
  | 'gitlab-mr'
  | 'gitlab-issue'
  | 'item'

export type WorktreeLink = {
  kind: WorktreeLinkKind
  label: string
  state: string
}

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
  links: WorktreeLink[]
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

export type AgentHookStatus = {
  agent: string
  state: string
  managedHooksPresent: boolean
}

export type AgentHooksInfo = {
  enabled: boolean
  statuses: AgentHookStatus[]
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
  sharedDirectoryCount: number
  includePathCount: number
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

export type BotInfo = {
  id: string
  name: string
  agent: string
  paused: boolean
  specialty: string
  chatCount: number
}

export type OrchestrationTask = {
  id: string
  title: string
  status: string
  result: string
}

export type DecisionGate = {
  id: string
  question: string
  status: string
}

export type OrchestrationRun = {
  id: string
  objective: string
  legacy: boolean
  tasks: OrchestrationTask[]
  gates: DecisionGate[]
}

export type OrchestrationMessage = {
  id: string
  type: string
  from: string
  to: string
  subject: string
}

export type OrchestrationInfo = {
  runs: OrchestrationRun[]
  messages: OrchestrationMessage[]
}

export type UsageSnapshot = {
  generatedAt: number
  worktrees: Worktree[]
  agents: AgentSession[]
  agentHooks: AgentHooksInfo
  automations: Automation[]
  repos: RepoInfo[]
  hosts: HostInfo[]
  plugins: PluginInfo[]
  mcp: McpInfo[]
  bots: BotInfo[]
  orchestration: OrchestrationInfo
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
