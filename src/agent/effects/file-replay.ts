// src/agent/effects/file-replay.ts
// reverse or reapply one turn's file edits

import { mkdir, readlink, realpath, rm } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { toErrorMessage } from '../../utils/errors.js'
import { flattenUntrustedText } from '../../utils/untrusted-text.js'
import {
  createRegularFile,
  overwriteRegularFile,
  readOptionalPreviousTextFile,
} from '../../utils/file-read.js'
import { checkWorkspacePath } from '../../shared/workspace-path.js'
import type { UndoFileChange } from '../../types/undo.js'

const MAX_LINK_HOPS = 40

type ReplayDirection = 'undo' | 'redo'

interface NetChange
{
  path: string
  before: string | null
  after: string
}

interface ReplayOptions
{
  cwd: string
  signal?: AbortSignal
}

interface ReplayChange extends NetChange
{
  resolvedPath: string
  // workspace root later opens must stay inside
  root?: string
}

// one file this replay changed; null means the file does not exist
interface AppliedChange
{
  path: string
  root?: string
  from: string | null
  to: string | null
}

// one key per file on disk, so edits through a link or another spelling of the
// name count as the same file; an absent one goes by its nearest real folder
async function fileIdentity(path: string, hops = 0): Promise<string>
{
  try
  {
    return await realpath(path)
  }
  catch
  {
    // a link whose target the undo removed still names that target
    const target = await readlink(path).catch(() => null)
    if (target !== null && hops < MAX_LINK_HOPS)
    {
      return fileIdentity(resolve(dirname(path), target), hops + 1)
    }
    const parent = dirname(path)
    return parent === path
      ? path
      : join(await fileIdentity(parent, hops), basename(path))
  }
}

// one change per file; when a later "before" is not the earlier "after",
// something else wrote in between & the net change would silently drop that
async function mergeFileChanges(
  changes: UndoFileChange[],
  direction: ReplayDirection,
  options: ReplayOptions
): Promise<{ ok: true; changes: NetChange[] } | { ok: false; error: string }>
{
  const byFile = new Map<string, NetChange>()

  for (const change of changes)
  {
    options.signal?.throwIfAborted()
    const file = await fileIdentity(resolve(options.cwd, change.path))
    const current = byFile.get(file)
    if (!current)
    {
      byFile.set(file, { ...change })
    }
    else if (change.before === current.after)
    {
      current.after = change.after
    }
    else
    {
      return {
        ok: false,
        error: `Cannot ${direction} ${change.path}: file changed outside Coral or by a command between two edits in this turn`,
      }
    }
  }

  return {
    ok: true,
    changes: [...byFile.values()].filter(
      (change) => change.before !== change.after
    ),
  }
}

// snapshots are strict UTF-8 under the text read limit, so a lossy, oversized,
// or non-regular current file is an error; rewriting it would lose its bytes
async function readCurrentFile(
  change: ReplayChange,
  signal?: AbortSignal
): Promise<{
  exists: boolean
  content: string
  error?: string
}>
{
  const read = await readOptionalPreviousTextFile(change.resolvedPath, {
    root: change.root,
    signal,
  })
  if (!read.ok) return { exists: false, content: '', error: read.message }
  if (read.lossy)
  {
    return { exists: true, content: '', error: 'file is not valid UTF-8' }
  }
  return { exists: read.existed, content: read.content }
}

async function validateReplayPaths(
  changes: NetChange[],
  options: ReplayOptions
): Promise<
  { ok: true; changes: ReplayChange[] } | { ok: false; error: string }
>
{
  const replayChanges: ReplayChange[] = []

  for (const change of changes)
  {
    options.signal?.throwIfAborted()
    const allowed = await checkWorkspacePath(options.cwd, change.path, false)
    options.signal?.throwIfAborted()
    if (!allowed.ok)
    {
      return {
        ok: false,
        error: allowed.error ?? `Cannot access ${change.path}`,
      }
    }
    replayChanges.push({
      ...change,
      resolvedPath: allowed.path,
      root: allowed.root,
    })
  }

  return { ok: true, changes: replayChanges }
}

function changedOutsideError(
  change: ReplayChange,
  direction: ReplayDirection
): string
{
  return `Cannot ${direction} ${change.resolvedPath}: file changed outside Coral`
}

// why the file on disk is not the one this replay starts from, or null
async function findMismatch(
  change: ReplayChange,
  direction: ReplayDirection,
  signal?: AbortSignal
): Promise<string | null>
{
  signal?.throwIfAborted()
  const expected = direction === 'undo' ? change.after : change.before
  const current = await readCurrentFile(change, signal)
  signal?.throwIfAborted()
  if (current.error)
  {
    return `Cannot read ${change.resolvedPath}: ${current.error}`
  }
  if (!current.exists)
  {
    return expected === null
      ? null
      : `Cannot ${direction} ${change.resolvedPath}: file is missing`
  }
  return current.content === expected
    ? null
    : changedOutsideError(change, direction)
}

