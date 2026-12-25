// src/agent/request/git-context.ts
// turn-start git snapshot for model turns

import { existsSync } from 'node:fs'
import { basename, isAbsolute, resolve } from 'node:path'
import type { OllamaMessage } from '../../types/inference.js'
import {
  runGitCommand,
  currentBranchLabel,
  readOnlyConfigOverrides,
  shortStatusRows,
  type GitCommandOptions,
  type GitCommandResult,
} from '../../utils/git.js'
import { excerpt } from '../../utils/ellipsize.js'

const MAX_FILES_PER_SECTION = 12
const MAX_STAT_LINES = 12
const MAX_RECENT_COMMITS = 5
const MAX_CONTEXT_CHARS = 6000

export const GIT_CONTEXT_HEADING = '## Git Context'
// the compacted form keeps this lead so the "not a user message" line survives
const GIT_CONTEXT_PREAMBLE_LEAD =
  'Automatic Coral repository snapshot taken at turn start, not a user message;'
const GIT_CONTEXT_PREAMBLE = `${GIT_CONTEXT_PREAMBLE_LEAD} it is out of date once files or branches change. Later turns repeat it only when it changes.`
// snapshot fields a budget-compacted snapshot keeps
const COMPACT_GIT_FIELDS = ['root', 'cwd', 'branch', 'operation', 'status']

interface StatusGroups
{
  conflicted: string[]
  staged: string[]
  unstaged: string[]
  untracked: string[]
}

// one snapshot's reads share the cancel signal & one look at the git config
type SnapshotReads = Pick<GitCommandOptions, 'signal' | 'overrides'>

async function gitOutput(
  cwd: string,
  args: string[],
  reads: SnapshotReads
): Promise<string | null>
{
  const result = await runGitCommand(args, cwd, reads)
  if (result.error) return null
  return result.output
}

// both sides of an unmerged path set a letter, so neither column means staged
const UNMERGED_CODES = new Set(['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU'])

function parseStatus(output: string): StatusGroups
{
  const conflicted: string[] = []
  const staged: string[] = []
  const unstaged: string[] = []
  const untracked: string[] = []

  for (const line of shortStatusRows(output))
  {
    const code = line.slice(0, 2)
    const path = line.slice(3)

    if (code === '??')
    {
      untracked.push(path)
      continue
    }

    if (UNMERGED_CODES.has(code))
    {
      conflicted.push(path)
      continue
    }

    if (code[0] !== ' ') staged.push(path)
    if (code[1] !== ' ') unstaged.push(path)
  }

  return { conflicted, staged, unstaged, untracked }
}

function formatLimitedList(label: string, values: string[]): string[]
{
  if (values.length === 0) return [`- ${label}: none`]

  const suffix =
    values.length > MAX_FILES_PER_SECTION
      ? `, showing first ${MAX_FILES_PER_SECTION}`
      : ''
  const lines = [`- ${label}: ${values.length}${suffix}`]

  for (const value of values.slice(0, MAX_FILES_PER_SECTION))
  {
    lines.push(`  - ${value}`)
  }

  return lines
}

// null means the read failed, which is not the same as nothing to show
function formatBlock(label: string, value: string | null): string[]
{
  if (value === null) return [`- ${label}: unknown`]
  if (!value.trim()) return [`- ${label}: none`]

  const lines = value.trim().split('\n')
  const suffix =
    lines.length > MAX_STAT_LINES ? ` (showing first ${MAX_STAT_LINES})` : ''

  return [
    `- ${label}:${suffix}`,
    ...lines.slice(0, MAX_STAT_LINES).map((line) => `  ${line}`),
  ]
}

function summarizeGitError(error: string | undefined): string
{
  return excerpt(error ?? '', 180) || 'git command failed'
}

// a big untracked folder can overflow the full list, so retry w/ one row per
// untracked folder
async function readStatus(
  cwd: string,
  reads: SnapshotReads
): Promise<GitCommandResult>
{
  const args = ['status', '--porcelain=v1', '-z']
  const full = await runGitCommand([...args, '-uall'], cwd, reads)
  return full.overflowed
    ? runGitCommand([...args, '-unormal'], cwd, reads)
    : full
}

// git log fails before the first commit too; only then does HEAD name a branch
// that has no ref yet
async function recentCommits(
  cwd: string,
  reads: SnapshotReads
): Promise<string | null>
{
  const log = await gitOutput(
    cwd,
    ['log', '-n', String(MAX_RECENT_COMMITS), '--oneline'],
    reads
  )
  if (log !== null) return log
  const head = await gitOutput(cwd, ['symbolic-ref', '-q', 'HEAD'], reads)
  if (!head) return null
  const ref = await runGitCommand(['for-each-ref', head], cwd, reads)
  return ref.error || ref.warnings || ref.output ? null : ''
}

async function upstreamSummary(
  cwd: string,
  reads: SnapshotReads
): Promise<string>
{
  const upstream = await gitOutput(
    cwd,
    ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'],
    reads
  )

  if (!upstream?.trim()) return 'none'

  const counts = await gitOutput(
    cwd,
    ['rev-list', '--left-right', '--count', 'HEAD...@{u}'],
    reads
  )
  if (counts === null) return `${upstream.trim()} (ahead and behind unknown)`
  const [ahead = '0', behind = '0'] = counts.trim().split(/\s+/)

  return `${upstream.trim()} (${ahead} ahead, ${behind} behind)`
}

