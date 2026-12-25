// src/tools/path-policy.ts
// classify tool arguments that require workspace-path approval or touch protected paths

import { existsSync, realpathSync, type BigIntStats } from 'node:fs'
import { lstat, readlink, realpath, stat } from 'node:fs/promises'
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveMcpConfig } from '../config/mcp.js'
import { resolveWorkspacePath } from '../shared/workspace-path.js'
import { agentsHomePath } from '../utils/agents-home.js'
import { coralHomePath, userHome } from '../utils/coral-home.js'
import { revisionPaths } from '../utils/git.js'
import { tryParseJson } from '../utils/json.js'
import { isPathInsideProject } from '../utils/path-containment.js'
import { getBuiltInToolRegistration } from './catalog.js'

const POLICY_FILE = '.coral.json'
const URL_SCHEME_PATTERN = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//

// more links in a row than any system follows
const MAX_LINK_HOPS = 40

// file tools whose writes can turn edit authority into standing shell
// authority when aimed at git internals or Coral's own control files
const PROTECTED_WRITE_TOOLS: ReadonlySet<string> = new Set([
  'write_file',
  'edit_file',
])

// a JSON-string array is read the way validateToolArgs coerces it, so the
// gate sees the same paths the tool later receives
function toolPathArgs(
  toolName: string,
  args: Record<string, unknown>
): string[]
{
  const rule = getBuiltInToolRegistration(toolName)?.workspacePath
  if (!rule) return []

  let value = args[rule.argument]
  if (rule.argument === 'paths' && typeof value === 'string')
  {
    const parsed = tryParseJson(value)
    if (Array.isArray(parsed)) value = parsed
  }
  return (Array.isArray(value) ? value : [value]).flatMap(pathArgText)
}

// schema validation coerces numbers & booleans to strings before the tool
// runs, so the policy must see them as the same paths
function pathArgText(value: unknown): string[]
{
  if (typeof value === 'string') return [value]
  if (typeof value === 'number' || typeof value === 'boolean')
    return [String(value)]
  return []
}

// the workspace inside its repo, as git's own --show-prefix gives it, found w/o
// a git process; a wrong guess only fails closed, since the tool asks git
function workspacePrefix(cwd: string): string
{
  let real: string
  try
  {
    real = realpathSync.native(cwd)
  }
  catch
  {
    return ''
  }
  for (let dir = real; ; dir = dirname(dir))
  {
    if (existsSync(join(dir, '.git')))
      return relative(dir, real).split(sep).join('/')
    if (dirname(dir) === dir) return ''
  }
}

// paths a git revision names, such as 'HEAD:../other/a.ts'
function toolRevisionPaths(
  toolName: string,
  args: Record<string, unknown>,
  cwd: string
): string[]
{
  const rule = getBuiltInToolRegistration(toolName)?.workspacePath
  const ref = rule?.revisionArgument ? args[rule.revisionArgument] : undefined
  return typeof ref === 'string' && ref.includes(':')
    ? revisionPaths(ref, workspacePrefix(cwd)).paths
    : []
}

export function requiresWorkspacePathApproval(
  toolName: string,
  args: Record<string, unknown>,
  cwd: string
): boolean
{
  const paths = [
    ...toolPathArgs(toolName, args),
    ...toolRevisionPaths(toolName, args, cwd),
  ]
  return paths.some(
    (rawPath) => !resolveWorkspacePath(cwd, rawPath).isInsideWorkspace
  )
}

// ~/.coral.json is read by loadUserConfig in src/config/project-config.ts;
// CORAL_HOME stays first for isInsideProtectedRoot
function protectedRoots(): string[]
{
  return [coralHomePath(), agentsHomePath(), join(userHome(), '.coral.json')]
}

// win32 drops trailing dots and spaces from each name, so `.coral.json.`
// opens `.coral.json`; a name made only of them is left alone
function foldWin32Segment(segment: string): string
{
  if (process.platform !== 'win32') return segment
  const trimmed = segment.replace(/[. ]+$/, '')
  return trimmed === '' ? segment : trimmed
}

// git internals, or a policy file in any folder, since a task can start in a
// subfolder & read the one there
function hasProtectedSegment(path: string): boolean
{
  return path
    .split(sep)
    .some(
      (segment) =>
        foldWin32Segment(segment).toLowerCase() === '.git' ||
        foldPathCase(segment) === POLICY_FILE
    )
}