async function preflightChanges(
  changes: ReplayChange[],
  direction: ReplayDirection,
  signal?: AbortSignal
): Promise<string | null>
{
  for (const change of changes)
  {
    const mismatch = await findMismatch(change, direction, signal)
    if (mismatch) return mismatch
  }

  return null
}

// take one file from one text to another; every write checks that the file
// still holds `from`, so a save made in the meantime is refused, not lost
async function moveFile(
  { path, root, from, to }: AppliedChange,
  changedMessage: string,
  signal?: AbortSignal
): Promise<void>
{
  if (to === null)
  {
    await rm(path, { force: true })
    return
  }
  if (from === null)
  {
    await mkdir(dirname(path), { recursive: true })
    signal?.throwIfAborted()
    await createRegularFile(path, to, signal)
    return
  }
  await overwriteRegularFile(path, to, {
    root,
    signal,
    original: from,
    changedMessage,
  })
}

async function applyChanges(
  changes: ReplayChange[],
  direction: ReplayDirection,
  signal?: AbortSignal
): Promise<{ ok: true; files: number } | { ok: false; error: string }>
{
  const applied: AppliedChange[] = []
  try
  {
    for (const change of changes)
    {
      // the file may have moved on since the preflight
      const mismatch = await findMismatch(change, direction, signal)
      if (mismatch) throw new Error(mismatch)

      const undo = direction === 'undo'
      const move: AppliedChange = {
        path: change.resolvedPath,
        root: change.root,
        from: undo ? change.after : change.before,
        to: undo ? change.before : change.after,
      }
      await moveFile(move, changedOutsideError(change, direction), signal)
      // a failed write puts its own file back, so roll back finished ones only
      applied.push(move)
      signal?.throwIfAborted()
    }
  }
  catch (err)
  {
    const rollbackError = await rollbackAppliedChanges(applied)
    if (rollbackError)
    {
      return {
        ok: false,
        error: `${toErrorMessage(err)}; rollback failed: ${rollbackError}`,
      }
    }
    return { ok: false, error: toErrorMessage(err) }
  }

  return { ok: true, files: applied.length }
}

// put replayed files back, leaving any that someone saved since
async function rollbackAppliedChanges(
  applied: AppliedChange[]
): Promise<string | null>
{
  let firstError: string | null = null
  for (const { path, root, from, to } of applied.reverse())
  {
    const changed = `${path} changed outside Coral`
    try
    {
      if (from === null)
      {
        const current = await readOptionalPreviousTextFile(path, { root })
        if (!current.ok) throw new Error(current.message)
        if (!current.existed) continue
        if (current.content !== to) throw new Error(changed)
      }
      await moveFile({ path, root, from: to, to: from }, changed)
    }
    catch (err)
    {
      firstError ??= toErrorMessage(err)
    }
  }

  return firstError
}

async function replayFileChanges(
  changes: UndoFileChange[],
  direction: ReplayDirection,
  options: ReplayOptions
): Promise<{ ok: true; changedFiles: number } | { ok: false; error: string }>
{
  const result = await tryReplay(changes, direction, options)
  // errors name files, & a file name can hold line breaks or terminal codes
  return result.ok
    ? result
    : { ok: false, error: flattenUntrustedText(result.error) }
}

async function tryReplay(
  changes: UndoFileChange[],
  direction: ReplayDirection,
  options: ReplayOptions
): Promise<{ ok: true; changedFiles: number } | { ok: false; error: string }>
{
  try
  {
    options.signal?.throwIfAborted()
    const merged = await mergeFileChanges(changes, direction, options)
    if (!merged.ok) return merged
    const validated = await validateReplayPaths(merged.changes, options)
    if (!validated.ok) return validated

    const preflightError = await preflightChanges(
      validated.changes,
      direction,
      options.signal
    )
    if (preflightError) return { ok: false, error: preflightError }

    const applied = await applyChanges(
      validated.changes,
      direction,
      options.signal
    )
    if (!applied.ok) return applied

    return { ok: true, changedFiles: applied.files }
  }
  catch (error)
  {
    return { ok: false, error: toErrorMessage(error) }
  }
}

export function revertFileChanges(
  changes: UndoFileChange[],
  options: ReplayOptions
): Promise<{ ok: true; changedFiles: number } | { ok: false; error: string }>
{
  return replayFileChanges(changes, 'undo', options)
}

export function applyFileChanges(
  changes: UndoFileChange[],
  options: ReplayOptions
): Promise<{ ok: true; changedFiles: number } | { ok: false; error: string }>
{
  return replayFileChanges(changes, 'redo', options)
}
