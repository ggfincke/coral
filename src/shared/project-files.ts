// src/shared/project-files.ts
// git-aware project file discovery

import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { lstat, realpath } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { runGitCommand } from '../utils/git.js'
import { isPathInsideProject } from '../utils/path-containment.js'
import {
  BoundedOutput,
  childProcessEnv,
  execFileCommand,
} from '../utils/process.js'
import { createIgnoredEntrySet, isIgnoredFileName } from './ignored-entries.js'
import { formatProjectPath } from './project-tree.js'

const GIT_FILE_LIST_MAX_BUFFER = 16 * 1024 * 1024
const GIT_PROBE_TIMEOUT_MS = 10_000
const RG_MAX_STDERR_CHARS = 4 * 1024

// output-style directory names that often hold real tracked source; tracked
// paths under them stay listed, while deps and caches stay filtered
const TRACKED_SOURCE_DIR_NAMES = new Set([
  'build',
  'dist',
  'target',
  'coverage',
])

export interface ProjectFile
{
  path: string
  absolutePath: string
  size: number
  mtimeMs: number
  ctimeMs: number
}

export interface ProjectFileWalkerOptions
{
  maxFiles?: number
  ignoredEntries?: Iterable<string>
  includePath?: (path: string) => boolean
  signal?: AbortSignal
}

// the shared names stand for folders, so a file such as ./build stays listed;
// a caller's own names hide files too
function hiddenFileNames(options: ProjectFileWalkerOptions): Set<string>
{
  return new Set([
    ...[...createIgnoredEntrySet()].filter(isIgnoredFileName),
    ...(options.ignoredEntries ?? []),
  ])
}

function hasIgnoredPathSegment(
  path: string,
  ignored: Set<string>,
  hiddenFiles: Set<string>
): boolean
{
  const folders = path.split('/')
  const name = folders.pop()!
  return (
    hiddenFiles.has(name) || folders.some((segment) => ignored.has(segment))
  )
}

async function statProjectFile(
  cwd: string,
  path: string,
  options: ProjectFileWalkerOptions
): Promise<ProjectFile | null>
{
  options.signal?.throwIfAborted()
  const absolutePath = join(cwd, path)

  let info
  try
  {
    // reject symlinks so only real files enter the index
    info = await lstat(absolutePath)
    options.signal?.throwIfAborted()
    if (info.isSymbolicLink()) return null
  }
  catch
  {
    options.signal?.throwIfAborted()
    return null
  }

  if (!info.isFile()) return null

  return {
    path,
    absolutePath,
    size: info.size,
    mtimeMs: info.mtimeMs,
    ctimeMs: info.ctimeMs,
  }
}

interface GitProjectPath
{
  path: string
  // tracked paths may sit under build/, dist/, target/, or coverage/
  tracked: boolean
}

