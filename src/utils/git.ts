// src/utils/git.ts
// shared git command execution helpers

import { posix } from 'node:path'
import { toErrorMessage } from './errors.js'
import {
  childProcessEnv,
  DEFAULT_CHILD_PROCESS_MAX_BUFFER,
  execFileCommand,
  formatProcessError,
  runProcessGroup,
  type ChildProcessFailure,
  type ChildProcessOptions,
  type ChildProcessResult,
} from './process.js'

export interface GitCommandResult
{
  output: string
  error?: string
  // what git wrote to stderr on a run that succeeded, such as warnings
  warnings?: string
  // set w/ error when the output passed maxBuffer
  overflowed?: boolean
}

export interface GitCommandOptions
{
  // extra '-c' settings; args must start w/ the subcommand, so they go here
  config?: readonly string[]
  // read pathspecs as plain names, so '[id]' & '*' match only themselves
  literalPaths?: boolean
  // for a read of names or settings, which runs no hook or filter: skip the
  // overrides, so it also works in a repo whose filters cannot be disabled
  namesOnly?: boolean
  // overrides already read for this folder, so a group of reads asks git once
  overrides?: ReadOnlyOverrides
  timeout?: number
  maxBuffer?: number
  signal?: AbortSignal
  // treat a non-zero exit with stdout as success because git diff can exit 1 with
  // valid output; any other exit, a timeout, or a buffer overflow still fails
  // so a cut diff is never returned as complete
  allowStdoutOnError?: boolean
}

// '-c' settings that switch off the configured hooks & filters, or why a
// read must not run
export type ReadOnlyOverrides = { args: string[] } | { error: string }

const DEFAULT_GIT_TIMEOUT = 10_000

// total bytes the generated '-c' overrides may add to a read's argv; far below
// the per-arg & total exec limits, so a huge config fails here, not at spawn
const MAX_CONFIG_OVERRIDE_BYTES = 64 * 1024

// hook events a read or a task checkout can fire (index refresh, checkout,
// ref update); config-defined hooks ignore core.hooksPath
const READ_HOOK_EVENTS = [
  'post-index-change',
  'post-checkout',
  'reference-transaction',
]

// core.fsmonitor names a command git runs on any index refresh, so every
// call disables it, mutating ones included
const NO_FSMONITOR = ['-c', 'core.fsmonitor=false']

// a tracked or written folder laid out like a git dir would otherwise be
// taken for the repo & supply its own config
const NO_EMBEDDED_REPO = ['-c', 'safe.bareRepository=explicit']

// print names as they are on disk so the model can pass them back
const PLAIN_PATHS = ['-c', 'core.quotePath=false']

const EVERY_CALL_CONFIG = [...NO_FSMONITOR, ...NO_EMBEDDED_REPO, ...PLAIN_PATHS]

// repo-local config can name commands git runs on read; read-only callers
// get no fsmonitor & no hooks, while the approved mutating tools keep hooks
export const READ_ONLY_GIT_CONFIG: readonly string[] = Object.freeze([
  ...EVERY_CALL_CONFIG,
  '-c',
  'core.hooksPath=/dev/null',
  ...READ_HOOK_EVENTS.flatMap((event) => ['-c', `hook.${event}.enabled=false`]),
  // 'diff' runs a child git that reads the submodule's own config, which
  // --no-ext-diff & --no-textconv never reach
  '-c',
  'diff.submodule=short',
  // read-only diffs must not rewrite .git/index while the user stages or commits
  '-c',
  'diff.autoRefreshIndex=false',
])

// a promisor remote names a command to fetch missing objects with, so reads
// never fetch; the protocol list covers git older than GIT_NO_LAZY_FETCH.
// skipping optional locks keeps background reads off .git/index.lock
const NO_FETCH_ENV = {
  GIT_NO_LAZY_FETCH: '1',
  GIT_ALLOW_PROTOCOL: 'none',
  GIT_OPTIONAL_LOCKS: '0',
}

