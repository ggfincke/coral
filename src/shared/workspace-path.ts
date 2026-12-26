// src/shared/workspace-path.ts
// workspace containment and symlink checks

import { realpathSync } from 'node:fs'
import { lstat, realpath, stat } from 'node:fs/promises'
import { basename, dirname, join, relative } from 'node:path'
import { resolvePath } from '../cwd.js'
import { isPathInsideProject } from '../utils/path-containment.js'
import { revealUntrustedText } from '../utils/untrusted-text.js'

export interface ResolvedWorkspacePath
{
  path: string
  isInsideWorkspace: boolean
}

export interface WorkspacePathCheck
{
  ok: boolean
  path: string
  error?: string
  // set when the path was confined to the workspace; later opens pass it as
  // their root so a link swapped in after this check fails closed
  root?: string
  // the full target checked for confinement, including any missing tail
  target?: string
}

// a leading ~ is never shell-expanded here, so it would name a literal dir
const HOME_SHORTHAND = /^~(?:\/|$)/

async function realpathIfExists(path: string): Promise<string | null>
{
  try
  {
    return await realpath(path)
  }
  catch
  {
    return null
  }
}

function isAbsentEntry(err: unknown): boolean
{
  const code = (err as NodeJS.ErrnoException).code
  return code === 'ENOENT' || code === 'ENOTDIR'
}

export interface CanonicalPath
{
  // real path of the nearest existing entry at or above the path
  anchor: string
  // anchor joined with the missing tail
  path: string
}

// lstat counts a dangling link as present, so it fails closed instead of
// falling back to its parent. missing files keep their names under the anchor
export async function canonicalPath(
  path: string
): Promise<CanonicalPath | null>
{
  const tail: string[] = []
  let current = path
  while (true)
  {
    try
    {
      await lstat(current)
      const anchor = await realpathIfExists(current)
      return anchor === null ? null : { anchor, path: join(anchor, ...tail) }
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
}

// a workspace opened through a link, or in another case on a disk that ignores
// case, has a second name: the one on disk. a path spelled that way is inside
// too, so give it the workspace's own spelling
function workspaceSpelling(cwd: string, path: string): string
{
  if (isPathInsideProject(cwd, path)) return path
  try
  {
    const real = realpathSync.native(cwd)
    return isPathInsideProject(real, path)
      ? join(cwd, relative(real, path))
      : path
  }
  catch
  {
    return path
  }
}

async function isGone(path: string): Promise<boolean>
{
  return stat(path).then(
    () => false,
    (err: unknown) => isAbsentEntry(err)
  )
}

export function resolveWorkspacePath(
  cwd: string,
  rawPath: string | undefined
): ResolvedWorkspacePath
{
  const path = workspaceSpelling(cwd, resolvePath(rawPath ?? '.', cwd))
  return {
    path,
    isInsideWorkspace: isPathInsideProject(cwd, path),
  }
}

export async function checkWorkspacePath(
  cwd: string,
  rawPath: string | undefined,
  allowOutsideWorkspace: boolean
): Promise<WorkspacePathCheck>
{
  const resolved = resolveWorkspacePath(cwd, rawPath)
  if (rawPath !== undefined && HOME_SHORTHAND.test(rawPath))
  {
    return {
      ok: false,
      path: resolved.path,
      error: `Paths starting with ~ are not expanded; use an absolute path: ${rawPath}`,
    }
  }

  if (allowOutsideWorkspace)
  {
    return { ok: true, path: resolved.path }
  }

  if (!resolved.isInsideWorkspace)
  {
    return {
      ok: false,
      path: resolved.path,
      error: `Access outside workspace requires approval: ${resolved.path}`,
    }
  }

  const [realCwd, realTarget] = await Promise.all([
    realpathIfExists(cwd),
    canonicalPath(resolved.path),
  ])

  // fail closed when real paths cannot prove the target remains in the
  // workspace, including a dangling link whose target a write would create
  if (!realCwd || !realTarget)
  {
    const gone = !realCwd && (await isGone(cwd))
    return {
      ok: false,
      path: resolved.path,
      error: gone
        ? `workspace no longer exists: ${cwd}`
        : `Cannot resolve ${resolved.path} inside the workspace (dangling symlink or unreadable path)`,
    }
  }
  if (!isPathInsideProject(realCwd, realTarget.anchor))
  {
    return {
      ok: false,
      path: resolved.path,
      error: `Access outside workspace through symlink is not allowed: ${resolved.path}`,
    }
  }

  return { ok: true, path: resolved.path, root: cwd, target: realTarget.path }
}

// approval and execution share the same target, even for an approved outside
// write. keep the workspace spelling for undo & the request spelling for display
export async function checkWritePath(
  cwd: string,
  rawPath: string | undefined,
  allowOutsideWorkspace: boolean,
  previewResolvedPath?: string | null
)
{
  const allowed = await checkWorkspacePath(cwd, rawPath, allowOutsideWorkspace)
  if (!allowed.ok) return { ok: false as const, error: allowed.error }
  const { path, root } = allowed
  const target = allowed.target ?? (await canonicalPath(path))?.path
  if (!target)
  {
    return {
      ok: false as const,
      error: `Cannot resolve ${formatWritePath(path)}`,
    }
  }
  const requested = resolvePath(rawPath ?? '.', cwd)
  const resolvedPath = target === requested ? null : target
  if (
    previewResolvedPath !== undefined &&
    previewResolvedPath !== resolvedPath
  )
  {
    return {
      ok: false as const,
      error: `Refusing to change ${formatWritePath(requested)}: target changed since the preview.`,
    }
  }
  return {
    ok: true as const,
    path,
    root,
    target,
    requested,
    link: resolvedPath ? { resolvedPath } : {},
  }
}

// keep filenames on one row without hiding control or formatting characters
export function formatWritePath(
  requested: string,
  resolvedPath?: string
): string
{
  const show = (path: string) =>
    revealUntrustedText(
      /\p{Cc}| -> |^\s|\s$/u.test(path) ? JSON.stringify(path) : path
    )
  return resolvedPath
    ? `${show(requested)} -> ${show(resolvedPath)}`
    : show(requested)
}