// darwin and win32 volumes ignore case by default, so a case variant of a root
// that does not exist yet must still match it. upper case first, since such a
// disk also reads the long s (U+017F) as an 's'
function foldPathCase(path: string): string
{
  const folds = process.platform === 'darwin' || process.platform === 'win32'
  const trimmed = path.split(sep).map(foldWin32Segment).join(sep)
  return folds ? trimmed.toUpperCase().toLowerCase() : trimmed
}

// a task worktree sits at CORAL_HOME/jobs/<id>/worktree (jobDirectory in
// src/jobs/store.ts) and keeps its own files writable; no other workspace
// nested in a protected root gets that carve-out
function isJobWorktree(coralHome: string, cwd: string): boolean
{
  const jobsRoot = join(coralHome, 'jobs')
  if (!isPathInsideProject(jobsRoot, cwd)) return false
  const segments = relative(jobsRoot, cwd).split(sep)
  return segments.length === 2 && segments[1] === 'worktree'
}

// roots[0] is CORAL_HOME, the only root that can hold a task worktree
function isInsideProtectedRoot(
  path: string,
  cwd: string,
  roots: readonly string[]
): boolean
{
  const [foldedPath, foldedCwd] = [foldPathCase(path), foldPathCase(cwd)]
  const foldedRoots = roots.map(foldPathCase)
  if (!foldedRoots.some((root) => isPathInsideProject(root, foldedPath)))
    return false
  return !(
    isJobWorktree(foldedRoots[0], foldedCwd) &&
    isPathInsideProject(foldedCwd, foldedPath)
  )
}

interface CanonicalPath
{
  // real path of the nearest existing entry at or above the path
  anchor: string
  // anchor joined with the missing tail
  path: string
}

function isAbsentEntry(err: unknown): boolean
{
  const code = (err as NodeJS.ErrnoException).code
  return code === 'ENOENT' || code === 'ENOTDIR'
}

// realpath of the nearest existing entry plus the missing tail, so a path that
// does not exist yet keeps its name under its real parent; a dangling link or
// unreadable entry yields null
async function canonicalPath(path: string): Promise<CanonicalPath | null>
{
  const tail: string[] = []
  let current = path
  while (true)
  {
    try
    {
      await lstat(current)
      break
    }
    catch (err)
    {
      if (!isAbsentEntry(err)) return null
    }
    const parent = dirname(current)
    if (parent === current) return null
    tail.unshift(basename(current))
    current = parent
  }
  const anchor = await realpath(current).catch(() => null)
  return anchor === null ? null : { anchor, path: join(anchor, ...tail) }
}

function sameEntry(
  left: BigIntStats | null,
  right: BigIntStats | null
): boolean
{
  return (
    left !== null &&
    right !== null &&
    left.dev === right.dev &&
    left.ino === right.ino
  )
}

// macOS firmlinks (/System/Volumes/Data/Users/...) name the same directory as
// /Users/... without being links, so realpath can keep both spellings; an
// ancestor of the target that is a root's anchor by device and inode rebases
// the target onto that root's spelling
async function aliasSpellings(
  target: CanonicalPath,
  roots: readonly (CanonicalPath | null)[]
): Promise<string[]>
{
  const identity = (path: string) =>
    stat(path, { bigint: true }).catch(() => null)
  const rootIds = await Promise.all(
    roots.map((root) => (root ? identity(root.anchor) : null))
  )
  const spellings: string[] = []
  for (let dir = target.anchor; ; dir = dirname(dir))
  {
    const dirId = await identity(dir)
    roots.forEach((root, index) =>
    {
      if (root && root.anchor !== dir && sameEntry(dirId, rootIds[index]!))
        spellings.push(join(root.anchor, relative(dir, target.path)))
    })
    if (dirname(dir) === dir) return spellings
  }
}

// true when path is, sits in, or completes a git dir of any name, such as a
// bare hub or --separate-git-dir. git accepts a folder holding HEAD plus
// objects & refs, or HEAD plus commondir
async function isInsideGitDir(path: string): Promise<boolean>
{
  for (let dir = dirname(path); ; dir = dirname(dir))
  {
    const written = foldPathCase(relative(dir, path).split(sep)[0]!)
    const has = async (name: string) =>
      written === foldPathCase(name) || (await entryExists(join(dir, name)))
    if (
      (await has('HEAD')) &&
      ((await has('commondir')) ||
        ((await has('objects')) && (await has('refs'))))
    )
    {
      return true
    }
    // a checkout's own files stay ordinary even inside a bare repo folder
    if (dirname(dir) === dir || (await entryExists(join(dir, '.git'))))
    {
      return false
    }
  }
}

