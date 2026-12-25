// src/session/store.ts
// session persistence and resume

import {
  chmodSync,
  constants,
  copyFileSync,
  existsSync,
  statSync,
  type BigIntStats,
} from 'node:fs'
import {
  acquireSessionLease,
  releaseSessionLease,
  withSessionWriteLock,
  type SessionLease,
  type SessionLeaseOwnership,
} from './lease.js'
import { SessionPersistenceError, sessionWriteError } from './errors.js'
import type { ProcessSessionRuntimeIdentity } from './types.js'
import fs from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { randomBytes } from 'node:crypto'
import type { OllamaMessage } from '../types/inference.js'
import type { TodoItem } from '../types/todo.js'
import type { UndoTurn } from '../types/undo.js'
import type { SessionCostSnapshot } from '../types/session-cost.js'
import { coralHomePath } from '../utils/coral-home.js'
import { ellipsize } from '../utils/ellipsize.js'
import { ensurePrivateDir } from '../utils/fs.js'
import { isPlainObject } from '../utils/guards.js'
import {
  readJsonObjectFile,
  removeStaleTemps,
  stageJsonFile,
  tryParseJson,
  type StagedJsonFile,
} from '../utils/json.js'
import {
  decodeSessionData,
  decodeSessionPreview,
  decodeSessionPreviewWithUndo,
  encodeSessionSnapshot,
  type EncodedSessionSnapshot,
} from './codec.js'
import {
  isValidSessionId,
  type SessionData,
  type SessionMeta,
  type SessionMetaHint,
  type SessionPreviewResult,
} from './types.js'

