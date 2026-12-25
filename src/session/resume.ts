// src/session/resume.ts
// session resume target resolution

import { isSessionInUse } from './lease.js'
import {
  findNewestSession,
  findSessionFile,
  listSessions,
  loadSession,
} from './store.js'
import {
  isValidSessionId,
  type SessionData,
  type SessionMeta,
} from './types.js'
import { realpathSync, statSync } from 'node:fs'
import { resolve } from 'node:path'

export function isSessionDirectory(cwd: string): boolean
{
  try
  {
    return statSync(cwd).isDirectory()
  }
  catch
  {
    return false
  }
}

// gone for certain; a folder that only cannot be read right now may come back
export function isSessionDirectoryGone(cwd: string): boolean
{
  try
  {
    return !statSync(cwd).isDirectory()
  }
  catch (error)
  {
    const code = (error as NodeJS.ErrnoException).code
    return code === 'ENOENT' || code === 'ENOTDIR'
  }
}

export function sameWorkspace(left: string, right: string): boolean
{
  const normalize = (path: string) =>
  {
    try
    {
      // native gives the case on disk, so 'app' & 'App' are one folder on a Mac
      return realpathSync.native(path)
    }
    catch
    {
      return resolve(path)
    }
  }
  return normalize(left) === normalize(right)
}

export type ResumeSessionResolution =
  | { type: 'target'; session: SessionMeta; reboundFrom?: string }
  | { type: 'current'; session: SessionMeta }
  | { type: 'unavailable'; session: SessionMeta }
  // another live process holds it, so nothing done here could be saved
  | { type: 'in_use'; session: SessionMeta }
  // the file exists but does not load, so the conversation may not be lost
  | { type: 'damaged'; requestedId: string; path: string }
  | { type: 'empty' }
  | { type: 'not_found'; requestedId: string }
  | { type: 'ambiguous'; requestedId: string; matches: SessionMeta[] }

export interface ResolveResumeSessionOptions
{
  cwd?: string
  // move an explicit session here only when its stored folder is gone
  rebindMissingCwd?: string
  requestedId?: string
  currentSessionId?: string | null
  allowPrefix?: boolean
  requireExistingCwd?: boolean
  canResumeInCwd?: (cwd: string) => boolean
}

export interface ResolveResumeSessionCandidatesOptions extends ResolveResumeSessionOptions
{
  sessions: SessionMeta[]
  loadSessionById?: (id: string) => SessionData | undefined
}

function asResolution(
  session: SessionMeta,
  currentSessionId: string | null | undefined,
  requireExistingCwd: boolean,
  canResumeInCwd: (cwd: string) => boolean,
  rebindMissingCwd?: string
): ResumeSessionResolution
{
  if (session.id === currentSessionId) return { type: 'current', session }
  let target: { session: SessionMeta; reboundFrom?: string } = { session }
  if (requireExistingCwd && !canResumeInCwd(session.cwd))
  {
    if (
      !rebindMissingCwd ||
      !isSessionDirectoryGone(session.cwd) ||
      !canResumeInCwd(rebindMissingCwd)
    )
    {
      return { type: 'unavailable', session }
    }
    target = {
      session: { ...session, cwd: rebindMissingCwd },
      reboundFrom: session.cwd,
    }
  }
  if (isSessionInUse(session.id)) return { type: 'in_use', session }
  return { type: 'target', ...target }
}

export function resolveResumeSessionFromCandidates({
  requestedId,
  cwd,
  rebindMissingCwd,
  currentSessionId,
  allowPrefix = false,
  requireExistingCwd = false,
  canResumeInCwd = isSessionDirectory,
  sessions,
  loadSessionById = loadSession,
}: ResolveResumeSessionCandidatesOptions): ResumeSessionResolution
{
  const normalizedId = requestedId?.trim() ?? ''

  if (!normalizedId)
  {
    // sessions open elsewhere are passed over & named only when all are held
    let held: SessionMeta | undefined
    for (const session of sessions)
    {
      if (
        session.id === currentSessionId ||
        session.messageCount === 0 ||
        (cwd && !sameWorkspace(session.cwd, cwd)) ||
        (requireExistingCwd && !canResumeInCwd(session.cwd))
      )
        continue
      if (!isSessionInUse(session.id)) return { type: 'target', session }
      held ??= session
    }
    return held ? { type: 'in_use', session: held } : { type: 'empty' }
  }

  const exact = sessions.find((session) => session.id === normalizedId)
  if (exact)
    return asResolution(
      exact,
      currentSessionId,
      requireExistingCwd,
      canResumeInCwd,
      rebindMissingCwd
    )

  const onDisk = loadSessionById(normalizedId)
  if (onDisk?.meta)
    return asResolution(
      onDisk.meta,
      currentSessionId,
      requireExistingCwd,
      canResumeInCwd,
      rebindMissingCwd
    )

  if (allowPrefix)
  {
    const matches = sessions.filter((session) =>
      session.id.startsWith(normalizedId)
    )

    if (matches.length === 1)
      return asResolution(
        matches[0]!,
        currentSessionId,
        requireExistingCwd,
        canResumeInCwd,
        rebindMissingCwd
      )
    if (matches.length > 1)
    {
      return { type: 'ambiguous', requestedId: normalizedId, matches }
    }
  }

  const path = findSessionFile(normalizedId)
  return path
    ? { type: 'damaged', requestedId: normalizedId, path }
    : { type: 'not_found', requestedId: normalizedId }
}

export async function resolveResumeSession(
  options: ResolveResumeSessionOptions & { signal?: AbortSignal } = {}
): Promise<ResumeSessionResolution>
{
  const normalizedId = options.requestedId?.trim() ?? ''
  // bare resume only needs the newest usable body, not every saved file
  if (!normalizedId)
  {
    let held: SessionMeta | undefined
    const newest = await findNewestSession((session) =>
    {
      const resolution = resolveResumeSessionFromCandidates({
        ...options,
        sessions: [session],
      })
      if (resolution.type === 'target') return true
      if (resolution.type === 'in_use') held ??= resolution.session
      return false
    }, options.signal)
    options.signal?.throwIfAborted()
    if (newest) return { type: 'target', session: newest }
    return held ? { type: 'in_use', session: held } : { type: 'empty' }
  }
  // a full id names one file, so the others need no reading
  const sessions = isValidSessionId(normalizedId)
    ? []
    : await listSessions({ signal: options.signal })
  options.signal?.throwIfAborted()
  return resolveResumeSessionFromCandidates({
    ...options,
    sessions,
  })
}
