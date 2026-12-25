// src/jobs/git.ts
// committed source selection and preserved task worktree identity

import { existsSync, rmSync } from 'node:fs'
import { lstat, readFile, readlink, realpath } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { truncateUtf8 } from '../utils/ellipsize.js'
import { gitEnv, gitLimitHint, READ_ONLY_GIT_CONFIG } from '../utils/git.js'
import { execFileCommand, formatProcessError } from '../utils/process.js'
import { revealUntrustedText } from '../utils/untrusted-text.js'
import { assertJobsPlatform } from './process.js'
import { jobBranchName, jobDirectory, writeJob } from './store.js'
import type { JobRecord, JobRepository } from './types.js'

const MAX_GIT_BYTES = 4 * 1024 * 1024
const MAX_DIFF_BYTES = 1024 * 1024

interface TaskGitOptions
{
  signal?: AbortSignal
  // only the approved checkout may fetch what a partial clone is missing
  mayFetch?: boolean
  timeout?: number
  maxBuffer?: number
  // output past maxBuffer is cut & ends w/ this instead of failing
  cutMarker?: string
  // leads the error when git fails
  failure?: string
}

// task git runs no fsmonitor & no hooks for index, checkout, or ref events.
// filter drivers stay on, since a checkout w/o them breaks LFS repos
async function git(
  cwd: string,
  args: string[],
  options: TaskGitOptions = {}
): Promise<string>
{
  const {
    signal,
    mayFetch = false,
    timeout = 60_000,
    maxBuffer = MAX_GIT_BYTES,
    cutMarker,
    failure = 'Task Git operation failed',
  } = options
  const result = await execFileCommand(
    'git',
    [...READ_ONLY_GIT_CONFIG, '-C', cwd, ...args],
    { env: gitEnv(mayFetch), timeout, maxBuffer, signal }
  )
  signal?.throwIfAborted()
  if (result.ok) return result.stdout
  if (
    cutMarker !== undefined &&
    result.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'
  )
  {
    return result.stdout + cutMarker
  }
  throw new Error(
    `${failure}: ${formatProcessError(result)}${gitLimitHint(result.stderr)}`
  )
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
  const dirty = await git(
    source,
    ['status', '--porcelain=v1', '-z', '--untracked-files=normal'],
    { signal }
  )
  if (dirty.length > 0 && !ref)
  {
    throw new Error(
      'Source checkout has uncommitted or untracked files. Explicitly choose committed code with --ref HEAD (or another committed ref); those files will not be copied.'
    )
  }
  const commit = (
    await git(
      source,
      [
        'rev-parse',
        '--verify',
        '--end-of-options',
        `${ref ?? 'HEAD'}^{commit}`,
      ],
      { signal }
    )
  ).trim()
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
  // double force also removes a locked entry whose directory is gone
  if (registered)
    await git(
      source,
      ['worktree', 'remove', '--force', '--force', '--', path],
      { signal }
    )
  if (existsSync(path)) rmSync(path, { recursive: true, force: true })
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
          `Task worktree is missing: ${path}. It held this task's changes on branch ${branch}; restore it or prepare a new task.`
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
  // an interrupted earlier attempt may have created the branch already; reuse
  // it only while it still names the approved commit
  const existing = (
    await git(
      source,
      ['for-each-ref', '--format=%(objectname)', `refs/heads/${branch}`],
      { signal }
    )
  ).trim()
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
    { signal, mayFetch: true }
  )
  await assertJobWorktree(job, signal)
  delete job.worktree.pending
  job.updatedAt = new Date().toISOString()
  writeJob(job)
  return job
}

export async function assertJobWorktree(
  job: JobRecord,
  signal?: AbortSignal
): Promise<void>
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
    head.trim() !== job.spec.repository.commit ||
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

export async function getJobDiff(
  job: JobRecord,
  signal?: AbortSignal
): Promise<string>
{
  signal?.throwIfAborted()
  if (!job.worktree) return 'Task worktree has not been created.\n'
  await assertJobWorktree(job, signal)
  const path = job.worktree.path
  const parts = [
    'Staged changes\n',
    await diffPart(path, ['--cached', job.spec.repository.commit], signal),
    '\nUnstaged changes\n',
    await diffPart(path, [], signal),
    '\nUntracked files\n',
  ]
  let bytes = parts.reduce((total, part) => total + Buffer.byteLength(part), 0)
  const files = (
    await git(path, ['ls-files', '--others', '--exclude-standard', '-z'], {
      signal,
    })
  )
    .split('\0')
    .filter(Boolean)
  for (const [index, file] of files.entries())
  {
    signal?.throwIfAborted()
    if (index >= 1000 || bytes >= MAX_DIFF_BYTES)
    {
      parts.push(
        `\n[${files.length - index} untracked files omitted; inspect the preserved worktree]\n`
      )
      break
    }
    const filePath = join(path, file)
    const info = await lstat(filePath)
    let body: string
    if (info.isSymbolicLink())
      body = `[symbolic link -> ${await readlink(filePath)}]\n`
    else if (!info.isFile()) body = '[non-regular file]\n'
    else if (info.size > 64 * 1024)
      body = `[file content omitted: ${info.size} bytes]\n`
    else
    {
      const buffer = await readFile(filePath)
      body = buffer.includes(0)
        ? '[binary file]\n'
        : addedFileHunk(buffer.toString('utf8'))
    }
    const shown = `\n--- /dev/null\n+++ b/${file}\n${body}`
    parts.push(shown)
    bytes += Buffer.byteLength(shown)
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
      maxBuffer: 64 * 1024,
      cutMarker: '\n[file truncated]',
      failure: `Cannot read committed file ${file}`,
    }
  )
  return text.includes('\0') ? '[binary file]' : text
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
      { signal }
    )
  )
    .split('\0')
    .filter(Boolean)
}
