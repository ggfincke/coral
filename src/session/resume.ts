// src/session/resume.ts
// session resume target resolution

import { isSessionInUse } from './lease.js'
import { findSessionFile, listSessions, loadSession } from './store.js'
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

export function sameWorkspace(left: string, right: string): boolean
{
  const normalize = (path: string) =>
  {
    try
    {
      return realpathSync(path)
    }
    catch
    {
      return resolve(path)
    }
  }
  return normalize(left) === normalize(right)
}

export type ResumeSessionResolution =
  | { type: 'target'; session: SessionMeta }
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
  canResumeInCwd: (cwd: string) => boolean
): ResumeSessionResolution
{
  if (session.id === currentSessionId) return { type: 'current', session }
  if (requireExistingCwd && !canResumeInCwd(session.cwd))
  {
    return { type: 'unavailable', session }
  }
  if (isSessionInUse(session.id)) return { type: 'in_use', session }
  return { type: 'target', session }
}

export function resolveResumeSessionFromCandidates({
  requestedId,
  cwd,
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
      canResumeInCwd
    )

  const onDisk = loadSessionById(normalizedId)
  if (onDisk?.meta)
    return asResolution(
      onDisk.meta,
      currentSessionId,
      requireExistingCwd,
      canResumeInCwd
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
        canResumeInCwd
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
  // a full id names one file, so the others need no reading
  const sessions = isValidSessionId(options.requestedId?.trim() ?? '')
    ? []
    : await listSessions({ signal: options.signal })
  options.signal?.throwIfAborted()
  return resolveResumeSessionFromCandidates({
    ...options,
    sessions,
  })
}