async function operationState(
  cwd: string,
  reads: SnapshotReads
): Promise<string>
{
  const checks: Array<[string, string]> = [
    ['MERGE_HEAD', 'merge'],
    ['CHERRY_PICK_HEAD', 'cherry-pick'],
    ['REVERT_HEAD', 'revert'],
    ['BISECT_LOG', 'bisect'],
    ['rebase-merge', 'rebase'],
    ['rebase-apply', 'rebase'],
  ]
  const batched = await gitOutput(
    cwd,
    [
      'rev-parse',
      '--path-format=absolute',
      ...checks.flatMap(([gitPath]) => ['--git-path', gitPath]),
    ],
    reads
  )
  const paths = batched?.split('\n')
  const batchResolved =
    paths?.length === checks.length &&
    paths.every(
      (path, index) => isAbsolute(path) && basename(path) === checks[index]![0]
    )

  // older git or newline-bearing paths need individually resolved markers
  const found = await Promise.all(
    checks.map(async ([gitPath, label], index) =>
    {
      const path = batchResolved
        ? paths[index]!
        : await gitOutput(cwd, ['rev-parse', '--git-path', gitPath], reads)
      return path && existsSync(resolve(cwd, path)) ? label : null
    })
  )

  const states = new Set(
    found.filter((label): label is string => label !== null)
  )

  return states.size > 0 ? [...states].join(', ') : 'none'
}

function truncateContext(content: string): string
{
  if (content.length <= MAX_CONTEXT_CHARS) return content

  const marker = '\n... (git context truncated)'
  return content.slice(0, MAX_CONTEXT_CHARS - marker.length) + marker
}

export async function buildGitContextMessage(
  cwd: string,
  signal?: AbortSignal
): Promise<OllamaMessage | null>
{
  signal?.throwIfAborted()
  const overrides = await readOnlyConfigOverrides(cwd, { signal })
  signal?.throwIfAborted()
  const reads: SnapshotReads = { signal, overrides }
  // git knows the folder by its real path, so cwd may be a link to it
  const place = await gitOutput(
    cwd,
    ['rev-parse', '--show-toplevel', '--show-prefix'],
    reads
  )
  if (!place?.trim()) return null
  // the prefix ends in '/' & is left out at the root
  const [, root, prefix = ''] = /^(.+?)(?:\n(.+)\/)?$/s.exec(place)!

  // fan out independent reads so one snapshot uses a single wave of git spawns
  const [
    status,
    branch,
    upstream,
    operation,
    stagedStat,
    unstagedStat,
    commits,
  ] = await Promise.all([
    readStatus(cwd, reads),
    currentBranchLabel(cwd, reads),
    upstreamSummary(cwd, reads),
    operationState(cwd, reads),
    gitOutput(cwd, ['diff', '--staged', '--stat'], reads),
    gitOutput(cwd, ['diff', '--stat'], reads),
    recentCommits(cwd, reads),
  ])
  signal?.throwIfAborted()

  const groups = status.error ? null : parseStatus(status.output)
  const dirtyCount = groups
    ? groups.conflicted.length +
      groups.staged.length +
      groups.unstaged.length +
      groups.untracked.length
    : 0
  const conflicts = groups?.conflicted.length ?? 0
  const statusLine = groups
    ? `- status: ${
        dirtyCount === 0 ? 'clean' : 'dirty'
      } (${conflicts > 0 ? `${conflicts} conflicted, ` : ''}${groups.staged.length} staged, ${groups.unstaged.length} unstaged, ${
        groups.untracked.length
      } untracked)`
    : `- status: unknown (${summarizeGitError(status.error)})`
  const fileLines = groups
    ? [
        ...(conflicts > 0
          ? formatLimitedList('conflicted files', groups.conflicted)
          : []),
        ...formatLimitedList('staged files', groups.staged),
        ...formatLimitedList('unstaged files', groups.unstaged),
        ...formatLimitedList('untracked files', groups.untracked),
      ]
    : [
        '- staged files: unknown',
        '- unstaged files: unknown',
        '- untracked files: unknown',
      ]

  const lines = [
    GIT_CONTEXT_HEADING,
    '',
    GIT_CONTEXT_PREAMBLE,
    '',
    `- root: ${root}`,
    `- cwd: ${prefix || '.'}`,
    `- branch: ${branch}`,
    `- upstream: ${upstream}`,
    `- operation: ${operation}`,
    statusLine,
    ...fileLines,
    ...formatBlock('staged diff stat', stagedStat),
    ...formatBlock('unstaged diff stat', unstagedStat),
    ...formatBlock('recent commits', commits),
  ]

  return {
    role: 'system',
    content: truncateContext(lines.join('\n')),
  }
}

// shrink a snapshot to its heading, preamble & identity fields to fit a
// tight request budget; null when nothing but the heading would remain
export function compactGitContext(gitContext: string): string | null
{
  const keep = (line: string): boolean =>
    line.startsWith(GIT_CONTEXT_HEADING) ||
    line.startsWith(GIT_CONTEXT_PREAMBLE_LEAD) ||
    COMPACT_GIT_FIELDS.some((field) => line.startsWith(`- ${field}:`))
  const lines = gitContext.split('\n').filter(keep)
  if (lines.length <= 1) return null
  return `${lines.join('\n')}\n- detail: omitted to fit request budget`
}
