// src/session/lease.ts
// exclusive owner-token leases for provider session runtimes

import { randomUUID } from 'node:crypto'
import { chmodSync, existsSync } from 'node:fs'
import { hostname } from 'node:os'
import Database from 'better-sqlite3'
import { coralHomePath } from '../utils/coral-home.js'
import { toErrorMessage } from '../utils/errors.js'
import { ensurePrivateDir } from '../utils/fs.js'
import {
  isRecordedProcessGone,
  lastBootTimeMs,
  machineIdentity,
  ownProcessStartTime,
} from '../utils/process-identity.js'
import { SessionPersistenceError, sessionWriteError } from './errors.js'
import {
  isValidSessionId,
  type ProcessSessionRuntimeIdentity,
} from './types.js'

const LEASE_SCHEMA_VERSION = 1
const ISO_TIMESTAMP =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/
// margin absorbs minor NTP adjustments around boot without releasing live rows
const BOOT_SKEW_MARGIN_MS = 60_000
let processStartedAtValue: string | undefined

interface LeaseRow
{
  session_id: string
  owner_token: string
  runtime_id: string
  hostname: string
  process_id: number
  process_started_at: string
  acquired_at: string
}

export interface SessionLeaseOwnership
{
  sessionId: string
  ownerToken: string
  runtimeId: string
}

export interface SessionLease extends SessionLeaseOwnership
{
  runtime: ProcessSessionRuntimeIdentity
  acquiredAt: string
  release(): Promise<void>
}

function leasesPath(): string
{
  return coralHomePath('sessions', 'leases.sqlite')
}

function openLeaseDatabase(): Database.Database
{
  ensurePrivateDir(coralHomePath())
  ensurePrivateDir(coralHomePath('sessions'))

  const path = leasesPath()
  const database = new Database(path)
  if (process.platform !== 'win32') chmodSync(path, 0o600)
  database.pragma('busy_timeout = 2000')
  database.pragma('journal_mode = DELETE')
  database.exec(`
    CREATE TABLE IF NOT EXISTS session_leases (
      session_id TEXT PRIMARY KEY,
      owner_token TEXT NOT NULL UNIQUE,
      runtime_id TEXT NOT NULL,
      hostname TEXT NOT NULL,
      process_id INTEGER NOT NULL,
      process_started_at TEXT NOT NULL,
      acquired_at TEXT NOT NULL,
      schema_version INTEGER NOT NULL
        CHECK (schema_version = ${LEASE_SCHEMA_VERSION})
    )
  `)
  return database
}

// the start time other runtimes compare against to detect pid reuse; the
// uptime estimate fallback is never a known start time, so it reads as unknown
function processStartedAt(): string
{
  processStartedAtValue ??=
    ownProcessStartTime() ??
    new Date(Date.now() - process.uptime() * 1_000).toISOString()
  return processStartedAtValue
}

function isNonEmptyBoundedString(value: string): boolean
{
  return value.length > 0 && value.length <= 256
}

function currentHostIdentity(): string
{
  return machineIdentity() ?? hostname()
}

// leases written before machine ids hold the host's name, so accept either
function isSameMachine(recorded: string): boolean
{
  const machine = machineIdentity()
  if (machine !== undefined && recorded === machine) return true
  return recorded === hostname()
}

function assertRuntimeIdentity(runtime: ProcessSessionRuntimeIdentity): void
{
  if (
    runtime.kind !== 'process' ||
    !isNonEmptyBoundedString(runtime.runtimeId) ||
    !isNonEmptyBoundedString(runtime.hostname) ||
    !Number.isSafeInteger(runtime.processId) ||
    runtime.processId <= 0 ||
    !isNonEmptyBoundedString(runtime.processStartedAt)
  )
  {
    throw new SessionPersistenceError(
      'invalid_session',
      'Session runtime identity is invalid'
    )
  }
  if (
    !isSameMachine(runtime.hostname) ||
    runtime.processId !== process.pid ||
    runtime.processStartedAt !== processStartedAt()
  )
  {
    throw new SessionPersistenceError(
      'invalid_session',
      'Session runtime identity does not describe this process'
    )
  }
}

