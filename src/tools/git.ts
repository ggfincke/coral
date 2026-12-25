// src/tools/git.ts
// git status, diff, and log tools plus approval-gated add, commit, switch, and push

import type { Tool, ToolExecutionContext, ToolResult } from './tool.js'
import { getCwd } from '../cwd.js'
import { checkWorkspacePath } from '../shared/workspace-path.js'
import { ellipsize } from '../utils/ellipsize.js'
import { tryParseJson } from '../utils/json.js'
import {
  currentBranchLabel,
  displayPath,
  readGitConfig,
  repoPrefix,
  runGitCommand,
  shortStatusRows,
  type GitCommandOptions,
  type GitCommandResult,
  type GitConfigEntry,
} from '../utils/git.js'
import { flattenUntrustedText } from '../utils/untrusted-text.js'

// reject model-supplied refs that look like options because git could treat
// '--output=<path>' as an arbitrary file target
function isUnsafeRef(ref: string): boolean
{
  return ref.startsWith('-')
}

// pathspecs stay inside the workspace unless the path was approved; magic such
// as ':(top)' or ':/' would widen a pathspec past the launched directory
async function checkPathspec(
  path: string,
  cwd: string,
  context?: ToolExecutionContext
): Promise<string | undefined>
{
  if (path.startsWith(':'))
  {
    return `Pathspec magic is not supported: ${path}`
  }
  const allowed = await checkWorkspacePath(
    cwd,
    path,
    context?.allowOutsideWorkspace === true
  )
  return allowed.ok ? undefined : allowed.error
}