// child env for any git coral runs: git never prompts on the terminal, & an
// empty GPG_TTY keeps a signing gpg from pointing pinentry at it. only an
// approved change may fetch
export function gitEnv(mayFetch = false): NodeJS.ProcessEnv
{
  return childProcessEnv({
    GIT_TERMINAL_PROMPT: '0',
    GPG_TTY: '',
    ...(mayFetch ? {} : NO_FETCH_ENV),
  })
}

// git's stderr names the limit it hit but not that coral set it; 'git show'
// calls a file it could not fetch a bad '<commit>:<path>' object
export function gitLimitHint(stderr: string): string
{
  if (
    /lazy fetching disabled|transport '.*' not allowed|bad object [\da-f]{40,}:/.test(
      stderr
    )
  )
  {
    return '\nThis partial clone is missing objects the command needs, and Coral does not download them while reading; fetch them with git in a shell first.'
  }
  if (/cannot use bare repository/.test(stderr))
  {
    return '\nCoral does not run git in a bare repository; open one of its worktrees instead.'
  }
  return ''
}

// subcommands the approval-gated tools run; they keep hooks & filter drivers
const MUTATING_SUBCOMMANDS = new Set(['add', 'commit', 'switch', 'push'])

// '-c' splits at the first '=', so a name holding one cannot be addressed
function configName(name: string): string | undefined
{
  return name && !name.includes('=') ? name : undefined
}

// split 'section.sub.section.var' into its subsection & variable
function configSubsection(
  key: string,
  section: string
): { name: string; variable: string } | undefined
{
  const last = key.lastIndexOf('.')
  if (!key.startsWith(`${section}.`) || last <= section.length) return undefined
  return {
    name: key.slice(section.length + 1, last),
    variable: key.slice(last + 1),
  }
}

// turn configured hook & filter entries into '-c' overrides that disable them:
// each hook event (hook.<event>.enabled=false covers every hook name on it) &
// every filter driver (clean, smudge, process)
function disableConfiguredCommands(
  entries: GitConfigEntry[]
): ReadOnlyOverrides
{
  const overrides = new Set<string>()
  for (const { key, value } of entries)
  {
    const hook = configSubsection(key, 'hook')
    if (hook)
    {
      const event = hook.variable === 'event' ? configName(value) : undefined
      if (event) overrides.add(`hook.${event}.enabled=false`)
      continue
    }
    const filter = configSubsection(key, 'filter')
    if (!filter) continue
    const name = configName(filter.name)
    if (!name)
    {
      return {
        error: `git config defines a filter driver that cannot be disabled: ${filter.name}`,
      }
    }
    for (const variable of ['clean', 'smudge', 'process'])
    {
      overrides.add(`filter.${name}.${variable}=`)
    }
    overrides.add(`filter.${name}.required=false`)
  }
  const args = [...overrides].flatMap((override) => ['-c', override])
  const bytes = args.reduce((sum, arg) => sum + Buffer.byteLength(arg) + 1, 0)
  if (bytes > MAX_CONFIG_OVERRIDE_BYTES)
  {
    return {
      error: `git config defines too many hook or filter entries to disable safely (${bytes} bytes of overrides, limit ${MAX_CONFIG_OVERRIDE_BYTES}); trim the repo's hook.* and filter.* config`,
    }
  }
  return { args }
}

// a mutating run fires hooks that may spawn their own children, so it gets
// its own process group (a timeout stops the hooks too) & no terminal (a
// credential or host-key prompt fails instead of drawing over the TUI)
async function execMutatingGit(
  args: string[],
  options: ChildProcessOptions
): Promise<ChildProcessResult>
{
  const result = await runProcessGroup('git', args, {
    cwd: options.cwd,
    timeout: options.timeout,
    signal: options.signal,
    maxOutput: options.maxBuffer,
    env: options.env,
  })
  const { stdout, stderr } = result
  if (result.exitCode === 0 && !result.stopped)
    return { ok: true, stdout, stderr }
  if (result.launchError)
  {
    return {
      ok: false,
      stdout,
      stderr,
      message: `git could not start: ${result.launchError}`,
    }
  }
  return {
    ok: false,
    stdout,
    stderr,
    message: `git exited with ${result.signal ?? `code ${String(result.exitCode)}`}`,
    code: result.exitCode ?? undefined,
    // only a group coral stopped carries killed:true, which the caller reports
    // as a timeout; an outside kill reports the signal instead
    signal: result.stopped ? 'SIGTERM' : result.signal,
    ...(result.stopped ? { killed: true } : {}),
  }
}