// pre-0.18 leases recorded an ISO timestamp instead of OS start ticks/lstart;
// once the machine has rebooted since, that owner cannot still be running
function isPreBootLegacyLease(row: LeaseRow): boolean
{
  if (
    !ISO_TIMESTAMP.test(row.process_started_at) ||
    !ISO_TIMESTAMP.test(row.acquired_at)
  )
    return false
  const bootMs = lastBootTimeMs()
  if (bootMs === undefined) return false
  const cutoff = bootMs - BOOT_SKEW_MARGIN_MS
  const startedMs = Date.parse(row.process_started_at)
  const acquiredMs = Date.parse(row.acquired_at)
  return (
    Number.isFinite(startedMs) &&
    Number.isFinite(acquiredMs) &&
    startedMs < cutoff &&
    acquiredMs < cutoff
  )
}

// only a conclusively gone process on this host is recoverable: its pid is
// absent, it predates boot (legacy ISO rows), or its known start time differs
function isConservativelyStale(row: LeaseRow): boolean
{
  if (!isSameMachine(row.hostname)) return false
  if (!Number.isSafeInteger(row.process_id) || row.process_id <= 0) return false
  if (!isNonEmptyBoundedString(row.runtime_id)) return false
  if (!isNonEmptyBoundedString(row.process_started_at)) return false
  if (isPreBootLegacyLease(row)) return true
  return isRecordedProcessGone(row.process_id, row.process_started_at)
}

function leaseRow(
  database: Database.Database,
  sessionId: string
): LeaseRow | undefined
{
  return database
    .prepare(
      `SELECT session_id, owner_token, runtime_id, hostname, process_id,
              process_started_at, acquired_at
         FROM session_leases
        WHERE session_id = ?`
    )
    .get(sessionId) as LeaseRow | undefined
}

// drop a recoverable lease inside the caller's transaction; a live owner refuses
function clearRecoverableLease(
  database: Database.Database,
  sessionId: string
): void
{
  const row = leaseRow(database, sessionId)
  if (!row) return
  if (!isConservativelyStale(row))
  {
    throw new SessionPersistenceError(
      'session_in_use',
      `Session ${sessionId} is already in use by another Coral process`,
      { sessionId }
    )
  }
  const deleted = database
    .prepare(
      'DELETE FROM session_leases WHERE session_id = ? AND owner_token = ?'
    )
    .run(sessionId, row.owner_token)
  if (deleted.changes !== 1)
  {
    throw new SessionPersistenceError(
      'session_in_use',
      `Session ${sessionId} lease changed during recovery`,
      { sessionId }
    )
  }
}

// whether a live process holds this session. it never creates the lease file,
// & an unusable one answers no: opening only reads, and the next save names it
export function isSessionInUse(sessionId: string): boolean
{
  if (!isValidSessionId(sessionId) || !existsSync(leasesPath())) return false
  try
  {
    const database = openLeaseDatabase()
    try
    {
      const row = leaseRow(database, sessionId)
      return row !== undefined && !isConservativelyStale(row)
    }
    finally
    {
      database.close()
    }
  }
  catch
  {
    return false
  }
}

function deleteOwnedLease(sessionId: string, ownerToken: string): boolean
{
  try
  {
    const database = openLeaseDatabase()
    try
    {
      const result = database
        .prepare(
          'DELETE FROM session_leases WHERE session_id = ? AND owner_token = ?'
        )
        .run(sessionId, ownerToken)
      return result.changes === 1
    }
    finally
    {
      database.close()
    }
  }
  catch (error)
  {
    if (error instanceof SessionPersistenceError) throw error
    throw new SessionPersistenceError(
      'lease_failed',
      `Could not release session ${sessionId} lease in ${leasesPath()}: ${toErrorMessage(error)}`,
      { sessionId, cause: error }
    )
  }
}

class OwnedSessionLease implements SessionLease
{
  private releasePromise?: Promise<void>

  constructor(
    readonly sessionId: string,
    readonly ownerToken: string,
    readonly runtime: ProcessSessionRuntimeIdentity,
    readonly acquiredAt: string
  )
  {}

  get runtimeId(): string
  {
    return this.runtime.runtimeId
  }

  release(): Promise<void>
  {
    if (this.releasePromise) return this.releasePromise

    const releasePromise = Promise.resolve().then(() =>
    {
      deleteOwnedLease(this.sessionId, this.ownerToken)
    })
    this.releasePromise = releasePromise
    void releasePromise.catch(() =>
    {
      if (this.releasePromise === releasePromise)
      {
        this.releasePromise = undefined
      }
    })
    return releasePromise
  }
}