function isMissing(error: unknown): boolean
{
  return (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT'
}

// true when there is no repository to ask: a plain folder, a missing one, or
// no git at all. git translates its message, so this one call pins the locale
async function hasNoRepository(
  cwd: string,
  signal?: AbortSignal
): Promise<boolean>
{
  const result = await execFileCommand(
    'git',
    ['-c', 'safe.bareRepository=explicit', 'rev-parse', '--git-dir'],
    {
      cwd,
      timeout: GIT_PROBE_TIMEOUT_MS,
      signal,
      env: childProcessEnv({ LC_ALL: 'C' }),
    }
  )
  signal?.throwIfAborted()
  if (result.ok) return false
  return result.code === 'ENOENT' || /not a git repository/i.test(result.stderr)
}

// keep git's ignore-aware path list deterministic; null asks for the folder
// walk. any other git failure throws, since a walk could list ignored files
async function listGitProjectPaths(
  cwd: string,
  signal?: AbortSignal
): Promise<GitProjectPath[] | null>
{
  const list = (...args: string[]) =>
    runGitCommand(['ls-files', ...args, '-z'], cwd, {
      maxBuffer: GIT_FILE_LIST_MAX_BUFFER,
      signal,
    })
  const [cached, others] = await Promise.all([
    list('--cached'),
    list('--others', '--exclude-standard'),
  ])
  const error = cached.error ?? others.error
  if (error !== undefined)
  {
    if (await hasNoRepository(cwd, signal)) return null
    throw new Error(`git could not list the files in ${cwd}: ${error}`)
  }

  // an unmerged path has one index row per side of the conflict
  const tracked = new Set(cached.output.split('\0').filter(Boolean))
  const untracked = others.output.split('\0').filter(Boolean)
  if (tracked.size === 0 && untracked.length === 0)
  {
    // git lists nothing in a folder that an outer repository ignores
    const ignored = await runGitCommand(['check-ignore', '-q', '.'], cwd, {
      signal,
    })
    if (!ignored.error) return null
  }

  // sort by code units so ordering does not depend on the host locale
  return [
    ...[...tracked].map((path) => ({ path, tracked: true })),
    ...untracked.map((path) => ({ path, tracked: false })),
  ].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
}

// git keeps listing tracked paths after a parent folder became a link, so
// each parent is resolved once & must stay inside the workspace
function workspaceParentCheck(cwd: string): (path: string) => Promise<boolean>
{
  const realCwd = realpath(cwd).catch(() => null)
  const parents = new Map<string, Promise<boolean>>()
  const isInside = async (parent: string): Promise<boolean> =>
  {
    const root = await realCwd
    const real = await realpath(join(cwd, parent)).catch(() => null)
    return root !== null && real !== null && isPathInsideProject(root, real)
  }
  return (path) =>
  {
    const parent = dirname(path)
    const known = parents.get(parent) ?? isInside(parent)
    parents.set(parent, known)
    return known
  }
}

async function* iterateGitProjectFiles(
  cwd: string,
  paths: GitProjectPath[],
  options: ProjectFileWalkerOptions
): AsyncGenerator<ProjectFile>
{
  const ignored = createIgnoredEntrySet(options.ignoredEntries)
  const trackedIgnored = new Set(
    [...ignored].filter((name) => !TRACKED_SOURCE_DIR_NAMES.has(name))
  )
  // a caller's own extras still apply to tracked paths
  for (const name of options.ignoredEntries ?? []) trackedIgnored.add(name)
  const hiddenFiles = hiddenFileNames(options)
  const isInWorkspace = workspaceParentCheck(cwd)
  let yielded = 0

  for (const { path, tracked } of paths)
  {
    options.signal?.throwIfAborted()
    if (options.maxFiles !== undefined && yielded >= options.maxFiles) return
    if (
      hasIgnoredPathSegment(
        path,
        tracked ? trackedIgnored : ignored,
        hiddenFiles
      )
    )
    {
      continue
    }
    if (options.includePath && !options.includePath(path)) continue
    if (!(await isInWorkspace(path))) continue

    const file = await statProjectFile(cwd, path, options)
    if (file)
    {
      yield file
      yielded++
    }
  }
}

function hasGitEntryAbove(folder: string): boolean
{
  for (let dir = folder; ; dir = dirname(dir))
  {
    if (existsSync(join(dir, '.git'))) return true
    if (dirname(dir) === dir) return false
  }
}

// outer .gitignore files count only below a .git, even a damaged one: a '*'
// in the home folder must not hide a plain project under it
function ripgrepListArgs(
  folder: string,
  ignored: Set<string>,
  hiddenFiles: Set<string>
): string[]
{
  return [
    '--no-config',
    '--files',
    '--null',
    '--sort=path',
    '--hidden',
    '--no-require-git',
    '--no-ignore-dot',
    '--no-ignore-messages',
    ...(hasGitEntryAbove(folder) ? [] : ['--no-ignore-parent']),
    // a trailing slash limits the name to folders
    ...[...ignored].flatMap((name) => [
      '--glob',
      hiddenFiles.has(name) ? `!${name}` : `!${name}/`,
    ]),
  ]
}

// stream paths from rg, which applies .gitignore the way git does. the caller
// may stop early, & a run that did not finish throws instead of ending short
async function* walkWithRipgrep(
  folder: string,
  ignored: Set<string>,
  hiddenFiles: Set<string>,
  signal?: AbortSignal
): AsyncGenerator<string>
{
  const child = spawn('rg', ripgrepListArgs(folder, ignored, hiddenFiles), {
    cwd: folder,
    env: childProcessEnv(),
    signal,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const stderr = new BoundedOutput(RG_MAX_STDERR_CHARS)
  stderr.capture(child.stderr)
  const settled = new Promise<{ code: number | null; error?: Error }>(
    (resolve) =>
    {
      child.once('error', (error) => resolve({ code: null, error }))
      child.once('close', (code) => resolve({ code }))
    }
  )
  let listed = false
  try
  {
    let rest = ''
    child.stdout.setEncoding('utf8')
    for await (const chunk of child.stdout)
    {
      const names = (rest + (chunk as string)).split('\0')
      rest = names.pop()!
      listed ||= names.length > 0
      yield* names
    }
    const { code, error } = await settled
    signal?.throwIfAborted()
    if (isMissing(error))
    {
      throw new Error(
        `Listing the files in ${folder} without git needs ripgrep (rg), which is not installed: https://github.com/BurntSushi/ripgrep#installation`
      )
    }
    if (error) throw error
    // 1 means no files, & 2 after some files means a folder it could not read
    if (code === 0 || code === 1 || (code === 2 && listed)) return
    throw new Error(
      `rg could not list the files in ${folder}: ${stderr.toString().trim() || `exit code ${String(code)}`}`
    )
  }
  finally
  {
    child.kill()
  }
}

async function* iterateWalkedProjectFiles(
  cwd: string,
  options: ProjectFileWalkerOptions
): AsyncGenerator<ProjectFile>
{
  let folder: string
  try
  {
    folder = await realpath(cwd)
  }
  catch (error)
  {
    if (isMissing(error)) return
    throw error
  }
  if (options.maxFiles !== undefined && options.maxFiles <= 0) return

  const ignored = createIgnoredEntrySet(options.ignoredEntries)
  let yielded = 0
  for await (const name of walkWithRipgrep(
    folder,
    ignored,
    hiddenFileNames(options),
    options.signal
  ))
  {
    const path = formatProjectPath(folder, join(folder, name))
    if (options.includePath && !options.includePath(path)) continue

    const file = await statProjectFile(cwd, path, options)
    if (!file) continue
    yield file
    if (++yielded === options.maxFiles) return
  }
}

// lazily yield project files so consumers can stop before walking the whole repo
export async function* iterateProjectFiles(
  cwd: string,
  options: ProjectFileWalkerOptions = {}
): AsyncGenerator<ProjectFile>
{
  options.signal?.throwIfAborted()
  // prefer git's ignore-aware listing and fall back to a walk outside a repo
  const gitPaths = await listGitProjectPaths(cwd, options.signal)
  if (gitPaths)
  {
    yield* iterateGitProjectFiles(cwd, gitPaths, options)
    return
  }

  yield* iterateWalkedProjectFiles(cwd, options)
}

export async function collectProjectFiles(
  cwd: string,
  options: ProjectFileWalkerOptions = {}
): Promise<ProjectFile[]>
{
  const files: ProjectFile[] = []
  for await (const file of iterateProjectFiles(cwd, options))
  {
    options.signal?.throwIfAborted()
    files.push(file)
  }
  options.signal?.throwIfAborted()
  return files
}