const SESSION_FILE_PATTERN = /^([0-9a-f]{8})\.json$/
const EMPTY_TITLE = '(empty session)'
const MAX_CACHED_SESSION_COUNT = 1024
const MAX_CACHED_SESSION_BYTES = 1024 * 1024
const SESSION_HEAD_BYTES = 16 * 1024
const HEAD_META_PREFIX = /^\s*\{\s*"meta"\s*:\s*\{/

interface CachedSessionMeta
{
  meta: Readonly<SessionMeta>
  revision: string
}

interface SessionMetadataCache
{
  dir: string
  generation: number
  entries: Map<string, CachedSessionMeta>
}

let metadataCache: SessionMetadataCache | undefined

// create a short stable session ID
function generateId(): string
{
  return randomBytes(4).toString('hex')
}

function readSessionData(path: string): SessionData | undefined
{
  return decodeSessionData(readJsonObjectFile(path))
}

// the path of a saved session, readable or not, or undefined when none exists
export function findSessionFile(id: string): string | undefined
{
  if (!isValidSessionId(id)) return undefined
  const path = sessionPath(id)
  return existsSync(path) ? path : undefined
}

// the save time in the file itself, read w/o the codec so a file from a newer
// build still counts as someone's work; undefined when it holds none
function storedUpdatedAt(value: object | undefined): string | undefined
{
  const meta = (value as { meta?: unknown } | undefined)?.meta
  return isPlainObject(meta) && typeof meta.updatedAt === 'string'
    ? meta.updatedAt
    : undefined
}

// parse a saved file now & return a check that parses it again only if the file
// changed since, so a large one is not read while every other save waits
function readSavedFile<T>(
  id: string,
  read: (value: object | undefined) => T
): () => T
{
  const path = sessionPath(id)
  const revisionNow = () =>
  {
    const info = statSync(path, { bigint: true, throwIfNoEntry: false })
    return info && fileRevision(path, info)
  }
  let revision = revisionNow()
  let result = read(readJsonObjectFile(path))
  return () =>
  {
    const current = revisionNow()
    if (current !== revision)
    {
      revision = current
      result = read(readJsonObjectFile(path))
    }
    return result
  }
}

// derive the session-list title from the first user message
function extractTitle(messages: OllamaMessage[]): string
{
  const firstUser = messages.find((m) => m.role === 'user')
  if (!firstUser) return EMPTY_TITLE

  const text = (firstUser.displayContent ?? firstUser.content).trim()
  return ellipsize(text, 80)
}

// the placeholder of a session that had no prompt yet is not a title to keep
export function keptSessionTitle(
  title: string | undefined
): string | undefined
{
  return title === EMPTY_TITLE ? undefined : title
}

function ensureDir(dir = sessionsDir()): void
{
  ensurePrivateDir(dirname(dir))
  ensurePrivateDir(dir)
}

function sessionsDir(): string
{
  return coralHomePath('sessions')
}

function sessionPath(id: string): string
{
  if (!isValidSessionId(id))
  {
    throw new Error(`Invalid session ID: ${id}`)
  }
  return join(sessionsDir(), `${id}.json`)
}

function cacheForDirectory(dir: string): SessionMetadataCache
{
  if (metadataCache?.dir !== dir)
  {
    metadataCache = { dir, generation: 0, entries: new Map() }
  }
  return metadataCache
}

function fileRevision(path: string, info: BigIntStats): string
{
  return JSON.stringify([
    path,
    ...[info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].map(String),
  ])
}

async function readRevision(
  path: string,
  signal?: AbortSignal
): Promise<string | undefined>
{
  try
  {
    signal?.throwIfAborted()
    const info = await fs.stat(path, { bigint: true })
    signal?.throwIfAborted()
    return info.isFile() ? fileRevision(path, info) : undefined
  }
  catch
  {
    signal?.throwIfAborted()
    return undefined
  }
}

async function readPreview(
  path: string,
  id: string,
  signal?: AbortSignal
): Promise<
  | {
      data: Pick<SessionData, 'meta' | 'messages' | 'undo'>
      revision: string | null
    }
  | undefined
>
{
  try
  {
    signal?.throwIfAborted()
    const file = await fs.open(path, 'r')
    try
    {
      signal?.throwIfAborted()
      const before = fileRevision(path, await file.stat({ bigint: true }))
      const text = await file.readFile({ encoding: 'utf-8', signal })
      signal?.throwIfAborted()
      const after = fileRevision(path, await file.stat({ bigint: true }))
      const current = await readRevision(path, signal)
      signal?.throwIfAborted()
      if (!current) return undefined

      const data = decodeSessionPreviewWithUndo(tryParseJson(text))
      if (!data || data.meta.id !== id) return undefined
      return {
        data,
        revision: before === after && after === current ? current : null,
      }
    }
    finally
    {
      await file.close()
      signal?.throwIfAborted()
    }
  }
  catch
  {
    signal?.throwIfAborted()
    return undefined
  }
}

// retain only public metadata fields, never unknown payloads from the JSON file
function copyMetadata(meta: Readonly<SessionMeta>): SessionMeta
{
  return {
    id: meta.id,
    model: meta.model,
    cwd: meta.cwd,
    createdAt: meta.createdAt,
    updatedAt: meta.updatedAt,
    title: meta.title,
    messageCount: meta.messageCount,
    ...(meta.compactionCount === undefined
      ? {}
      : { compactionCount: meta.compactionCount }),
    ...(meta.lastCompactedAt === undefined
      ? {}
      : { lastCompactedAt: meta.lastCompactedAt }),
  }
}

function countConversationMessages(messages: OllamaMessage[]): number
{
  return messages.filter((m) => m.role !== 'system').length
}

interface SessionWriteOptions
{
  // the lease the writer holds; w/o one, a session leased elsewhere is refused
  lease?: SessionLeaseOwnership
  // throws under the lock when the file on disk must not be replaced
  check?: () => void
  // non-fatal notices from encoding, delivered only after the commit succeeds
  onNotice?: (notice: string) => void
}

// refuse a snapshot the codec would not load back, so a bad turn fails loudly
// and the previous file stays loadable
function encodeLoadableSession(session: SessionData): EncodedSessionSnapshot
{
  const encoded = encodeSessionSnapshot(session)
  if (!decodeSessionPreview(encoded.data))
    throw new SessionPersistenceError(
      'invalid_snapshot',
      'Session snapshot would not load back',
      { sessionId: session.meta.id }
    )
  return encoded
}

// * the one way a session file is replaced: whole, flushed, & only after the
// * lease and the caller's check pass under the write lock
function writeSessionData(
  session: SessionData,
  { lease, check, onNotice }: SessionWriteOptions = {}
): void
{
  const { id } = session.meta
  const path = sessionPath(id)
  const encoded = encodeLoadableSession(session)
  const staged = stageSession(id, path, encoded.data)
  try
  {
    withSessionWriteLock(
      lease,
      () =>
      {
        check?.()
        const cache = cacheForDirectory(dirname(path))
        try
        {
          staged.commit()
        }
        finally
        {
          cache.entries.delete(path)
          cache.generation++
        }
      },
      lease ? undefined : id
    )
  }
  finally
  {
    staged.discard()
  }
  for (const notice of encoded.notices) onNotice?.(notice)
}

// the slow part of a save, done before the lock that all sessions share
function stageSession(
  id: string,
  path: string,
  encoded: object
): StagedJsonFile
{
  try
  {
    ensureDir()
    return stageJsonFile(path, encoded)
  }
  catch (error)
  {
    throw sessionWriteError(error, id)
  }
}

// a check that refuses a file saved by someone else since the expected time.
// a missing or unreadable file holds nothing to protect, so it is written anew
function unchangedSince(id: string, expected: string): () => void
{
  const savedAt = readSavedFile(id, storedUpdatedAt)
  return () =>
  {
    const updatedAt = savedAt()
    if (updatedAt === undefined || updatedAt === expected) return
    throw new SessionPersistenceError(
      'session_changed',
      `Session ${id} was changed by another Coral process`,
      { sessionId: id }
    )
  }
}

function assertUnusedId(id: string): void
{
  if (existsSync(sessionPath(id)))
    throw new SessionPersistenceError(
      'create_failed',
      'Session ID already exists',
      { sessionId: id }
    )
}

// create and persist a new session
export function createSession(
  model: string,
  cwd: string,
  messages: OllamaMessage[],
  todos: TodoItem[] = [],
  undo: UndoTurn[] = [],
  redo: UndoTurn[] = [],
  title?: string,
  compaction?: Pick<SessionMetaHint, 'compactionCount' | 'lastCompactedAt'>,
  sessionCost?: SessionCostSnapshot,
  onNotice?: (notice: string) => void
): SessionMeta
{
  const now = new Date().toISOString()
  const meta: SessionMeta = {
    id: generateId(),
    model,
    cwd,
    createdAt: now,
    updatedAt: now,
    title: keptSessionTitle(title?.trim()) || extractTitle(messages),
    messageCount: countConversationMessages(messages),
    ...(compaction
      ? {
          compactionCount: compaction.compactionCount,
          lastCompactedAt: compaction.lastCompactedAt,
        }
      : {}),
  }

  // ids are 32 random bits, so an id that is already saved or leased by a
  // live session is drawn again rather than replaced
  while (
    !tryCreateSessionFile(
      { meta, messages, todos, undo, redo, sessionCost },
      onNotice
    )
  )
  {
    meta.id = generateId()
  }
  return meta
}

// write a new session under its id's write lock unless that id is taken
function tryCreateSessionFile(
  session: SessionData,
  onNotice?: (notice: string) => void
): boolean
{
  try
  {
    writeSessionData(session, {
      check: () => assertUnusedId(session.meta.id),
      onNotice,
    })
    return true
  }
  catch (error)
  {
    if (
      error instanceof SessionPersistenceError &&
      (error.code === 'session_in_use' || error.code === 'create_failed')
    )
      return false
    throw error
  }
}

// save an existing session. w/ expectedUpdatedAt, the save time its owner last
// loaded or wrote, a file someone else saved since is refused, not replaced
export function saveSession(
  id: string,
  model: string,
  cwd: string,
  messages: OllamaMessage[],
  metaHint?: SessionMetaHint,
  todos: TodoItem[] = [],
  undo: UndoTurn[] = [],
  redo: UndoTurn[] = [],
  sessionCost?: SessionCostSnapshot,
  expectedUpdatedAt?: string,
  onNotice?: (notice: string) => void
): SessionMeta
{
  if (!isValidSessionId(id))
  {
    throw new Error(`Invalid session ID: ${id}`)
  }

  const now = new Date().toISOString()
  const stored =
    metaHint?.createdAt && metaHint?.title && sessionCost !== undefined
      ? undefined
      : readSessionData(sessionPath(id))
  const storedMeta = stored?.meta
  const meta: SessionMeta = {
    id,
    model,
    cwd,
    createdAt: metaHint?.createdAt ?? storedMeta?.createdAt ?? now,
    updatedAt: now,
    title:
      metaHint?.title === EMPTY_TITLE
        ? extractTitle(messages)
        : (keptSessionTitle(metaHint?.title) ??
          keptSessionTitle(storedMeta?.title) ??
          extractTitle(messages)),
    messageCount: countConversationMessages(messages),
    compactionCount: metaHint?.compactionCount ?? storedMeta?.compactionCount,
    lastCompactedAt: metaHint?.lastCompactedAt ?? storedMeta?.lastCompactedAt,
  }

  writeSessionData(
    {
      meta,
      messages,
      todos,
      undo,
      redo,
      sessionCost: sessionCost ?? stored?.sessionCost,
    },
    {
      check:
        expectedUpdatedAt === undefined
          ? undefined
          : unchangedSince(id, expectedUpdatedAt),
      onNotice,
    }
  )

  return meta
}

// load a session by ID
export function loadSession(id: string): SessionData | undefined
{
  if (!isValidSessionId(id)) return undefined

  const session = readSessionData(sessionPath(id))
  if (!session) return undefined
  if (session.meta.id !== id) return undefined
  return session
}

// list sessions newest first
export async function listSessions({
  signal,
}: { signal?: AbortSignal } = {}): Promise<SessionMeta[]>
{
  signal?.throwIfAborted()
  const dir = sessionsDir()
  const cache = cacheForDirectory(dir)
  const generation = cache.generation
  // listing creates nothing, so it also works on a read-only home
  const files = await fs.readdir(dir).catch((error: NodeJS.ErrnoException) =>
  {
    if (error.code === 'ENOENT') return []
    throw error
  })
  signal?.throwIfAborted()
  removeStaleTemps(dir, files)
  const sessions: {
    path: string
    meta: SessionMeta
    revision: string | null
  }[] = []

  // discovery and stat checks remain authoritative; only unchanged bodies are reused
  for (const file of files)
  {
    signal?.throwIfAborted()
    const match = SESSION_FILE_PATTERN.exec(file)
    if (!match) continue
    const path = join(dir, file)
    const revision = await readRevision(path, signal)
    if (!revision) continue
    const cached = cache.entries.get(path)
    if (cached?.revision === revision)
    {
      sessions.push({ path, meta: copyMetadata(cached.meta), revision })
      continue
    }

    const preview = await readPreview(path, match[1]!, signal)
    if (preview)
    {
      sessions.push({
        path,
        meta: copyMetadata(preview.data.meta),
        revision: preview.revision,
      })
    }
  }

  sessions.sort((a, b) => b.meta.updatedAt.localeCompare(a.meta.updatedAt))
  signal?.throwIfAborted()
  if (metadataCache === cache && cache.generation === generation)
  {
    const entries = new Map<string, CachedSessionMeta>()
    let bytes = 0
    for (const session of sessions)
    {
      if (entries.size === MAX_CACHED_SESSION_COUNT) break
      if (session.revision === null) continue
      const entry = {
        meta: Object.freeze(copyMetadata(session.meta)),
        revision: session.revision,
      }
      const size = Buffer.byteLength(JSON.stringify([session.path, entry]))
      if (bytes + size > MAX_CACHED_SESSION_BYTES) continue
      entries.set(session.path, entry)
      bytes += size
    }
    cache.entries = entries
  }

  return sessions.map((session) => session.meta)
}

// read meta.updatedAt from the opening JSON object w/o parsing the message
// body; anything unusual falls back to full validation in readPreview
function extractHeadUpdatedAt(head: string): string | undefined
{
  const match = HEAD_META_PREFIX.exec(head)
  if (!match) return undefined
  const start = match.index + match[0].length - 1
  let depth = 0
  let inString = false
  let escaped = false
  for (let i = start; i < head.length; i++)
  {
    const ch = head[i]
    if (inString)
    {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') inString = true
    else if (ch === '{') depth++
    else if (ch === '}')
    {
      depth--
      if (depth === 0)
      {
        const meta = tryParseJson(head.slice(start, i + 1))
        return isPlainObject(meta) && typeof meta.updatedAt === 'string'
          ? meta.updatedAt
          : undefined
      }
    }
  }
  return undefined
}

async function readCandidateHeader(
  path: string,
  id: string,
  headBuffer: Buffer,
  signal?: AbortSignal
): Promise<{ updatedAt: string; meta?: SessionMeta } | undefined>
{
  try
  {
    signal?.throwIfAborted()
    const file = await fs.open(path, 'r')
    try
    {
      signal?.throwIfAborted()
      const { bytesRead } = await file.read(headBuffer, 0, headBuffer.length, 0)
      signal?.throwIfAborted()
      const updatedAt = extractHeadUpdatedAt(
        headBuffer.toString('utf-8', 0, bytesRead)
      )
      if (updatedAt !== undefined) return { updatedAt }
    }
    finally
    {
      await file.close()
      signal?.throwIfAborted()
    }
  }
  catch
  {
    signal?.throwIfAborted()
    return undefined
  }
  const preview = await readPreview(path, id, signal)
  return preview
    ? {
        updatedAt: preview.data.meta.updatedAt,
        meta: copyMetadata(preview.data.meta),
      }
    : undefined
}

// newest accepted session; bodies are validated newest first until one fits
export async function findNewestSession(
  accept: (session: SessionMeta) => boolean,
  signal?: AbortSignal
): Promise<SessionMeta | undefined>
{
  signal?.throwIfAborted()
  const dir = sessionsDir()
  const cache = cacheForDirectory(dir)
  const files = await fs.readdir(dir).catch((error: NodeJS.ErrnoException) =>
  {
    if (error.code === 'ENOENT') return []
    throw error
  })
  signal?.throwIfAborted()
  removeStaleTemps(dir, files)
  const headBuffer = Buffer.allocUnsafe(SESSION_HEAD_BYTES)
  const candidates: {
    id: string
    path: string
    updatedAt: string
    meta?: SessionMeta
  }[] = []
  for (const file of files)
  {
    signal?.throwIfAborted()
    const id = SESSION_FILE_PATTERN.exec(file)?.[1]
    if (!id) continue
    const path = join(dir, file)
    // stat before opening so directories, pipes, & broken links are skipped
    const revision = await readRevision(path, signal)
    if (!revision) continue
    const cached = cache.entries.get(path)
    if (cached?.revision === revision)
    {
      candidates.push({
        id,
        path,
        updatedAt: cached.meta.updatedAt,
        meta: copyMetadata(cached.meta),
      })
      continue
    }
    const header = await readCandidateHeader(path, id, headBuffer, signal)
    if (header) candidates.push({ id, path, ...header })
  }
  candidates.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  for (const candidate of candidates)
  {
    signal?.throwIfAborted()
    const meta =
      candidate.meta ??
      (await readPreview(candidate.path, candidate.id, signal))?.data.meta
    if (meta)
    {
      const copy = copyMetadata(meta)
      if (accept(copy)) return copy
    }
  }
  return undefined
}

// callers retain display tails; the store retains no message or undo payloads
export async function loadSessionPreview(
  id: string,
  {
    knownRevision,
    signal,
  }: { knownRevision?: string; signal?: AbortSignal } = {}
): Promise<SessionPreviewResult>
{
  signal?.throwIfAborted()
  if (!isValidSessionId(id)) return { kind: 'missing' }
  const path = join(sessionsDir(), `${id}.json`)
  const revision = await readRevision(path, signal)
  if (!revision) return { kind: 'missing' }
  if (revision === knownRevision) return { kind: 'unchanged', revision }
  const preview = await readPreview(path, id, signal)
  return preview
    ? {
        kind: 'loaded',
        revision: preview.revision,
        messages: preview.data.messages,
        undo: preview.data.undo,
      }
    : { kind: 'missing' }
}

// heuristic title a fresh untitled session receives; exposed so callers can
// distinguish fallback titles from explicit renames without duplicating policy
export function derivedSessionTitle(messages: OllamaMessage[]): string
{
  return extractTitle(messages)
}

// rename a session title. the same expectedUpdatedAt rule as saveSession keeps
// a rename from passing someone else's turns off as already seen
export function renameSession(
  id: string,
  title: string,
  expectedUpdatedAt?: string
): SessionMeta | undefined
{
  const session = loadSession(id)
  if (!session) return undefined
  const check = unchangedSince(id, expectedUpdatedAt ?? session.meta.updatedAt)

  session.meta.title = title
  session.meta.updatedAt = new Date().toISOString()

  writeSessionData(session, { check })

  return session.meta
}

// move a saved session to a new workspace only when its stored folder is gone
export function rebindSessionCwd(
  id: string,
  cwd: string,
  expectedUpdatedAt?: string
): SessionMeta | undefined
{
  const session = loadSession(id)
  if (!session) return undefined
  if (!statSync(cwd, { throwIfNoEntry: false })?.isDirectory())
  {
    throw new SessionPersistenceError(
      'invalid_session',
      `Target working directory does not exist: ${cwd}`,
      { sessionId: id }
    )
  }
  if (statSync(session.meta.cwd, { throwIfNoEntry: false })?.isDirectory())
  {
    throw new SessionPersistenceError(
      'invalid_session',
      `Session ${id} working directory still exists: ${session.meta.cwd}`,
      { sessionId: id }
    )
  }
  const check = unchangedSince(id, expectedUpdatedAt ?? session.meta.updatedAt)

  session.meta.cwd = cwd
  session.meta.updatedAt = new Date().toISOString()

  writeSessionData(session, { check })

  return session.meta
}

export interface ProviderSessionSaveInput
{
  sessionId: string
  lease: SessionLeaseOwnership
  snapshot: SessionData
  onNotice?: (notice: string) => void
}

export interface ProviderSessionMetadataSaveInput
{
  sessionId: string
  lease: SessionLeaseOwnership
  runtime: ProcessSessionRuntimeIdentity
  model: string
  cwd: string
  metaHint: SessionMetaHint
}

// acquire ownership before publishing a new native snapshot
export function createProviderSession(input: {
  model: string
  cwd: string
  runtime: ProcessSessionRuntimeIdentity
}): { session: SessionData; lease: SessionLease }
{
  const id = generateId()
  const lease = acquireSessionLease(id, input.runtime)
  try
  {
    const now = new Date().toISOString()
    const session: SessionData = {
      meta: {
        id,
        model: input.model,
        cwd: input.cwd,
        createdAt: now,
        updatedAt: now,
        title: EMPTY_TITLE,
        messageCount: 0,
      },
      messages: [],
      todos: [],
      undo: [],
      redo: [],
    }
    writeSessionData(session, { lease, check: () => assertUnusedId(id) })
    return { session, lease }
  }
  catch (error)
  {
    releaseSessionLease(lease)
    throw error
  }
}

// copy a file that does not load to a name no list or id lookup matches, so
// its content outlives the save that replaces it
function keepDamagedFile(id: string, path: string): string
{
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const copy = join(dirname(path), `${id}.damaged-${stamp}.json`)
  copyFileSync(path, copy, constants.COPYFILE_EXCL)
  if (process.platform !== 'win32') chmodSync(copy, 0o600)
  return copy
}

// retries write the same captured whole snapshot under the same exclusive
// lease. the lease keeps other writers out, so a missing or damaged file is
// written anew; only a readable one of another session is refused
export function saveProviderSession(
  input: ProviderSessionSaveInput
): SessionData
{
  if (
    input.sessionId !== input.snapshot.meta.id ||
    input.sessionId !== input.lease.sessionId
  )
  {
    throw new SessionPersistenceError(
      'invalid_snapshot',
      'Snapshot does not match its leased session'
    )
  }
  const path = sessionPath(input.sessionId)
  const storedId = readSavedFile(
    input.sessionId,
    (value) => decodeSessionPreview(value)?.meta.id
  )
  let damagedCopy: string | undefined
  writeSessionData(input.snapshot, {
    lease: input.lease,
    check: () =>
    {
      const id = storedId()
      if (id === undefined && existsSync(path))
        damagedCopy = keepDamagedFile(input.sessionId, path)
      if (id !== undefined && id !== input.sessionId)
        throw new SessionPersistenceError(
          'invalid_session',
          `The file of session ${input.sessionId} holds session ${id}`,
          { sessionId: input.sessionId }
        )
    },
    onNotice: input.onNotice,
  })
  if (damagedCopy)
    input.onNotice?.(
      `The session file could not be read and was replaced. The old file is kept at ${damagedCopy}`
    )
  return input.snapshot
}

export const retryProviderSessionSave = saveProviderSession

export function saveProviderSessionMetadata(
  input: ProviderSessionMetadataSaveInput
): SessionData
{
  if (input.sessionId !== input.lease.sessionId)
    throw new SessionPersistenceError(
      'lease_not_owned',
      'Metadata does not match its lease'
    )
  // the lease keeps every other writer out, so reading before the lock is safe
  const session = loadSession(input.sessionId)
  if (!session)
    throw new SessionPersistenceError(
      'session_not_found',
      'Session disappeared before metadata save'
    )
  const saved = {
    ...session,
    meta: {
      ...session.meta,
      ...input.metaHint,
      model: input.model,
      cwd: input.cwd,
      updatedAt: new Date().toISOString(),
    },
  }
  writeSessionData(saved, { lease: input.lease })
  return saved
}