export function createSessionRuntimeIdentity(
  runtimeId = randomUUID()
): ProcessSessionRuntimeIdentity
{
  return {
    kind: 'process',
    runtimeId,
    hostname: currentHostIdentity(),
    processId: process.pid,
    processStartedAt: processStartedAt(),
  }
}

export function acquireSessionLease(
  sessionId: string,
  runtime: ProcessSessionRuntimeIdentity
): SessionLease
{
  if (!isValidSessionId(sessionId))
  {
    throw new SessionPersistenceError('invalid_session', 'Invalid session ID', {
      sessionId,
    })
  }
  assertRuntimeIdentity(runtime)

  const ownerToken = randomUUID()
  const acquiredAt = new Date().toISOString()

  try
  {
    const database = openLeaseDatabase()
    try
    {
      const acquire = database.transaction(() =>
      {
        clearRecoverableLease(database, sessionId)
        database
          .prepare(
            `INSERT INTO session_leases (
             session_id, owner_token, runtime_id, hostname, process_id,
             process_started_at, acquired_at, schema_version
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            sessionId,
            ownerToken,
            runtime.runtimeId,
            runtime.hostname,
            runtime.processId,
            runtime.processStartedAt,
            acquiredAt,
            LEASE_SCHEMA_VERSION
          )
      })
      acquire.immediate()
    }
    finally
    {
      database.close()
    }
  }
  catch (error)
  {
    if (error instanceof SessionPersistenceError) throw error
    throw new SessionPersistenceError(
      'lease_failed',
      `Could not acquire session ${sessionId} lease in ${leasesPath()}: ${toErrorMessage(error)}`,
      { sessionId, cause: error }
    )
  }

  return new OwnedSessionLease(sessionId, ownerToken, runtime, acquiredAt)
}

export function verifySessionLeaseOwnership(
  ownership: SessionLeaseOwnership
): boolean
{
  if (!isValidSessionId(ownership.sessionId)) return false
  if (!isNonEmptyBoundedString(ownership.ownerToken)) return false
  if (!isNonEmptyBoundedString(ownership.runtimeId)) return false

  const database = openLeaseDatabase()
  try
  {
    const row = leaseRow(database, ownership.sessionId)
    return (
      row?.owner_token === ownership.ownerToken &&
      row.runtime_id === ownership.runtimeId
    )
  }
  finally
  {
    database.close()
  }
}

// serialize revision read/replace cycles with lease acquisition and release.
// every save shares this one lock, so the action has to stay short
export function withSessionWriteLock<T>(
  ownership: SessionLeaseOwnership | undefined,
  action: () => T,
  refuseLeaseForSessionId?: string
): T
{
  let acting = false
  try
  {
    const database = openLeaseDatabase()
    try
    {
      const run = database.transaction(() =>
      {
        if (ownership)
        {
          const row = leaseRow(database, ownership.sessionId)
          if (
            row?.owner_token !== ownership.ownerToken ||
            row.runtime_id !== ownership.runtimeId
          )
          {
            throw new SessionPersistenceError(
              'lease_not_owned',
              `Provider does not own session ${ownership.sessionId}`,
              { sessionId: ownership.sessionId }
            )
          }
        }
        else if (refuseLeaseForSessionId)
        {
          clearRecoverableLease(database, refuseLeaseForSessionId)
        }
        acting = true
        const result = action()
        acting = false
        return result
      })
      return run.immediate()
    }
    finally
    {
      database.close()
    }
  }
  catch (error)
  {
    if (error instanceof SessionPersistenceError) throw error
    const sessionId = ownership?.sessionId ?? refuseLeaseForSessionId
    if (acting) throw sessionWriteError(error, sessionId)
    throw new SessionPersistenceError(
      'lease_failed',
      `Could not lock ${leasesPath()}: ${toErrorMessage(error)}`,
      { sessionId, cause: error }
    )
  }
}

// expose token-safe release for shutdown recovery and focused ownership tests
export function releaseSessionLease(ownership: SessionLeaseOwnership): boolean
{
  if (!isValidSessionId(ownership.sessionId)) return false
  if (!isNonEmptyBoundedString(ownership.ownerToken)) return false
  return deleteOwnedLease(ownership.sessionId, ownership.ownerToken)
}
