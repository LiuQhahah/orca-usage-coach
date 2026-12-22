// Reads the documented local repository configuration that `orca repo list` does not expose:
// `orca.yaml` setup/archive scripts and `worktree.sharedDirectories`, plus literal paths in
// `.worktreeinclude`. This is deliberately a small reader for those fields, not a YAML parser.
import { readFileSync } from 'node:fs'

export type RepoConfig = {
  setup: string
  archive: string
  sharedDirectories: string[]
  includePaths: string[]
}

export type RepoConfigReader = (repoPath: string) => RepoConfig | null

const EMPTY: RepoConfig = {
  setup: '',
  archive: '',
  sharedDirectories: [],
  includePaths: []
}

function indentOf(line: string): number {
  let width = 0
  while (width < line.length && (line[width] === ' ' || line[width] === '\t')) width += 1
  return width
}

function stripComment(raw: string): string {
  let quote: '"' | "'" | null = null
  for (let index = 0; index < raw.length; index += 1) {
    const char = raw[index]
    if (quote === "'") {
      if (char === "'" && raw[index + 1] === "'") index += 1
      else if (char === "'") quote = null
      continue
    }
    if (quote === '"') {
      if (char === '\\') index += 1
      else if (char === '"') quote = null
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      continue
    }
    if (char === '#' && (index === 0 || /\s/.test(raw[index - 1]))) {
      return raw.slice(0, index)
    }
  }
  return raw
}

function scalarValue(raw: string): string {
  const value = stripComment(raw).trim()
  if (value === '' || value === 'null' || value === '~') return ''
  if (value.startsWith("'") && value.endsWith("'") && value.length >= 2) {
    return value.slice(1, -1).replace(/''/g, "'").trim()
  }
  if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
    try {
      const parsed: unknown = JSON.parse(value)
      return typeof parsed === 'string' ? parsed.trim() : ''
    } catch {
      return value.slice(1, -1).trim()
    }
  }
  return value
}

function isBlockMarker(raw: string): boolean {
  const marker = stripComment(raw).trim()
  return /^[|>](?:[+-]?\d*|\d*[+-]?)$/.test(marker)
}

function inlineList(raw: string): string[] {
  const value = stripComment(raw).trim()
  if (!value.startsWith('[') || !value.endsWith(']')) return []
  const inner = value.slice(1, -1).trim()
  if (inner === '') return []
  return inner
    .split(',')
    .map((item) => scalarValue(item))
    .filter((item) => item !== '')
}

function readBlock(lines: string[], start: number, parentIndent: number): { lines: string[]; next: number } {
  const block: string[] = []
  let next = start
  while (next < lines.length) {
    const line = lines[next]
    if (line.trim() !== '' && indentOf(line) <= parentIndent) break
    block.push(line)
    next += 1
  }
  return { lines: block, next }
}