function entryExists(path: string): Promise<boolean>
{
  return lstat(path).then(
    () => true,
    () => false
  )
}

// if .coral.json is a dangling link, follow it to its target so creating that
// target directly cannot silently activate a new policy
async function canonicalPolicyTarget(
  policy: string
): Promise<CanonicalPath | null>
{
  let path = policy
  for (let hop = 0; hop < MAX_LINK_HOPS; hop++)
  {
    const target = await canonicalPath(path)
    if (target) return target
    const [dir, link] = await Promise.all([
      realpath(dirname(path)).catch(() => null),
      readlink(path).catch(() => null),
    ])
    if (dir === null || link === null) return null
    path = resolve(dir, link)
  }
  return null
}

// extract a file path from an MCP argument (including --flag=value), resolved
// against the server's launchCwd; bare flags and non-file URLs are skipped
function mcpArgPath(rawArg: string, launchCwd: string): string | undefined
{
  let token = rawArg
  if (token.startsWith('-'))
  {
    const equals = token.indexOf('=')
    if (equals === -1) return undefined
    token = token.slice(equals + 1)
  }
  if (!token || token === '.' || token === '..') return undefined
  if (token.startsWith('file://'))
  {
    try
    {
      return resolve(fileURLToPath(token))
    }
    catch
    {
      return undefined
    }
  }
  // `bash start` runs a file too, so a bare word counts; a word that is not a
  // file, such as a subcommand, names a path that nobody writes
  return URL_SCHEME_PATTERN.test(token) ? undefined : resolve(launchCwd, token)
}

// collect configured MCP server commands and script/config arguments from
// ~/.coral.json without launching servers or failing on a broken config file
function configuredMcpFiles(): string[]
{
  const files = new Set<string>()
  for (const server of resolveMcpConfig().servers)
  {
    if (isAbsolute(server.command)) files.add(resolve(server.command))
    for (const arg of server.args)
    {
      const file = mcpArgPath(arg, server.launchCwd)
      if (file) files.add(file)
    }
  }
  return [...files]
}

// lexical and canonical views both count, so a symlink to .git/config is
// judged by its real target and a root that does not exist yet still matches
// through a linked or firmlinked ancestor; an unresolvable path fails closed
async function isProtectedPath(path: string, cwd: string): Promise<boolean>
{
  const roots = protectedRoots()
  if (hasProtectedSegment(path) || isInsideProtectedRoot(path, cwd, roots))
    return true

  const mcpFiles = configuredMcpFiles()
  const foldedPath = foldPathCase(path)
  if (mcpFiles.some((file) => foldPathCase(file) === foldedPath)) return true

  const [target, realCwd, realPolicy, realRoots, realMcpFiles] =
    await Promise.all([
      canonicalPath(path),
      canonicalPath(cwd),
      canonicalPolicyTarget(join(cwd, POLICY_FILE)),
      Promise.all(roots.map(canonicalPath)),
      Promise.all(mcpFiles.map(canonicalPolicyTarget)),
    ])
  if (target === null || hasProtectedSegment(target.path)) return true
  if (await isInsideGitDir(target.path)) return true

  const rootPaths = realRoots.map((root, index) => root?.path ?? roots[index]!)
  const cwdPath = realCwd?.path ?? cwd
  const protectedFiles = [realPolicy, ...realMcpFiles].filter(
    (file): file is CanonicalPath => file !== null
  )
  const foldedFiles = new Set(
    protectedFiles.map((file) => foldPathCase(file.path))
  )
  // include workspace, policy & MCP script anchors so macOS firmlinks match too
  const spellings = [
    target.path,
    ...(await aliasSpellings(target, [
      ...realRoots,
      realCwd,
      ...protectedFiles,
    ])),
  ]
  return spellings.some(
    (spelling) =>
      foldedFiles.has(foldPathCase(spelling)) ||
      isInsideProtectedRoot(spelling, cwdPath, rootPaths)
  )
}

// true when a file-tool write targets a git dir of any name, CORAL_HOME,
// AGENTS_HOME, a .coral.json, or a configured MCP server file; such calls
// always prompt & no grant or auto mode covers them
export async function touchesProtectedPath(
  toolName: string,
  args: Record<string, unknown>,
  cwd: string
): Promise<boolean>
{
  if (!PROTECTED_WRITE_TOOLS.has(toolName)) return false
  const checks = toolPathArgs(toolName, args).map((rawPath) =>
    isProtectedPath(resolveWorkspacePath(cwd, rawPath).path, cwd)
  )
  return (await Promise.all(checks)).some(Boolean)
}