// refspec syntax that turns a branch push into a force (+), delete or rename
// (:), or a revision expression (^, ~, @{)
const UNSAFE_PUSH_BRANCH = /[+:^~]|@\{/

// a push target is HEAD or a branch name git accepts unchanged, so shorthand
// such as '@{-1}' that git expands is rejected
async function isPlainBranchName(
  branch: string,
  cwd: string,
  signal?: AbortSignal
): Promise<boolean>
{
  if (branch === 'HEAD') return true
  const check = await runGitCommand(
    ['check-ref-format', '--branch', branch],
    cwd,
    { signal, namesOnly: true }
  )
  return !check.error && check.output.trim() === branch
}

async function configuredRemotes(
  cwd: string,
  signal?: AbortSignal
): Promise<string[]>
{
  const remotes = await runGitCommand(['remote'], cwd, {
    signal,
    namesOnly: true,
  })
  return remotes.error
    ? []
    : remotes.output.split('\n').map((name) => name.trim())
}

// a push refspec led by '+' forces & one led by ':' deletes
const FORCING_REFSPEC = /^\s*[+:]/

// 'remote.<name>.<variable>' without its ends
function remoteOf(entry: GitConfigEntry): string
{
  return entry.key.slice('remote.'.length, entry.key.lastIndexOf('.'))
}

interface PushConfig
{
  // remotes a plain push would force or delete on, by mirror or refspec
  forcing: Set<string>
  // every other setting that picks the pushed branch or its target
  entries: GitConfigEntry[]
}

const PUSH_CONFIG =
  '^(push\\.default|remote\\.pushdefault|remote\\..*\\.push|branch\\..*\\.(remote|pushremote|merge))$'

// read directly, since the read-only wrapper refuses some harmless repos; a
// push whose settings cannot be read must not run
async function readPushConfig(
  cwd: string,
  signal?: AbortSignal
): Promise<PushConfig | { error: string }>
{
  const [mirrors, settings] = await Promise.all([
    readGitConfig('^remote\\..*\\.mirror$', cwd, {
      typeArgs: ['--type=bool'],
      signal,
    }),
    readGitConfig(PUSH_CONFIG, cwd, { signal }),
  ])
  signal?.throwIfAborted()
  if ('error' in mirrors) return mirrors
  if ('error' in settings) return settings
  const forcing = [
    ...mirrors.entries.filter(({ value }) => value === 'true'),
    ...settings.entries.filter(
      ({ key, value }) =>
        /^remote\..*\.push$/.test(key) && FORCING_REFSPEC.test(value)
    ),
  ]
  return {
    forcing: new Set(forcing.map(remoteOf)),
    entries: settings.entries,
  }
}

// remotes that make a push refuse; w/o a remote git picks the default one, so
// any forcing remote counts
function forcingRemotes({ forcing }: PushConfig, remote: unknown): string[]
{
  return [...forcing].filter((name) => !remote || name === remote)
}

// git uses the last value of a setting that holds one
function lastValue(
  entries: readonly GitConfigEntry[],
  key: string
): string | undefined
{
  return entries.findLast((entry) => entry.key === key)?.value
}

// 'matching' would push every branch both sides have, not the current one
function oneBranchPush(entries: readonly GitConfigEntry[]): string[]
{
  return lastValue(entries, 'push.default') === 'matching'
    ? ['push.default=simple']
    : []
}

// the full ref a push names on both sides, so push.default & remote.*.push
// cannot send it to another branch; a branch wins over a tag of the same name
async function pushRef(
  branch: string,
  cwd: string,
  signal?: AbortSignal
): Promise<string | undefined>
{
  const lookups =
    branch === 'HEAD'
      ? [['symbolic-ref', '-q', 'HEAD']]
      : [`refs/heads/${branch}`, `refs/tags/${branch}`, branch].map((name) => [
          'rev-parse',
          '--verify',
          '-q',
          '--symbolic-full-name',
          name,
        ])
  for (const args of lookups)
  {
    const result = await runGitCommand(args, cwd, { signal, namesOnly: true })
    const ref = result.error ? '' : result.output.trim()
    if (/^refs\/(heads|tags)\//.test(ref)) return ref
  }
  return undefined
}

// the remote git picks for a push: the branch's push remote, the default push
// remote, the upstream's remote, the only remote there is, then 'origin'
async function pushRemotes(
  entries: readonly GitConfigEntry[],
  branch: string,
  cwd: string
): Promise<{ push: string; upstream: string }>
{
  let upstream = lastValue(entries, `branch.${branch}.remote`)
  if (!upstream)
  {
    const names = await configuredRemotes(cwd)
    upstream = names.length === 1 && names[0] ? names[0] : 'origin'
  }
  const push =
    lastValue(entries, `branch.${branch}.pushremote`) ??
    lastValue(entries, 'remote.pushdefault') ??
    upstream
  return { push, upstream }
}

// where a push lands, for the approval prompt; undefined when the arguments
// already say it. git itself still picks the target or refuses, so this
// follows its rules: refspecs first, then push.default
export async function describePush(
  args: Record<string, unknown>,
  cwd: string
): Promise<string | undefined>
{
  if (args.branch && args.branch !== 'HEAD') return undefined
  const config = await readPushConfig(cwd)
  if ('error' in config)
  {
    return `The push settings cannot be read, so this push will be refused: ${flattenUntrustedText(config.error)}`
  }
  const { entries } = config
  if (forcingRemotes(config, args.remote).length > 0)
  {
    return 'A push remote is set to mirror, force, or delete, so this push will be refused'
  }
  const ref = await pushRef('HEAD', cwd)
  const current = ref?.replace('refs/heads/', '') ?? ''
  const remotes = await pushRemotes(entries, current, cwd)
  const remote = args.remote ? String(args.remote) : remotes.push

  const refspecs = entries
    .filter(({ key }) => key === `remote.${remote}.push`)
    .map(({ value }) => value)
  if (!args.branch && refspecs.length > 0)
  {
    return flattenUntrustedText(
      `Pushes to ${remote} what its push setting selects (source:target): ${refspecs.join(', ')}`
    )
  }
  if (!current) return 'No branch is checked out, so this push will be refused'

  const mode = args.branch ? undefined : lastValue(entries, 'push.default')
  const upstream = lastValue(entries, `branch.${current}.merge`)
  const target =
    (mode === 'upstream' || mode === 'tracking') &&
    upstream &&
    remote === remotes.upstream
      ? upstream.replace('refs/heads/', '')
      : current
  return flattenUntrustedText(`Pushes ${current} to ${target} on ${remote}`)
}

// approved mutations run hooks (lint-staged, tsc, test suites) that can take
// minutes; they cannot be cancelled once started, so this is their only limit
const HOOK_GIT_TIMEOUT_MS = 5 * 60_000

// run a git command, applying a display placeholder when output is empty
async function runGit(
  args: string[],
  cwd: string,
  placeholder = '(no output)',
  options?: GitCommandOptions
): Promise<ToolResult>
{
  const result = await runGitCommand(args, cwd, options)
  if (result.error) return result
  return { output: result.output || placeholder }
}

// short status w/ names git_add accepts as they are
async function shortStatus(
  cwd: string,
  signal?: AbortSignal
): Promise<GitCommandResult>
{
  const [status, prefix] = await Promise.all([
    runGitCommand(['status', '--short', '-z'], cwd, { signal }),
    repoPrefix(cwd, signal),
  ])
  if (status.error) return status
  return { output: shortStatusRows(status.output, prefix).join('\n') }
}

export const gitStatusTool: Tool = {
  name: 'git_status',
  description:
    'Show the working tree status (staged, unstaged, & untracked files).',
  subagentSafe: true,
  parallelSafe: true,
  display: { label: 'Git Status', summarize: () => '' },
  parameters: {
    type: 'object',
    properties: {
      short: {
        type: 'boolean',
        description: 'Use short format output (default true)',
      },
    },
  },
  async execute(args, context?: ToolExecutionContext): Promise<ToolResult>
  {
    const short = (args.short as boolean) ?? true
    const cwd = context?.cwd ?? getCwd()
    const signal = context?.signal
    if (!short) return runGit(['status'], cwd, '(no output)', { signal })
    const status = await shortStatus(cwd, signal)
    if (status.error) return status
    return { output: status.output || '(no output)' }
  },
}

export const gitDiffTool: Tool = {
  name: 'git_diff',
  description:
    'Show changes between commits, staging area, & working tree. On a large ' +
    'working tree, pass stat:true first for a per-file summary, then diff a ' +
    'specific path for detail.',
  subagentSafe: true,
  parallelSafe: true,
  display: {
    label: 'Git Diff',
    summarize: (args) =>
      [args.ref, args.path].filter(Boolean).map(String).join(' '),
  },
  parameters: {
    type: 'object',
    properties: {
      staged: {
        type: 'boolean',
        description: 'Show staged (cached) changes instead of unstaged',
      },
      stat: {
        type: 'boolean',
        description:
          'Show a per-file summary (--stat) instead of the full diff body',
      },
      ref: {
        type: 'string',
        description:
          'Git ref or range to diff against (e.g., "HEAD~1", "main..HEAD")',
      },
      path: {
        type: 'string',
        description: 'Limit diff to a specific file or directory path',
      },
    },
  },
  async execute(args, context?: ToolExecutionContext): Promise<ToolResult>
  {
    const staged = args.staged as boolean | undefined
    const stat = args.stat as boolean | undefined
    const ref = args.ref as string | undefined
    const path = args.path as string | undefined

    if (ref && isUnsafeRef(ref))
    {
      return { output: '', error: `Invalid ref: ${ref}` }
    }

    const cwd = context?.cwd ?? getCwd()
    const pathError = path ? await checkPathspec(path, cwd, context) : undefined
    if (pathError) return { output: '', error: pathError }

    // w/o a usable repo git diff compares its two arguments as plain files,
    // which would read any path passed as a ref
    const repo = await runGitCommand(['rev-parse', '--git-dir'], cwd, {
      signal: context?.signal,
    })
    if (repo.error) return { output: '', error: repo.error }

    const flags = ['diff']
    if (stat) flags.push('--stat')
    if (staged) flags.push('--staged')
    // '--' after the ref keeps git from reading it as a pathspec instead
    if (ref) flags.push(ref)
    flags.push('--')
    if (path) flags.push(path)

    // git diff can exit 1 with valid output in some configs, so trust stdout
    return runGit(flags, cwd, '(no output)', {
      allowStdoutOnError: true,
      signal: context?.signal,
    })
  },
}

export const gitLogTool: Tool = {
  name: 'git_log',
  description: 'Show recent commit history.',
  subagentSafe: true,
  parallelSafe: true,
  display: {
    label: 'Git Log',
    summarize: (args) =>
      [args.ref, args.path].filter(Boolean).map(String).join(' '),
  },
  parameters: {
    type: 'object',
    properties: {
      count: {
        type: 'number',
        description: 'Number of commits to show (default 10)',
      },
      oneline: {
        type: 'boolean',
        description: 'Use one-line format (default true)',
      },
      ref: {
        type: 'string',
        description: 'Branch, tag, or ref to show log for',
      },
      path: {
        type: 'string',
        description: 'Limit log to commits affecting this file or directory',
      },
    },
  },
  async execute(args, context?: ToolExecutionContext): Promise<ToolResult>
  {
    const count = (args.count as number) ?? 10
    const oneline = (args.oneline as boolean) ?? true
    const ref = args.ref as string | undefined
    const path = args.path as string | undefined

    if (ref && isUnsafeRef(ref))
    {
      return { output: '', error: `Invalid ref: ${ref}` }
    }

    const cwd = context?.cwd ?? getCwd()
    const pathError = path ? await checkPathspec(path, cwd, context) : undefined
    if (pathError) return { output: '', error: pathError }

    const flags = ['log', `-n`, String(count)]
    if (oneline)
    {
      flags.push('--oneline')
    }
    else
    {
      flags.push('--pretty=format:%h %s (%an, %ar)')
    }

    // '--' after the ref keeps git from reading it as a pathspec instead
    if (ref) flags.push(ref)
    flags.push('--')
    if (path) flags.push(path)

    return runGit(flags, cwd, '(no output)', {
      signal: context?.signal,
    })
  },
}

// rows & warning text kept in a git_add report
const MAX_STAGED_ROWS = 40
const MAX_ADD_WARNING_CHARS = 1_000

// every index entry that differs from HEAD, keyed by repo-root path whatever
// the diff.* settings say; '--raw' works during a conflict & before the first
// commit, where write-tree fails
async function stagedEntries(
  cwd: string
): Promise<{ entries: Map<string, string> } | { error: string }>
{
  const result = await runGitCommand(
    [
      'diff',
      '--cached',
      '--raw',
      '--no-abbrev',
      '--no-renames',
      '--no-relative',
      '--ignore-submodules=none',
      '-z',
    ],
    cwd,
    { maxBuffer: 16 * 1024 * 1024 }
  )
  if (result.error) return { error: result.error }
  const fields = result.output.split('\0')
  const entries = new Map<string, string>()
  for (let index = 0; index + 1 < fields.length; index += 2)
  {
    entries.set(fields[index + 1]!, fields[index]!)
  }
  return { entries }
}

// what one add changed in the index, a line per path
function stagedRows(
  before: Map<string, string>,
  after: Map<string, string>,
  prefix: string
): string[]
{
  const staged = [...after]
    .filter(([path, entry]) => before.get(path) !== entry)
    .map(
      ([path, entry]) =>
        `${entry.slice(entry.lastIndexOf(' ') + 1)} ${displayPath(path, prefix)}`
    )
  const reset = [...before.keys()]
    .filter((path) => !after.has(path))
    .map((path) => `= ${displayPath(path, prefix)} (matches HEAD again)`)
  return [...staged, ...reset]
}

// run one git add & say what it changed, also when git fails after staging
// part of the request
async function addAndReport(args: string[], cwd: string): Promise<ToolResult>
{
  const [before, prefix] = await Promise.all([
    stagedEntries(cwd),
    repoPrefix(cwd),
  ])
  const result = await runGitCommand(['add', ...args], cwd, {
    literalPaths: true,
  })
  const after = await stagedEntries(cwd)

  const lines: string[] = []
  const unread = 'error' in before ? before : 'error' in after ? after : null
  if (unread)
  {
    if (!result.error) lines.push('git add finished')
    lines.push(`The staged files could not be listed: ${unread.error}`)
  }
  else if (!('error' in before) && !('error' in after))
  {
    const rows = stagedRows(before.entries, after.entries, prefix)
    if (rows.length > 0)
    {
      lines.push(`Staged ${rows.length} path(s):`)
      lines.push(...rows.slice(0, MAX_STAGED_ROWS))
    }
    if (rows.length > MAX_STAGED_ROWS)
      lines.push(`... ${rows.length - MAX_STAGED_ROWS} more`)
    if (rows.length === 0 && !result.error)
      lines.push('Nothing new was staged (unchanged, empty, or ignored)')
  }
  if (result.warnings)
    lines.push(ellipsize(result.warnings, MAX_ADD_WARNING_CHARS))
  const output = lines.join('\n')
  return result.error ? { output, error: result.error } : { output }
}

// approval-gated write tool — stages files for the next commit
export const gitAddTool: Tool = {
  name: 'git_add',
  description:
    'Stage files for commit. Pass specific paths, or all:true to stage every ' +
    'change in the workspace (tracked & untracked).',
  display: {
    label: 'Git Add',
    // read all & paths the way validateToolArgs coerces them, so a
    // JSON-string array still shows every path that will be staged
    summarize: (args) =>
    {
      if (args.all === true || args.all === 'true') return 'all'
      const paths =
        typeof args.paths === 'string' ? tryParseJson(args.paths) : args.paths
      if (Array.isArray(paths)) return paths.map(String).join(', ')
      return typeof args.paths === 'string' ? args.paths : ''
    },
  },
  parameters: {
    type: 'object',
    properties: {
      paths: {
        type: 'array',
        items: { type: 'string' },
        description:
          'File or directory paths to stage; wildcards are not expanded',
      },
      all: {
        type: 'boolean',
        description:
          'Stage all changes in the workspace instead of specific paths',
      },
    },
  },
  async execute(args, context?: ToolExecutionContext): Promise<ToolResult>
  {
    const cwd = context?.cwd ?? getCwd()
    const all = args.all as boolean | undefined
    const paths = args.paths as string[] | undefined

    // '.' keeps a workspace inside a larger repo from staging its siblings
    if (all) return addAndReport(['-A', '--', '.'], cwd)

    if (!paths || paths.length === 0)
    {
      return { output: '', error: 'git_add requires paths or all:true' }
    }

    // reject option-like paths so the explicit '--' separator stays authoritative
    const unsafe = paths.find(isUnsafeRef)
    if (unsafe)
    {
      return { output: '', error: `Invalid path: ${unsafe}` }
    }
    for (const path of paths)
    {
      const pathError = await checkPathspec(path, cwd, context)
      if (pathError) return { output: '', error: pathError }
    }

    return addAndReport(['--', ...paths], cwd)
  },
}

// approval-gated write tool — commits staged changes
export const gitCommitTool: Tool = {
  name: 'git_commit',
  description:
    'Create a commit from staged changes with the given message. Stage files ' +
    'with git_add first.',
  display: {
    label: 'Git Commit',
    summarize: (args) => String(args.message ?? ''),
  },
  parameters: {
    type: 'object',
    properties: {
      message: {
        type: 'string',
        description: 'Commit message',
      },
    },
    required: ['message'],
  },
  async execute(args, context?: ToolExecutionContext): Promise<ToolResult>
  {
    const message = (args.message as string | undefined)?.trim()
    if (!message)
    {
      return { output: '', error: 'git_commit requires a non-empty message' }
    }

    return runGit(
      ['commit', '-m', message],
      context?.cwd ?? getCwd(),
      '(commit created)',
      { timeout: HOOK_GIT_TIMEOUT_MS }
    )
  },
}

// approval-gated write tool — switches or creates branches
export const gitSwitchTool: Tool = {
  name: 'git_switch',
  description:
    'Switch branches. Pass create:true to create a new branch from HEAD, or ' +
    'with startPoint to create from a specific ref.',
  display: {
    label: 'Git Switch',
    summarize: (args) =>
    {
      const parts = [
        args.create ? '-c' : '',
        String(args.branch ?? ''),
        args.startPoint ? String(args.startPoint) : '',
      ].filter(Boolean)
      return parts.join(' ')
    },
  },
  parameters: {
    type: 'object',
    properties: {
      branch: {
        type: 'string',
        description: 'Branch name to switch to or create',
      },
      create: {
        type: 'boolean',
        description: 'Create the branch before switching (default false)',
      },
      startPoint: {
        type: 'string',
        description: 'Optional start ref when create:true',
      },
    },
    required: ['branch'],
  },
  async execute(args, context?: ToolExecutionContext): Promise<ToolResult>
  {
    const branch = (args.branch as string | undefined)?.trim()
    const create = (args.create as boolean | undefined) ?? false
    const startPoint = (args.startPoint as string | undefined)?.trim()

    if (!branch)
    {
      return { output: '', error: 'git_switch requires a branch' }
    }
    if (isUnsafeRef(branch))
    {
      return { output: '', error: `Invalid branch: ${branch}` }
    }
    if (startPoint && isUnsafeRef(startPoint))
    {
      return { output: '', error: `Invalid startPoint: ${startPoint}` }
    }
    if (startPoint && !create)
    {
      return { output: '', error: 'git_switch startPoint requires create:true' }
    }

    const cwd = context?.cwd ?? getCwd()

    if (create)
    {
      const branchCheck = await runGitCommand(
        ['check-ref-format', '--branch', branch],
        cwd,
        { signal: context?.signal }
      )
      if (branchCheck.error)
      {
        return { output: '', error: `Invalid branch: ${branch}` }
      }
    }

    const flags = ['switch']
    if (create) flags.push('-c')
    flags.push(branch)
    if (startPoint) flags.push(startPoint)

    // once started, a mutation and its report finish so success is never shown as a cancellation
    const switched = await runGitCommand(flags, cwd, {
      timeout: HOOK_GIT_TIMEOUT_MS,
    })
    if (switched.error) return switched

    const currentBranch = await currentBranchLabel(cwd)
    const status = await shortStatus(cwd)
    const statusBlock =
      !status.error && status.output.trim()
        ? `Status:\n${status.output}`
        : 'Status: clean'

    return {
      output: [`Current branch: ${currentBranch}`, statusBlock].join('\n'),
    }
  },
}

// approval-gated write tool — pushes commits to a remote
export const gitPushTool: Tool = {
  name: 'git_push',
  description:
    'Push committed changes to a remote. With no args, pushes the current ' +
    'branch to its upstream. For a branch with no upstream yet, pass remote, ' +
    'branch, & setUpstream:true.',
  display: {
    label: 'Git Push',
    summarize: (args) =>
      [args.remote, args.branch].filter(Boolean).map(String).join(' '),
  },
  parameters: {
    type: 'object',
    properties: {
      remote: {
        type: 'string',
        description:
          'Remote name (e.g. origin) — defaults to the branch upstream',
      },
      branch: {
        type: 'string',
        description: 'Branch to push — requires remote',
      },
      setUpstream: {
        type: 'boolean',
        description:
          'Set the upstream tracking ref (-u); requires remote & branch',
      },
    },
  },
  async execute(args, context?: ToolExecutionContext): Promise<ToolResult>
  {
    const remote = args.remote as string | undefined
    const branch = args.branch as string | undefined
    const setUpstream = args.setUpstream as boolean | undefined

    if (remote && isUnsafeRef(remote))
    {
      return { output: '', error: `Invalid remote: ${remote}` }
    }
    if (branch && (isUnsafeRef(branch) || UNSAFE_PUSH_BRANCH.test(branch)))
    {
      return { output: '', error: `Invalid branch: ${branch}` }
    }
    if (branch && !remote)
    {
      return { output: '', error: 'git_push branch requires a remote' }
    }
    if (setUpstream && (!remote || !branch))
    {
      return {
        output: '',
        error: 'git_push setUpstream requires remote & branch',
      }
    }

    const cwd = context?.cwd ?? getCwd()
    // a push remote must be one already configured, never a URL or local path
    if (
      remote &&
      !(await configuredRemotes(cwd, context?.signal)).includes(remote)
    )
    {
      return { output: '', error: `Unknown remote: ${remote}` }
    }
    if (branch && !(await isPlainBranchName(branch, cwd, context?.signal)))
    {
      return { output: '', error: `Invalid branch: ${branch}` }
    }
    const config = await readPushConfig(cwd, context?.signal)
    if ('error' in config)
    {
      return {
        output: '',
        error: `Could not check the push settings, so nothing was pushed: ${config.error}`,
      }
    }
    const forcing = forcingRemotes(config, remote)
    if (forcing.length > 0)
    {
      return {
        output: '',
        error: `Refusing to push to a mirror remote or one whose push refspec forces or deletes: ${forcing.join(', ')}`,
      }
    }

    // --porcelain writes the push result to stdout; the human-readable summary
    // goes to stderr, which runGit drops on success
    const flags = ['push', '--porcelain']
    if (setUpstream) flags.push('-u')
    if (remote) flags.push(remote)
    if (branch)
    {
      const ref = await pushRef(branch, cwd, context?.signal)
      if (!ref)
      {
        return {
          output: '',
          error:
            branch === 'HEAD'
              ? 'No branch is checked out; pass a branch name'
              : `No local branch or tag named ${branch}`,
        }
      }
      flags.push(`${ref}:${ref}`)
    }

    // pushes hit the network & run pre-push hooks
    return runGit(flags, cwd, '(pushed)', {
      config: branch ? [] : oneBranchPush(config.entries),
      timeout: HOOK_GIT_TIMEOUT_MS,
    })
  },
}