// execFile throws at spawn (E2BIG, a NUL byte in an arg) instead of calling
// back, so turn that into an ordinary failure the caller can report
async function execGit(
  args: string[],
  options: ChildProcessOptions,
  mode: { mutating?: boolean; literalPaths?: boolean } = {}
): Promise<ChildProcessResult>
{
  const { mutating = false, literalPaths = false } = mode
  const env = {
    ...gitEnv(mutating),
    ...(literalPaths ? { GIT_LITERAL_PATHSPECS: '1' } : {}),
  }
  if (mutating) return execMutatingGit(args, { ...options, env })
  try
  {
    return await execFileCommand('git', args, { ...options, env })
  }
  catch (err)
  {
    options.signal?.throwIfAborted()
    return {
      ok: false,
      stdout: '',
      stderr: '',
      message: `git could not start: ${toErrorMessage(err)}`,
      code: (err as NodeJS.ErrnoException).code,
    }
  }
}

export interface GitConfigEntry
{
  key: string
  value: string
}

// config entries whose key matches, in the order git applies them. git config
// runs no hook or filter, so unlike runGitCommand this needs no overrides &
// still works where those are refused; exit 1 w/o output means no match
export async function readGitConfig(
  pattern: string,
  cwd: string,
  options: {
    typeArgs?: readonly string[]
    timeout?: number
    maxBuffer?: number
    signal?: AbortSignal
  } = {}
): Promise<{ entries: GitConfigEntry[] } | { error: string }>
{
  const {
    typeArgs = [],
    timeout = DEFAULT_GIT_TIMEOUT,
    maxBuffer = DEFAULT_CHILD_PROCESS_MAX_BUFFER,
    signal,
  } = options
  const result = await execGit(
    [...NO_EMBEDDED_REPO, 'config', '-z', ...typeArgs, '--get-regexp', pattern],
    { cwd, timeout, maxBuffer, signal }
  )
  if (!result.ok)
  {
    if (result.code === 1 && !result.stdout && !result.signal)
    {
      return { entries: [] }
    }
    return {
      error:
        (interruptedGitError(result, timeout, maxBuffer) ??
          formatProcessError(result, { fallback: 'git config failed' })) +
        gitLimitHint(result.stderr),
    }
  }
  const entries = result.stdout
    .split('\0')
    .filter(Boolean)
    .map((entry) =>
    {
      const newline = entry.indexOf('\n')
      return newline === -1
        ? { key: entry, value: '' }
        : { key: entry.slice(0, newline), value: entry.slice(newline + 1) }
    })
  return { entries }
}

// a read-only call switches off every configured hook & filter command
export async function readOnlyConfigOverrides(
  cwd: string,
  options: { timeout?: number; maxBuffer?: number; signal?: AbortSignal } = {}
): Promise<ReadOnlyOverrides>
{
  const config = await readGitConfig('^(hook|filter)\\.', cwd, options)
  if ('error' in config) return config
  return disableConfiguredCommands(config.entries)
}

// per-subcommand flags that stop config-driven diff drivers, signature checks
// (gpg.program), & color codes; status has no --no-color, so it gets config
function withReadOnlyGitPolicy(args: string[], overrides: string[]): string[]
{
  const [subcommand, ...rest] = args
  const config = [...READ_ONLY_GIT_CONFIG, ...overrides]
  switch (subcommand)
  {
    case 'diff':
      return [
        ...config,
        '-c',
        'diff.relative=false',
        'diff',
        '--no-ext-diff',
        '--no-textconv',
        '--no-color',
        ...rest,
      ]
    case 'log':
      return [...config, 'log', '--no-color', '--no-show-signature', ...rest]
    case 'status':
      return [...config, '-c', 'color.status=false', ...args]
    default:
      return [...config, ...args]
  }
}

