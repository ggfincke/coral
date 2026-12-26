// src/jobs/git.ts
// committed source selection and preserved task worktree identity

import { existsSync } from 'node:fs'
import { lstat, readFile, readlink, realpath, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { truncateUtf8 } from '../utils/ellipsize.js'
import { toErrorMessage } from '../utils/errors.js'
import { gitEnv, gitLimitHint, READ_ONLY_GIT_CONFIG } from '../utils/git.js'
import { execFileCommand, formatProcessError } from '../utils/process.js'
import { revealUntrustedText } from '../utils/untrusted-text.js'
import { assertJobsPlatform } from './process.js'
import { jobBranchName, jobDirectory, writeJob } from './store.js'
import type { JobRecord, JobRepository } from './types.js'

const MAX_GIT_BYTES = 4 * 1024 * 1024
const MAX_DIFF_BYTES = 1024 * 1024
// a very large repo lists more than the usual cap in path names alone
const MAX_FILE_LIST_BYTES = 64 * 1024 * 1024

interface TaskGitOptions
{
  signal?: AbortSignal
  // only the approved checkout may fetch what a partial clone is missing
  mayFetch?: boolean
  // null disables the fixed deadline for long worktree checkouts & removals
  timeout?: number | null
  maxBuffer?: number
  // output past maxBuffer is cut & ends w/ this instead of failing
  cutMarker?: string
  // leads the error when git fails
  failure?: string
}

// task git runs no fsmonitor & no hooks for index, checkout, or ref events.
// filter drivers stay on, since a checkout w/o them breaks LFS repos
async function gitOutput(
  cwd: string,
  args: string[],
  options: TaskGitOptions & { allowTruncated?: boolean } = {}
): Promise<{ stdout: string; truncated: boolean }>
{
  const {
    signal,
    mayFetch = false,
    timeout = 60_000,
    maxBuffer = MAX_GIT_BYTES,
    allowTruncated = false,
    failure = 'Task Git operation failed',
  } = options
  const result = await execFileCommand(
    'git',
    [...READ_ONLY_GIT_CONFIG, '-C', cwd, ...args],
    {
      env: gitEnv(mayFetch),
      ...(timeout === null ? {} : { timeout }),
      maxBuffer,
      signal,
    }
  )
  signal?.throwIfAborted()
  if (result.ok) return { stdout: result.stdout, truncated: false }
  if (allowTruncated && result.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER')
    return { stdout: result.stdout, truncated: true }
  const timedOut =
    timeout !== null &&
    result.killed === true &&
    result.signal === 'SIGTERM' &&
    result.code == null
  const lead = timedOut
    ? failure === 'Task Git operation failed'
      ? `Task Git operation timed out after ${timeout} ms`
      : `${failure} (timed out after ${timeout} ms)`
    : failure
  throw new Error(
    `${lead}: ${formatProcessError(result)}${gitLimitHint(result.stderr)}`
  )
}

async function git(
  cwd: string,
  args: string[],
  options: TaskGitOptions = {}
): Promise<string>
{
  const { stdout, truncated } = await gitOutput(cwd, args, {
    ...options,
    allowTruncated: options.cutMarker !== undefined,
  })
  return truncated && options.cutMarker !== undefined
    ? stdout + options.cutMarker
    : stdout
}

export async function resolveJobRepository(
  cwd: string,
  ref?: string,
  signal?: AbortSignal
): Promise<JobRepository>
{
  assertJobsPlatform()
  signal?.throwIfAborted()
  const source = await realpath(
    (
      await git(resolve(cwd), ['rev-parse', '--show-toplevel'], { signal })
    ).trim()
  )
  const commonDir = await realpath(
    (
      await git(
        source,
        ['rev-parse', '--path-format=absolute', '--git-common-dir'],
        { signal }
      )
    ).trim()
  )
  // resolve HEAD before suggesting it for a dirty checkout on an unborn branch
  const revision = ref ?? 'HEAD'
  const commit = (
    await git(
      source,
      ['rev-parse', '--verify', '--end-of-options', `${revision}^{commit}`],
      {
        signal,
        failure:
          revision === 'HEAD'
            ? 'Cannot resolve HEAD. If this branch has no commits, make the first commit before planning a task'
            : undefined,
      }
    )
  ).trim()
  const dirty = await git(
    source,
    ['status', '--porcelain=v1', '-z', '--untracked-files=normal'],
    { signal }
  )
  if (dirty.length > 0 && !ref)
  {
    throw new Error(
      'Source checkout has uncommitted or untracked files. To exclude them, pass --ref HEAD or enter HEAD in the Committed ref field. You can also choose another commit.'
    )
  }
  return { source, commonDir, commit }
}

// a pending worktree was never verified or handed to the worker, so nothing
// in it is task work; clear any partial checkout & registration
async function discardPendingWorktree(
  source: string,
  path: string,
  signal?: AbortSignal
): Promise<void>
{
  const registered = (
    await git(source, ['worktree', 'list', '--porcelain', '-z'], { signal })
  )
    .split('\0')
    .includes(`worktree ${path}`)
  // git refuses a checkout that lost its .git file, so the folder goes first
  await rm(path, { recursive: true, force: true })
  // double force also removes a locked entry whose directory is gone
  if (registered)
    await git(
      source,
      ['worktree', 'remove', '--force', '--force', '--', path],
      { signal, timeout: null }
    )
}

// the persisted path is an intent record before any branch or checkout is
// created; it stays pending until the new worktree verifies
export async function ensureJobWorktree(
  job: JobRecord,
  signal?: AbortSignal
): Promise<JobRecord>
{
  assertJobsPlatform()
  signal?.throwIfAborted()
  const directory = await realpath(jobDirectory(job.id))
  const path = join(directory, 'worktree')
  const branch = jobBranchName(job.id)
  if (job.worktree)
  {
    if (job.worktree.path !== path || job.worktree.branch !== branch)
    {
      throw new Error(
        'Task worktree intent does not match its private owned location'
      )
    }
    if (!job.worktree.pending)
    {
      // a verified worktree may hold task work, so it is never rebuilt
      if (!existsSync(path))
      {
        throw new Error(
          `Task worktree is missing: ${path}. Its uncommitted changes were only in that folder. Restore the folder from a backup, or prepare a new task.`
        )
      }
      await assertJobWorktree(job, signal)
      return job
    }
  }
  const commonDir = await realpath(
    (
      await git(
        job.spec.repository.source,
        ['rev-parse', '--path-format=absolute', '--git-common-dir'],
        { signal }
      )
    ).trim()
  )
  if (commonDir !== job.spec.repository.commonDir)
  {
    throw new Error('Source repository identity changed after task approval')
  }
  const source = job.spec.repository.source
  if (job.worktree?.pending) await discardPendingWorktree(source, path, signal)
  job.worktree = { path, branch, pending: true }
  job.updatedAt = new Date().toISOString()
  writeJob(job)
  const parent = branch.slice(0, branch.lastIndexOf('/'))
  const refs = (
    await git(
      source,
      [
        'for-each-ref',
        '--format=%(objectname) %(refname)',
        `refs/heads/${parent}`,
      ],
      { signal }
    )
  ).split('\n')
  const commitOf = (name: string) =>
    refs.find((ref) => ref.endsWith(` refs/heads/${name}`))?.split(' ')[0]
  if (commitOf(parent))
  {
    throw new Error(
      `The source repository has a branch named ${parent}, so Git cannot create the task branch ${branch}. Rename that branch, then resume this task.`
    )
  }
  // an interrupted earlier attempt may have created the branch already; reuse
  // it only while it still names the approved commit
  const existing = commitOf(branch)
  if (existing && existing !== job.spec.repository.commit)
  {
    throw new Error(
      `Branch ${branch} already exists at a different commit; inspect or delete it, then resume this task.`
    )
  }
  await git(
    source,
    [
      'worktree',
      'add',
      '--lock',
      '--reason',
      `Coral task ${job.id}`,
      ...(existing ? [] : ['-b', branch]),
      '--',
      path,
      existing ? branch : job.spec.repository.commit,
    ],
    { signal, mayFetch: true, timeout: null }
  )
  await assertJobWorktree(job, signal)
  delete job.worktree.pending
  job.updatedAt = new Date().toISOString()
  writeJob(job)
  return job
}

async function verifyJobWorktree(
  job: JobRecord,
  signal: AbortSignal | undefined,
  allowMovedHead: boolean
): Promise<{ head: string }>
{
  signal?.throwIfAborted()
  if (!job.worktree) throw new Error('Task has no worktree identity')
  const expected = join(await realpath(jobDirectory(job.id)), 'worktree')
  const path = await realpath(job.worktree.path)
  if (
    path !== expected ||
    job.worktree.path !== expected ||
    job.worktree.branch !== jobBranchName(job.id) ||
    (await lstat(job.worktree.path)).isSymbolicLink()
  )
  {
    throw new Error('Task worktree location or branch identity changed')
  }
  const [topLevel, commonDir, head, branch, gitFile] = await Promise.all([
    git(path, ['rev-parse', '--show-toplevel'], { signal }),
    git(path, ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
      signal,
    }),
    git(path, ['rev-parse', '--verify', 'HEAD'], { signal }),
    git(path, ['symbolic-ref', '--quiet', 'HEAD'], { signal }),
    lstat(join(path, '.git')),
  ])
  if (
    (await realpath(topLevel.trim())) !== expected ||
    (await realpath(commonDir.trim())) !== job.spec.repository.commonDir ||
    branch.trim() !== `refs/heads/${job.worktree.branch}` ||
    !gitFile.isFile() ||
    gitFile.isSymbolicLink()
  )
  {
    throw new Error(
      'Task Git state changed: worktree, repository, branch, and original commit must remain intact'
    )
  }
  const entries = (
    await git(path, ['worktree', 'list', '--porcelain', '-z'], { signal })
  ).split('\0\0')
  if (
    !entries.some(
      (entry) =>
        entry.split('\0').includes(`worktree ${expected}`) &&
        entry.split('\0').includes(`branch refs/heads/${job.worktree?.branch}`)
    )
  )
  {
    throw new Error(
      'Task worktree is no longer registered in its approved repository'
    )
  }
  const currentHead = head.trim()
  if (!allowMovedHead && currentHead !== job.spec.repository.commit)
  {
    const quotedPath = `'${path.replace(/'/g, `'\\''`)}'`
    throw new Error(
      `Task HEAD moved from approved commit ${job.spec.repository.commit} to ${currentHead}. To keep those changes as staged edits and resume, run: git -C ${quotedPath} reset --soft ${job.spec.repository.commit}`
    )
  }
  return { head: currentHead }
}

export async function assertJobWorktree(
  job: JobRecord,
  signal?: AbortSignal
): Promise<void>
{
  await verifyJobWorktree(job, signal, false)
}

function diffPart(
  cwd: string,
  args: string[],
  signal?: AbortSignal
): Promise<string>
{
  return git(
    cwd,
    ['diff', '--no-ext-diff', '--no-textconv', '--no-color', ...args, '--'],
    {
      signal,
      timeout: 30_000,
      maxBuffer: MAX_DIFF_BYTES,
      cutMarker: '\n[diff truncated]\n',
      failure: 'Cannot read task diff',
    }
  )
}

// untracked text as a real added-file hunk, so every content row carries its
// "+" prefix and a diff reader never mistakes a row like "--- x" for a header
function addedFileHunk(content: string): string
{
  if (!content) return ''
  const lines = content.split('\n')
  const terminated = lines.at(-1) === ''
  if (terminated) lines.pop()
  return (
    `@@ -0,0 +1${lines.length === 1 ? '' : `,${lines.length}`} @@\n` +
    lines.map((line) => `+${line}\n`).join('') +
    (terminated ? '' : '\\ No newline at end of file\n')
  )
}

async function describeUntrackedFile(
  filePath: string,
  signal?: AbortSignal
): Promise<string>
{
  try
  {
    const info = await lstat(filePath)
    if (info.isSymbolicLink())
      return `[symbolic link -> ${await readlink(filePath)}]\n`
    if (!info.isFile()) return '[non-regular file]\n'
    if (info.size > 64 * 1024)
      return `[file content omitted: ${info.size} bytes]\n`
    const buffer = await readFile(filePath)
    return buffer.includes(0)
      ? '[binary file]\n'
      : addedFileHunk(buffer.toString('utf8'))
  }
  catch (error)
  {
    signal?.throwIfAborted()
    return `[unreadable file: ${toErrorMessage(error)}]\n`
  }
}

export async function getJobDiff(
  job: JobRecord,
  signal?: AbortSignal
): Promise<string>
{
  signal?.throwIfAborted()
  if (!job.worktree) return 'Task worktree has not been created.\n'
  const { head } = await verifyJobWorktree(job, signal, true)
  const path = job.worktree.path
  const headMoved = head !== job.spec.repository.commit
  const note = headMoved
    ? `Note: HEAD moved from approved commit ${job.spec.repository.commit} to ${head}; showing changes since the approved commit.\n\n`
    : ''
  const staged = await diffPart(
    path,
    ['--cached', job.spec.repository.commit],
    signal
  )
  const unstaged = await diffPart(path, [], signal)
  const parts = [
    note,
    headMoved ? 'Committed and staged changes\n' : 'Staged changes\n',
    staged,
    '\nUnstaged changes\n',
    unstaged,
    '\nUntracked files\n',
  ]
  let bytes = parts.reduce((total, part) => total + Buffer.byteLength(part), 0)
  const listed = await gitOutput(
    path,
    ['ls-files', '--others', '--exclude-standard', '-z'],
    { signal, allowTruncated: true }
  )
  const listTruncated = listed.truncated
  // drop a partial trailing filename if maxBuffer cut the list mid-entry
  const rawList =
    listTruncated && !listed.stdout.endsWith('\0')
      ? listed.stdout.slice(0, Math.max(0, listed.stdout.lastIndexOf('\0')))
      : listed.stdout
  const files = rawList.split('\0').filter(Boolean)
  // never empty, since the task panel shows an empty diff as still loading
  if (!staged && !unstaged && !listed.stdout)
    return `${note}No worktree changes.`
  let omittedNoted = false
  for (const [index, file] of files.entries())
  {
    signal?.throwIfAborted()
    if (index >= 1000 || bytes >= MAX_DIFF_BYTES)
    {
      parts.push(
        `\n[${files.length - index}${listTruncated ? '+' : ''} untracked files omitted; inspect the preserved worktree]\n`
      )
      omittedNoted = true
      break
    }
    const body = await describeUntrackedFile(join(path, file), signal)
    const shown = `\n--- /dev/null\n+++ b/${file}\n${body}`
    parts.push(shown)
    bytes += Buffer.byteLength(shown)
  }
  if (listTruncated && !omittedNoted)
  {
    parts.push(
      '\n[additional untracked files omitted; inspect the preserved worktree]\n'
    )
  }
  // control characters show as text, so a reviewer sees every added line
  const output = revealUntrustedText(parts.join(''))
  return Buffer.byteLength(output) > MAX_DIFF_BYTES
    ? truncateUtf8(output, MAX_DIFF_BYTES) +
        '\n[diff truncated; inspect the preserved worktree]\n'
    : output
}

// planning reads the selected Git objects, never the caller's mutable checkout
export async function readJobSource(
  repository: JobRepository,
  file: string,
  signal?: AbortSignal
): Promise<string>
{
  if (
    !file ||
    file.startsWith('/') ||
    file.split('/').some((part) => part === '..') ||
    file.includes('\0')
  )
  {
    throw new Error(
      'Planning file paths must be relative to the selected committed tree'
    )
  }
  const text = await git(
    repository.source,
    ['show', `${repository.commit}:${file}`],
    {
      signal,
      timeout: 30_000,
      cutMarker: '\n[file truncated]',
      failure: `Cannot read committed file ${file}`,
    }
  )
  return text.includes('\0') ? '[binary file]' : text
}

// git show on a committed link prints its target path, not the file's text
export async function isJobSourceLink(
  repository: JobRepository,
  file: string,
  signal?: AbortSignal
): Promise<boolean>
{
  const entry = await git(
    repository.source,
    ['ls-tree', '-z', repository.commit, '--', file],
    { signal }
  )
  return entry.startsWith('120000 ')
}

export async function listJobSource(
  repository: JobRepository,
  signal?: AbortSignal
): Promise<string[]>
{
  return (
    await git(
      repository.source,
      ['ls-tree', '-r', '--name-only', '-z', repository.commit],
      { signal, maxBuffer: MAX_FILE_LIST_BYTES }
    )
  )
    .split('\0')
    .filter(Boolean)
}
