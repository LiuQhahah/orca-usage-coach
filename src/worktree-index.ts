// Shared worktree lookup and recent-activity selection so the collector and analyzer agree on
// which repos are active and which worktree an agent session belongs to.
import type { AgentSession, RepoInfo, Worktree } from './protocol'

export const DAY = 24 * 60 * 60 * 1000
export const RECENT_DAYS = 14
export const STALE_DAYS = 7

export type WorktreeIndex = {
  byId: Map<string, Worktree[]>
  byName: Map<string, Worktree[]>
  byRepoName: Map<string, Worktree[]>
}

export type RepoRef = {
  id: string
  name: string
}

export function worktreeKey(worktree: Worktree): string {
  return `${worktree.hostId}\u0000${worktree.id}`
}

export function recentCutoff(now: number): number {
  return now - RECENT_DAYS * DAY
}

function push<T>(map: Map<string, T[]>, key: string, value: T): void {
  const list = map.get(key) ?? []
  list.push(value)
  map.set(key, list)
}

export function buildWorktreeIndex(worktrees: readonly Worktree[]): WorktreeIndex {
  const byId = new Map<string, Worktree[]>()
  const byName = new Map<string, Worktree[]>()
  const byRepoName = new Map<string, Worktree[]>()
  for (const worktree of worktrees) {
    push(byId, worktree.id, worktree)
    push(byName, worktree.name, worktree)
    push(byRepoName, `${worktree.repo}::${worktree.name}`, worktree)
  }
  return { byId, byName, byRepoName }
}

function hostCompatible(agent: AgentSession, worktree: Worktree): boolean {
  return !agent.hostId || !worktree.hostId || agent.hostId === worktree.hostId
}

// A session resolves by stable id/name only when the host-compatible candidates point to one
// workspace. Duplicate ids or names are ambiguous rather than silently picking a row.
export function resolveAgentWorktree(
  agent: AgentSession,
  index: WorktreeIndex
): Worktree | undefined {
  let candidates: Worktree[]
  if (agent.worktreeId) {
    candidates = index.byId.get(agent.worktreeId) ?? []
  } else if (agent.repo) {
    candidates = index.byRepoName.get(`${agent.repo}::${agent.workspace}`) ?? []
  } else {
    candidates = index.byName.get(agent.workspace) ?? []
  }
  const compatible = candidates.filter((worktree) => hostCompatible(agent, worktree))
  return compatible.length === 1 ? compatible[0] : undefined
}

export function isRecentAgent(agent: AgentSession, now: number): boolean {
  return agent.updatedAt > 0 && agent.updatedAt >= recentCutoff(now)
}

export function isRecentWorktree(worktree: Worktree, now: number): boolean {
  return worktree.lastActivityAt > 0 && worktree.lastActivityAt >= recentCutoff(now)
}

/** Repo identities for recent non-main Git worktrees and recent agents on Git worktrees. */
export function activeGitRepoRefs(
  worktrees: readonly Worktree[],
  agents: readonly AgentSession[],
  now: number
): RepoRef[] {
  const refs = new Map<string, RepoRef>()
  const add = (id: string, name: string): void => {
    if (!id && !name) return
    const key = id ? `id:${id}` : `name:${name}`
    if (!refs.has(key)) refs.set(key, { id, name })
  }
  for (const worktree of worktrees) {
    if (
      !worktree.isArchived &&
      !worktree.isMain &&
      worktree.kind === 'git' &&
      isRecentWorktree(worktree, now)
    ) {
      add(worktree.repoId, worktree.repo)
    }
  }
  const index = buildWorktreeIndex(worktrees)
  for (const agent of agents) {
    if (!isRecentAgent(agent, now)) continue
    const worktree = resolveAgentWorktree(agent, index)
    if (!worktree || worktree.isArchived || worktree.kind !== 'git') continue
    add(worktree.repoId, worktree.repo)
  }
  return [...refs.values()]
}

export function matchRepoInfo(
  ref: RepoRef,
  repos: readonly RepoInfo[]
): RepoInfo | undefined {
  if (ref.id) {
    const byId = repos.find((item) => item.id === ref.id)
    if (byId) return byId
    // A repo list with IDs must not fall back to a display name that may collide.
    if (repos.some((item) => item.id)) return undefined
  }
  if (!ref.name) return undefined
  return repos.find((item) => item.name === ref.name || item.path.endsWith(`/${ref.name}`))
}