// mutating subcommands keep hooks & filters; read-only ones lose every
// configured hook & filter command
async function withGitPolicy(
  args: string[],
  cwd: string,
  options: { timeout: number; maxBuffer: number; signal?: AbortSignal },
  { config = [], namesOnly, overrides: known }: GitCommandOptions
): Promise<{ args: string[] } | { error: string }>
{
  const extra = config.flatMap((setting) => ['-c', setting])
  if (MUTATING_SUBCOMMANDS.has(args[0] ?? ''))
  {
    return { args: [...EVERY_CALL_CONFIG, ...extra, ...args] }
  }
  if (namesOnly) return { args: withReadOnlyGitPolicy(args, extra) }
  const overrides = known ?? (await readOnlyConfigOverrides(cwd, options))
  if ('error' in overrides) return overrides
  return { args: withReadOnlyGitPolicy(args, [...overrides.args, ...extra]) }
}

// explain a run git did not finish on its own; undefined for a normal exit
function interruptedGitError(
  result: ChildProcessFailure,
  timeout: number,
  maxBuffer: number
): string | undefined
{
  const stderr = result.stderr.trim()
  const withStderr = (reason: string): string =>
    stderr ? `${reason}\n${stderr}` : reason
  if (result.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER')
  {
    return withStderr(
      `git output exceeded ${maxBuffer} bytes and was cut off; narrow the request`
    )
  }
  if (result.signal)
  {
    return withStderr(
      result.killed
        ? `git did not finish within ${timeout} ms`
        : `git killed by ${result.signal}`
    )
  }
  return undefined
}

// return trimmed raw output; display placeholders belong to the calling layer
// so batched read tools can overlap without blocking on a slow repository
export async function runGitCommand(
  args: string[],
  cwd: string,
  options: GitCommandOptions = {}
): Promise<GitCommandResult>
{
  const {
    timeout = DEFAULT_GIT_TIMEOUT,
    maxBuffer = DEFAULT_CHILD_PROCESS_MAX_BUFFER,
    signal,
    allowStdoutOnError = false,
    literalPaths,
  } = options

  signal?.throwIfAborted()
  const limits = { timeout, maxBuffer, signal }
  const policy = await withGitPolicy(args, cwd, limits, options)
  signal?.throwIfAborted()
  if ('error' in policy) return { output: '', error: policy.error }
  const result = await execGit(
    policy.args,
    { cwd, ...limits },
    { mutating: MUTATING_SUBCOMMANDS.has(args[0] ?? ''), literalPaths }
  )
  signal?.throwIfAborted()
  if (result.ok)
  {
    const warnings = result.stderr.trim()
    return {
      output: result.stdout.trimEnd(),
      ...(warnings ? { warnings } : {}),
    }
  }

  // a timeout or maxBuffer kill leaves partial stdout behind, so report the
  // cut instead of returning it as complete output
  const interrupted = interruptedGitError(result, timeout, maxBuffer)
  if (interrupted)
  {
    const overflowed = result.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'
    return {
      output: '',
      error: interrupted,
      ...(overflowed ? { overflowed } : {}),
    }
  }

  if (allowStdoutOnError && result.code === 1 && result.stdout)
  {
    return { output: result.stdout.trimEnd() }
  }

  return {
    output: '',
    error:
      formatProcessError(result, {
        includeStdout: true,
        fallback: 'git command failed',
      }) + gitLimitHint(result.stderr),
  }
}

// '-z' status entries as 'XY path' rows. '-z' names start at the repo root, so
// prefix (rev-parse --show-prefix) makes them relative to the caller's folder,
// the way git_add reads them
export function shortStatusRows(output: string, prefix = ''): string[]
{
  const rows: string[] = []
  const entries = output.split('\0')
  for (let index = 0; index < entries.length; index++)
  {
    const entry = entries[index]!
    if (!entry) continue
    const code = entry.slice(0, 2)
    // the status.branch header is no path
    if (code === '##')
    {
      rows.push(entry)
      continue
    }
    const name = displayPath(entry.slice(3), prefix)
    // a rename or copy puts its old name in the next entry
    rows.push(
      /[RC]/.test(code)
        ? `${code} ${displayPath(entries[++index] ?? '', prefix)} -> ${name}`
        : `${code} ${name}`
    )
  }
  return rows
}

// a repo-root path as seen from prefix, spelled as on disk; only a name
// holding a control character is escaped, so it cannot fake another row
export function displayPath(path: string, prefix = ''): string
{
  let name = path
  if (prefix)
  {
    name = posix.relative(`/${prefix}`, `/${path}`)
    if (path.endsWith('/')) name += name ? '/' : './'
  }
  return /\p{Cc}/u.test(name) ? JSON.stringify(name) : name
}

// the caller's folder inside its repo, '' at the root & else ending in '/'
export async function repoPrefix(
  cwd: string,
  signal?: AbortSignal
): Promise<string>
{
  const result = await runGitCommand(['rev-parse', '--show-prefix'], cwd, {
    signal,
  })
  return result.error ? '' : result.output
}

// the path a revision names itself, from the repo root: 'HEAD~1:src/a.ts' or
// ':src/a.ts'. a ':' inside braces is a date or a search, as is a leading ':/'
function revisionPath(
  revision: string,
  everyBrace: boolean
): string | undefined
{
  const name = revision.replace(/^\^/, '')
  if (name.startsWith(':'))
  {
    return name[1] === '/' ? undefined : name.replace(/^:(?:[0-3]:)?/, '')
  }
  let depth = 0
  for (let index = 0; index < name.length; index++)
  {
    const char = name[index]
    if (char === '{')
    {
      if (everyBrace || /[@^]/.test(name[index - 1] ?? '')) depth++
    }
    else if (char === '}' && depth > 0) depth--
    else if (char === ':' && depth === 0) return name.slice(index + 1)
  }
  return undefined
}

export interface RevisionPaths
{
  // every path the ref may name, relative to the caller's folder
  paths: string[]
  // a range w/ a path on both sides, which git refuses or empties when a
  // pathspec is added
  pathRange: boolean
}

// git splits a range at its first '..' & reads the whole ref as one revision
// when that fails, & only older versions open a group at every '{', so each
// reading counts. prefix is repoPrefix's answer
export function revisionPaths(ref: string, prefix: string): RevisionPaths
{
  const dots = ref.indexOf('..')
  const sides =
    dots < 0
      ? []
      : [ref.slice(0, dots), ref.slice(dots).replace(/^\.{2,3}/, '')]
  const readings = [false, true].map((everyBrace) => ({
    sides: sides.map((side) => revisionPath(side, everyBrace)),
    whole: revisionPath(ref, everyBrace),
  }))
  const pathRange =
    sides.length > 0 &&
    readings.every((reading) =>
      reading.sides.every((path) => path !== undefined)
    )
  const relative = /^\.{1,2}\//
  const named = readings
    .flatMap(({ sides, whole }) =>
      pathRange && !relative.test(whole ?? '') ? sides : [...sides, whole]
    )
    .filter((path) => path !== undefined)
  return {
    paths: [...new Set(named)].map((path) =>
      relative.test(path)
        ? path
        : posix.relative(`/${prefix}`, `/${path}`) || '.'
    ),
    pathRange,
  }
}

// branch name, or detached@<sha> / unknown when HEAD is detached or unborn
export async function currentBranchLabel(
  cwd: string,
  options: Pick<GitCommandOptions, 'signal' | 'overrides'> = {}
): Promise<string>
{
  const branch = await runGitCommand(['branch', '--show-current'], cwd, options)
  if (!branch.error && branch.output.trim()) return branch.output.trim()

  const sha = await runGitCommand(
    ['rev-parse', '--short', 'HEAD'],
    cwd,
    options
  )
  return !sha.error && sha.output.trim()
    ? `detached@${sha.output.trim()}`
    : 'unknown'
}
