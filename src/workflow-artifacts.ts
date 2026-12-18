// Reads workflow artifacts stored in local worktrees: `.scratch/<feature>/` (spec/issues
// pipelines) and `.pstack-review/` (independent review bundles). These are optional conventions,
// so a missing directory is normal and simply means the pattern isn't detected.
import { readFileSync, readdirSync, statSync } from 'node:fs'
import type {
  ReviewArtifact,
  ScratchFeature,
  WorkflowArtifacts,
  Worktree
} from './protocol'

export type IssueBucket = 'done' | 'ready-for-agent' | 'ready-for-human' | 'needs-triage' | 'other'

export type ArtifactFs = {
  isDirectory(path: string): boolean
  list(path: string): string[]
  read(path: string): string
}

const nodeFs: ArtifactFs = {
  isDirectory(path) {
    try {
      return statSync(path).isDirectory()
    } catch {
      return false
    }
  },
  list(path) {
    try {
      return readdirSync(path)
    } catch {
      return []
    }
  },
  read(path) {
    return readFileSync(path, 'utf8')
  }
}

function joinPath(base: string, ...parts: string[]): string {
  const separator = base.includes('\\') && !base.includes('/') ? '\\' : '/'
  const root = base.replace(/[\\/]+$/, '')
  return [root, ...parts].join(separator)
}

/** Maps the markdown Status line used by spec/ticket files to a work bucket. */
export function parseIssueStatus(content: string): IssueBucket {
  const match =
    /(?:^|\n)\s*(?:[-*]\s*)?(?:\*\*)?Status(?:\*\*)?\s*[:：]\s*(?:\*\*)?\s*([^\n*]+)/i.exec(
      content
    )
  const value = (match?.[1] ?? '').trim().toLowerCase()
  // Only the leading status token is current state. Notes such as
  // "ready-for-human (formerly ready-for-agent)" must not create an agent queue.
  const status = value.match(/^[a-z][a-z-]*/)?.[0] ?? ''
  if (status === '') return 'other'
  if (status === 'done' || status === 'completed') return 'done'
  if (status === 'ready-for-agent') return 'ready-for-agent'
  if (status === 'ready-for-human') return 'ready-for-human'
  if (status === 'needs-triage' || status === 'needs-info') return 'needs-triage'
  return 'other'
}

function countFiles(fs: ArtifactFs, dir: string, depth: number): number {
  let count = 0
  for (const name of fs.list(dir)) {
    const child = joinPath(dir, name)
    if (fs.isDirectory(child)) {
      if (depth > 0) count += countFiles(fs, child, depth - 1)
    } else {
      count += 1
    }
  }
  return count
}

function mergeFeature(target: ScratchFeature, next: ScratchFeature): void {
  // The same feature can exist in several worktrees of one repo. Merging by max per bucket
  // avoids counting a copied checkout twice while keeping the most complete status picture.
  target.done = Math.max(target.done, next.done)
  target.readyForAgent = Math.max(target.readyForAgent, next.readyForAgent)
  target.readyForHuman = Math.max(target.readyForHuman, next.readyForHuman)
  target.needsTriage = Math.max(target.needsTriage, next.needsTriage)
  target.other = Math.max(target.other, next.other)
}

function featureEntries(
  fs: ArtifactFs,
  repo: string,
  workspace: string,
  scratchDir: string
): { features: ScratchFeature[]; unreadable: number } {
  const features: ScratchFeature[] = []
  let unreadable = 0
  for (const name of fs.list(scratchDir)) {
    const featureDir = joinPath(scratchDir, name)
    if (!fs.isDirectory(featureDir)) continue
    const entries = fs.list(featureDir)
    const issuesDir = joinPath(featureDir, 'issues')
    const hasIssuesDir = fs.isDirectory(issuesDir)
    const hasMarker =
      hasIssuesDir || ['spec.md', 'map.md', 'delivery.md'].some((file) => entries.includes(file))
    if (!hasMarker) continue

    const feature: ScratchFeature = {
      repo,
      workspace,
      feature: name,
      done: 0,
      readyForAgent: 0,
      readyForHuman: 0,
      needsTriage: 0,
      other: 0
    }
    if (hasIssuesDir) {
      for (const file of fs.list(issuesDir)) {
        if (!file.toLowerCase().endsWith('.md')) continue
        let content: string
        try {
          content = fs.read(joinPath(issuesDir, file))
        } catch {
          unreadable += 1
          continue
        }
        const bucket = parseIssueStatus(content)
        if (bucket === 'done') feature.done += 1
        else if (bucket === 'ready-for-agent') feature.readyForAgent += 1
        else if (bucket === 'ready-for-human') feature.readyForHuman += 1
        else if (bucket === 'needs-triage') feature.needsTriage += 1
        else feature.other += 1
      }
    }
    features.push(feature)
  }
  return { features, unreadable }
}

function reviewArtifact(
  fs: ArtifactFs,
  repo: string,
  workspace: string,
  reviewDir: string
): ReviewArtifact {
  const entries = fs.list(reviewDir)
  return {
    repo,
    workspace,
    kind: 'pstack-review',
    files: countFiles(fs, reviewDir, 5),
    finalReport: entries.includes('final-report.md')
  }
}

/** Scans local worktrees for optional workflow artifacts. Unreadable paths are counted, not fatal. */
export function scanWorkflowArtifacts(
  worktrees: Worktree[],
  fs: ArtifactFs = nodeFs
): WorkflowArtifacts {
  const seenPaths = new Set<string>()
  const uniqueWorktrees: Worktree[] = []
  for (const worktree of worktrees) {
    if (!worktree.path) continue
    if (worktree.hostId && worktree.hostId !== 'local') continue
    const key = worktree.path.replace(/[\\/]+$/, '')
    if (seenPaths.has(key)) continue
    seenPaths.add(key)
    uniqueWorktrees.push(worktree)
  }

  const featuresByKey = new Map<string, ScratchFeature>()
  const reviews: ReviewArtifact[] = []
  let scannedWorkspaces = 0
  let unreadable = 0

  for (const worktree of uniqueWorktrees) {
    if (!fs.isDirectory(worktree.path)) continue
    scannedWorkspaces += 1
    const repo = worktree.repo || worktree.name
    const workspace = worktree.name || worktree.repo
    const repoIdentity = worktree.repoId || repo
    try {
      const scratchDir = joinPath(worktree.path, '.scratch')
      if (fs.isDirectory(scratchDir)) {
        const result = featureEntries(fs, repo, workspace, scratchDir)
        unreadable += result.unreadable
        for (const feature of result.features) {
          const key = `${repoIdentity}\u0000${feature.feature}`
          const existing = featuresByKey.get(key)
          if (existing) mergeFeature(existing, feature)
          else featuresByKey.set(key, feature)
        }
      }
      const reviewDir = joinPath(worktree.path, '.pstack-review')
      if (fs.isDirectory(reviewDir)) {
        reviews.push(reviewArtifact(fs, repo, workspace, reviewDir))
      }
    } catch {
      unreadable += 1
    }
  }

  const features = [...featuresByKey.values()].sort((left, right) =>
    `${left.repo}::${left.feature}`.localeCompare(`${right.repo}::${right.feature}`)
  )
  reviews.sort((left, right) => `${left.repo}::${left.workspace}`.localeCompare(`${right.repo}::${right.workspace}`))

  return { features, reviews, scannedWorkspaces, unreadable }
}