function parseScripts(
  lines: string[],
  start: number,
  parentIndent: number,
  target: { setup: string; archive: string }
): number {
  let index = start
  let childIndent = -1
  while (index < lines.length) {
    const child = lines[index]
    if (child.trim() === '' || child.trimStart().startsWith('#')) {
      index += 1
      continue
    }
    const indent = indentOf(child)
    if (indent <= parentIndent) break
    if (childIndent === -1) childIndent = indent
    if (indent !== childIndent) {
      index += 1
      continue
    }
    const match = /^(setup|archive|"setup"|"archive"|'setup'|'archive')\s*:(.*)$/.exec(
      child.trimStart()
    )
    if (!match) {
      index += 1
      continue
    }
    const key = match[1].replace(/['"]/g, '') as 'setup' | 'archive'
    const rawValue = match[2]
    if (isBlockMarker(rawValue)) {
      const block = readBlock(lines, index + 1, childIndent)
      const nonBlank = block.lines.filter((item) => item.trim() !== '')
      const trimIndent =
        nonBlank.length > 0 ? Math.min(...nonBlank.map((item) => indentOf(item))) : 0
      const script = block.lines
        .map((item) => (item.trim() === '' ? '' : item.slice(trimIndent).replace(/\s+$/, '')))
        .join('\n')
        .trim()
      if (script !== '') target[key] = script
      index = block.next
      continue
    }
    const script = scalarValue(rawValue)
    if (script !== '') target[key] = script
    index += 1
  }
  return index
}

function collectListItems(
  lines: string[],
  start: number,
  parentIndent: number
): { values: string[]; next: number } {
  const values: string[] = []
  let index = start
  while (index < lines.length) {
    const line = lines[index]
    const trimmed = line.trimStart()
    if (trimmed === '' || trimmed.startsWith('#')) {
      index += 1
      continue
    }
    if (indentOf(line) <= parentIndent) break
    if (!trimmed.startsWith('-')) break
    const value = scalarValue(trimmed.slice(1))
    if (value !== '') values.push(value)
    index += 1
  }
  return { values, next: index }
}

/** Reads `orca.yaml` fields Orca documents for worktree setup and asset reuse. */
export function parseOrcaYamlConfig(content: string): Omit<RepoConfig, 'includePaths'> {
  const lines = content.replace(/\r\n?/g, '\n').split('\n')
  const config = { setup: '', archive: '', sharedDirectories: [] as string[] }
  let index = 0
  while (index < lines.length) {
    const line = lines[index]
    if (indentOf(line) !== 0) {
      index += 1
      continue
    }
    if (/^\s*scripts\s*:\s*(?:#.*)?$/.test(line)) {
      index = parseScripts(lines, index + 1, 0, config)
      continue
    }
    if (/^\s*worktree\s*:\s*(?:#.*)?$/.test(line)) {
      let childIndent = -1
      index += 1
      while (index < lines.length) {
        const child = lines[index]
        if (child.trim() === '' || child.trimStart().startsWith('#')) {
          index += 1
          continue
        }
        const indent = indentOf(child)
        if (indent === 0) break
        if (childIndent === -1) childIndent = indent
        if (indent !== childIndent) {
          index += 1
          continue
        }
        const match = /^(?:sharedDirectories|"sharedDirectories"|'sharedDirectories')\s*:(.*)$/.exec(
          child.trimStart()
        )
        if (!match) {
          index += 1
          continue
        }
        const raw = match[1]
        if (stripComment(raw).trim().startsWith('[')) {
          config.sharedDirectories.push(...inlineList(raw))
          index += 1
          continue
        }
        const parsed = collectListItems(lines, index + 1, childIndent)
        config.sharedDirectories.push(...parsed.values)
        index = parsed.next
      }
      continue
    }
    index += 1
  }
  return {
    setup: config.setup,
    archive: config.archive,
    sharedDirectories: config.sharedDirectories
  }
}

/** Reads literal paths from `.worktreeinclude`; globs and negations are not supported by Orca. */
export function parseWorktreeInclude(content: string): string[] {
  const seen = new Set<string>()
  const paths: string[] = []
  for (const rawLine of content.replace(/\r\n?/g, '\n').split('\n')) {
    const trimmed = rawLine.trim()
    if (trimmed === '' || trimmed.startsWith('#')) continue
    if (trimmed.startsWith('!') || /[*?]/.test(trimmed)) continue
    const normalized = trimmed
      .replace(/\\/g, '/')
      .replace(/^\.\//, '')
      .replace(/\/+$/, '')
    if (normalized === '' || normalized.startsWith('/')) continue
    const segments = normalized.split('/')
    if (segments.some((segment) => segment === '' || segment === '.' || segment === '..' || segment === '.git')) {
      continue
    }
    if (!seen.has(normalized)) {
      seen.add(normalized)
      paths.push(normalized)
    }
  }
  return paths
}

function readText(path: string): string | null {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return null
  }
}

/** Reads `<repoPath>/orca.yaml` and `<repoPath>/.worktreeinclude`; missing files are absent. */
export function readRepoConfig(repoPath: string): RepoConfig | null {
  if (repoPath.trim() === '') return null
  const base = repoPath.replace(/[\\/]+$/, '')
  const prefix = base === '' ? repoPath : `${base}/`
  const yaml = readText(`${prefix}orca.yaml`)
  const include = readText(`${prefix}.worktreeinclude`)
  if (yaml === null && include === null) return null
  const parsed = yaml === null ? { ...EMPTY, sharedDirectories: [] } : parseOrcaYamlConfig(yaml)
  return {
    setup: parsed.setup,
    archive: parsed.archive,
    sharedDirectories: parsed.sharedDirectories,
    includePaths: include === null ? [] : parseWorktreeInclude(include)
  }
}
