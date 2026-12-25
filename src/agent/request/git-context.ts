// src/agent/request/git-context.ts
// turn-start git snapshot for model turns

import { existsSync } from 'node:fs'
import { basename, isAbsolute, relative, resolve } from 'node:path'
import type { OllamaMessage } from '../../types/inference.js'
import {
  runGitCommand,
  currentBranchLabel,
  shortStatusRows,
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
const GIT_CONTEXT_PREAMBLE = `${GIT_CONTEXT_PREAMBLE_LEAD} call git tools before staging, committing, switching branches, or pushing. Later turns repeat it only when it changes.`
// snapshot fields a budget-compacted snapshot keeps
const COMPACT_GIT_FIELDS = ['root', 'cwd', 'branch', 'operation', 'status']

interface StatusGroups
{
  conflicted: string[]
  staged: string[]
  unstaged: string[]
  untracked: string[]
}

async function gitOutput(
  cwd: string,
  args: string[],
  signal?: AbortSignal
): Promise<string | null>
{
  const result = await runGitCommand(args, cwd, { signal })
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

function formatBlock(label: string, value: string | null): string[]
{
  if (!value?.trim()) return [`- ${label}: none`]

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

async function upstreamSummary(
  cwd: string,
  signal?: AbortSignal
): Promise<string>
{
  const upstream = await gitOutput(
    cwd,
    ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'],
    signal
  )

  if (!upstream?.trim()) return 'none'

  const counts = await gitOutput(
    cwd,
    ['rev-list', '--left-right', '--count', 'HEAD...@{u}'],
    signal
  )
  const [ahead = '0', behind = '0'] = counts?.trim().split(/\s+/) ?? []

  return `${upstream.trim()} (${ahead} ahead, ${behind} behind)`
}

async function operationState(
  cwd: string,
  signal?: AbortSignal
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
    signal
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
        : await gitOutput(cwd, ['rev-parse', '--git-path', gitPath], signal)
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
  const root = await gitOutput(cwd, ['rev-parse', '--show-toplevel'], signal)
  if (!root?.trim()) return null

  // fan out independent reads so one snapshot uses a single wave of git spawns
  const [
    status,
    branch,
    upstream,
    operation,
    stagedStat,
    unstagedStat,
    recentCommits,
  ] = await Promise.all([
    runGitCommand(['status', '--porcelain=v1', '-uall', '-z'], cwd, { signal }),
    currentBranchLabel(cwd, signal),
    upstreamSummary(cwd, signal),
    operationState(cwd, signal),
    gitOutput(cwd, ['diff', '--staged', '--stat'], signal),
    gitOutput(cwd, ['diff', '--stat'], signal),
    gitOutput(
      cwd,
      ['log', '-n', String(MAX_RECENT_COMMITS), '--oneline'],
      signal
    ),
  ])
  signal?.throwIfAborted()

  const groups = status.error ? null : parseStatus(status.output)
  const dirtyCount = groups
    ? groups.conflicted.length +
      groups.staged.length +
      groups.unstaged.length +
      groups.untracked.length
    : 0
  const cwdFromRoot = relative(root, cwd) || '.'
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
    `- cwd: ${cwdFromRoot}`,
    `- branch: ${branch}`,
    `- upstream: ${upstream}`,
    `- operation: ${operation}`,
    statusLine,
    ...fileLines,
    ...formatBlock('staged diff stat', stagedStat),
    ...formatBlock('unstaged diff stat', unstagedStat),
    ...formatBlock('recent commits', recentCommits),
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
