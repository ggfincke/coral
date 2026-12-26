// src/jobs/store.ts
// private atomic task records, bounded events, and immutable session checkpoints

import { createHash, randomUUID } from 'node:crypto'
import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs'
import { isAbsolute, join } from 'node:path'
import {
  decodeSessionData,
  decodeSessionPreview,
  encodeSessionSnapshot,
} from '../session/codec.js'
import type { SessionData } from '../session/types.js'
import { coralHomePath } from '../utils/coral-home.js'
import { ensurePrivateDir } from '../utils/fs.js'
import { toErrorMessage } from '../utils/errors.js'
import { isPlainObject } from '../utils/guards.js'
import {
  removeStaleTemps,
  writeJsonFile,
  writeNewPrivateFile,
} from '../utils/json.js'
import {
  isUnsafeTerminalControl,
  sanitizeUntrustedText,
} from '../utils/untrusted-text.js'
import {
  JOB_PHASES,
  JOB_STATUSES,
  SETTLED_JOB_STATUSES,
  type JobEvent,
  type JobRecord,
  type JobSpec,
} from './types.js'

const JOB_ID = /^[0-9a-f]{8}$/
const SNAPSHOT_NAME = /^snapshot-[0-9a-f-]{36}\.json$/
const OUTPUT_NAME = /^output-[0-9a-f-]{36}\.log$/
const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/
const DIGEST = /^[0-9a-f]{64}$/
const MAX_RECORD_BYTES = 16 * 1024 * 1024
const MAX_SNAPSHOT_BYTES = 64 * 1024 * 1024
// records keep only this much of each command's output so they stay small
// enough to rewrite on every heartbeat
export const JOB_OUTPUT_TAIL_CHARS = 8_192
// agent shell results stay until the turn ends, and a resumed task is shown
// even less of them, so their tails are shorter
export const JOB_SHELL_OUTPUT_TAIL_CHARS = 2_048
// the longest delay setTimeout honors, less the supervisor's settle margin
export const MAX_JOB_ACTIVE_MS = 2_147_482_000

export type ParsedJobActiveMinutes =
  | { ok: true; minutes: number; ms: number }
  | { ok: false; reason: 'invalid' | 'too_large' }

// parse a positive minute budget with whole-millisecond precision under the timer cap
export function parseJobActiveMinutes(raw: string): ParsedJobActiveMinutes
{
  if (!raw.trim()) return { ok: false, reason: 'invalid' }
  const minutes = Number(raw)
  const ms = minutes * 60_000
  if (!Number.isFinite(minutes) || minutes <= 0 || !Number.isSafeInteger(ms))
    return { ok: false, reason: 'invalid' }
  if (ms > MAX_JOB_ACTIVE_MS) return { ok: false, reason: 'too_large' }
  return { ok: true, minutes, ms }
}
// the longest shell command a record can hold as setup, check, or agent intent
export const MAX_JOB_COMMAND_CHARS = 16_384
export const MAX_JOB_UNSETTLED_SHELLS = 1_000
export const MAX_JOB_COMMAND_RESULTS = 10_000
const MAX_JOB_ERROR_CHARS = 65_536
const MAX_EVENTS_BYTES = 2 * 1024 * 1024
const MAX_EVENTS = 2048
const MAX_EVENT_TEXT = 16 * 1024
// coalesced stream events reach disk at most once per heartbeat, so a busy
// task rewrites its whole log at most once a second whatever its event rate
const EVENT_FLUSH_MS = 1000
const STATUSES = new Set<string>(JOB_STATUSES)
const SETTLED_STATUSES = new Set<string>(SETTLED_JOB_STATUSES)
const PHASES = new Set<string>(JOB_PHASES)

function text(value: unknown, limit = 100_000): value is string
{
  return (
    typeof value === 'string' && value.length <= limit && !value.includes('\0')
  )
}

function nonempty(value: unknown, limit = 100_000): value is string
{
  return text(value, limit) && value.trim().length > 0
}

function integer(value: unknown): value is number
{
  return Number.isSafeInteger(value) && Number(value) >= 0
}

function timestamp(value: unknown): value is string
{
  return text(value, 40) && Number.isFinite(Date.parse(value))
}

// an error text the record can always hold, whatever the failure printed
export function formatJobError(message: string): string
{
  return sanitizeUntrustedText(message).slice(0, MAX_JOB_ERROR_CHARS)
}

// a command the record can persist: nonblank, bounded, and free of NUL bytes
export function isJobCommand(value: unknown): boolean
{
  return nonempty(value, MAX_JOB_COMMAND_CHARS)
}

export function isJobCommandList(value: unknown): value is string[]
{
  return (
    Array.isArray(value) &&
    value.length <= 100 &&
    value.every((command) => isJobCommand(command))
  )
}

// a raw control character can hide part of a command from the person approving
// it, so new commands are refused; stored records w/ one still load
export function jobCommandControlError(command: string): string | undefined
{
  for (const char of command)
  {
    const code = char.codePointAt(0)!
    if (!isUnsafeTerminalControl(code)) continue
    const name = `U+${code.toString(16).toUpperCase().padStart(4, '0')}`
    return code === 0x0d
      ? `contains a carriage return (${name}); use LF-only line endings`
      : `contains a raw control character (${name}); write it as an escape such as $'\\x1b' instead`
  }
  return undefined
}

export function assertVisibleJobCommands(
  spec: Pick<JobSpec, 'setup' | 'checks'>
): void
{
  for (const field of ['setup', 'checks'] as const)
  {
    for (const [index, command] of spec[field].entries())
    {
      const problem = jobCommandControlError(command)
      if (problem)
        throw new Error(`Task ${field} command ${index + 1} ${problem}.`)
    }
  }
}

// a path below the source checkout, never one that leaves it
function isRepositoryFolder(value: unknown): boolean
{
  return (
    nonempty(value, 4096) &&
    !isAbsolute(value) &&
    !value.split('/').includes('..')
  )
}

// names the first spec field the record would refuse, so callers can report it
function specProblem(value: unknown): string | undefined
{
  if (!isPlainObject(value)) return 'specification'
  const repository = value.repository
  if (!isPlainObject(repository)) return 'repository'
  const fields: [string, boolean][] = [
    ['objective', nonempty(value.objective, 32_768)],
    ['model', nonempty(value.model, 1024)],
    ['host', nonempty(value.host, 4096)],
    ['plan', nonempty(value.plan)],
    [
      'repository.source',
      nonempty(repository.source, 4096) && isAbsolute(repository.source),
    ],
    [
      'repository.commonDir',
      nonempty(repository.commonDir, 4096) && isAbsolute(repository.commonDir),
    ],
    [
      'repository.commit',
      typeof repository.commit === 'string' && SHA.test(repository.commit),
    ],
    [
      'repository.folder',
      repository.folder === undefined || isRepositoryFolder(repository.folder),
    ],
    ['setup', isJobCommandList(value.setup)],
    ['checks', isJobCommandList(value.checks)],
    [
      'activeTimeLimitMs',
      integer(value.activeTimeLimitMs) &&
        value.activeTimeLimitMs > 0 &&
        value.activeTimeLimitMs <= MAX_JOB_ACTIVE_MS,
    ],
    ['maxRepairs', integer(value.maxRepairs)],
  ]
  return fields.find(([, valid]) => !valid)?.[0]
}

function validSpec(value: unknown): value is JobSpec
{
  return specProblem(value) === undefined
}

export function parseJobSpec(value: unknown): JobSpec
{
  const problem = specProblem(value)
  if (problem !== undefined)
    throw new Error(
      `Invalid task specification field ${problem}: it is missing, blank, too long, contains a NUL byte, or is out of range. Keep repository identity, objective, model, plan, command arrays, and positive execution limits intact.`
    )
  const spec = structuredClone(value as JobSpec)
  assertVisibleJobCommands(spec)
  return spec
}

export function isValidJobRecord(value: unknown): value is JobRecord
{
  if (
    !isPlainObject(value) ||
    value.version !== 1 ||
    typeof value.id !== 'string' ||
    !JOB_ID.test(value.id) ||
    !timestamp(value.createdAt) ||
    !timestamp(value.updatedAt) ||
    typeof value.status !== 'string' ||
    !STATUSES.has(value.status) ||
    !validSpec(value.spec) ||
    !integer(value.consumedMs) ||
    !integer(value.repairs) ||
    !Array.isArray(value.commandResults) ||
    value.commandResults.length > MAX_JOB_COMMAND_RESULTS
  )
  {
    return false
  }
  for (const result of value.commandResults)
  {
    if (
      !isPlainObject(result) ||
      !['setup', 'checks'].includes(String(result.phase)) ||
      !isJobCommand(result.command) ||
      !integer(result.attempt) ||
      typeof result.ok !== 'boolean' ||
      !text(result.output, 1024 * 1024) ||
      (result.outputFile !== undefined &&
        (typeof result.outputFile !== 'string' ||
          !OUTPUT_NAME.test(result.outputFile))) ||
      !timestamp(result.startedAt) ||
      !timestamp(result.finishedAt)
    )
      return false
  }
  for (const key of ['queuedAt', 'activeSince'])
  {
    if (value[key] !== undefined && !timestamp(value[key])) return false
  }
  if (value.queueOrder !== undefined && !integer(value.queueOrder)) return false
  if (
    value.settledStatus !== undefined &&
    (value.status !== 'running' ||
      !SETTLED_STATUSES.has(String(value.settledStatus)))
  )
    return false
  if (
    value.resumeShell !== undefined &&
    !['continue', 'retry'].includes(String(value.resumeShell))
  )
    return false
  if (value.unsettledShells !== undefined)
  {
    if (
      !Array.isArray(value.unsettledShells) ||
      value.unsettledShells.length > MAX_JOB_UNSETTLED_SHELLS
    )
      return false
    for (const shell of value.unsettledShells)
    {
      if (
        !isPlainObject(shell) ||
        !isJobCommand(shell.command) ||
        !timestamp(shell.startedAt)
      )
        return false
      if (
        shell.result !== undefined &&
        (!isPlainObject(shell.result) ||
          typeof shell.result.ok !== 'boolean' ||
          !text(shell.result.output, 16_384))
      )
        return false
    }
  }
  for (const key of ['continuation', 'summary', 'error'])
  {
    if (value[key] !== undefined && !text(value[key], 1024 * 1024)) return false
  }
  if (
    value.phase !== undefined &&
    (typeof value.phase !== 'string' || !PHASES.has(value.phase))
  )
    return false
  if (
    value.snapshot !== undefined &&
    (typeof value.snapshot !== 'string' || !SNAPSHOT_NAME.test(value.snapshot))
  )
    return false
  if (value.setupCompleted !== undefined && !integer(value.setupCompleted))
    return false
  if (
    value.resumeSetup !== undefined &&
    value.resumeSetup !== 'retry' &&
    value.resumeSetup !== 'skip'
  )
    return false
  if (value.pendingCommand !== undefined)
  {
    const pending = value.pendingCommand
    if (
      !isPlainObject(pending) ||
      !['setup', 'checks'].includes(String(pending.phase)) ||
      !isJobCommand(pending.command) ||
      !integer(pending.index) ||
      !integer(pending.attempt)
    )
      return false
  }
  if (value.worktree !== undefined)
  {
    const worktree = value.worktree
    if (
      !isPlainObject(worktree) ||
      !nonempty(worktree.path, 4096) ||
      !isAbsolute(worktree.path) ||
      worktree.branch !== jobBranchName(value.id) ||
      (worktree.pending !== undefined && worktree.pending !== true)
    )
      return false
  }
  if (value.approval !== undefined)
  {
    const approval = value.approval
    if (
      !isPlainObject(approval) ||
      approval.hostShell !== true ||
      !timestamp(approval.approvedAt) ||
      typeof approval.digest !== 'string' ||
      !DIGEST.test(approval.digest) ||
      approval.digest !== jobSpecDigest(value.spec)
    )
      return false
  }
  return (
    value.status === 'draft' ||
    value.approval !== undefined ||
    (value.status === 'cancelled' &&
      value.worktree === undefined &&
      value.phase === undefined &&
      value.consumedMs === 0)
  )
}

function privateDirectory(path: string): void
{
  assertDirectory(path)
  ensurePrivateDir(path)
}

function assertDirectory(path: string): void
{
  if (
    existsSync(path) &&
    (!lstatSync(path).isDirectory() || lstatSync(path).isSymbolicLink())
  )
  {
    throw new Error(`Task state directory is not an owned directory: ${path}`)
  }
}

function assertStateDirectories(id?: string): void
{
  assertDirectory(coralHomePath())
  assertDirectory(jobsDirectory())
  if (id !== undefined) assertDirectory(jobDirectory(id))
}

function prepareDirectory(id: string): string
{
  privateDirectory(coralHomePath())
  privateDirectory(jobsDirectory())
  const directory = jobDirectory(id)
  privateDirectory(directory)
  return directory
}

function readValue(path: string, maxBytes: number): unknown
{
  const info = lstatSync(path)
  if (!info.isFile() || info.isSymbolicLink() || info.size > maxBytes)
  {
    throw new Error(`Invalid or oversized task state file: ${path}`)
  }
  return JSON.parse(readFileSync(path, 'utf8')) as unknown
}

export function jobsDirectory(): string
{
  return coralHomePath('jobs')
}

export function jobDirectory(id: string): string
{
  if (!JOB_ID.test(id)) throw new Error(`Invalid task ID: ${id}`)
  return join(jobsDirectory(), id)
}

export function jobRecordPath(id: string): string
{
  return join(jobDirectory(id), 'job.json')
}

// the branch each task worktree owns in the source repository
export function jobBranchName(id: string): string
{
  return `coral/job-${id}`
}

// field order is explicit so draft JSON formatting never changes approval identity
export function jobSpecDigest(spec: JobSpec): string
{
  return createHash('sha256')
    .update(
      JSON.stringify({
        objective: spec.objective,
        model: spec.model,
        host: spec.host,
        repository: {
          source: spec.repository.source,
          commonDir: spec.repository.commonDir,
          commit: spec.repository.commit,
          // left out when absent, so approvals made before the field still match
          folder: spec.repository.folder,
        },
        plan: spec.plan,
        setup: spec.setup,
        checks: spec.checks,
        activeTimeLimitMs: spec.activeTimeLimitMs,
        maxRepairs: spec.maxRepairs,
      })
    )
    .digest('hex')
}

// Coral 0.17 named task branches codex/job-<id>. such a record is not
// supported, but its edits are intact, so the refusal says how to convert it
function oldBranchProblem(id: string, value: unknown): string | undefined
{
  if (!isPlainObject(value) || !isPlainObject(value.worktree)) return undefined
  const branch = `codex/job-${id}`
  const next = jobBranchName(id)
  const converted = {
    ...value,
    worktree: { ...value.worktree, branch: next },
  }
  if (value.worktree.branch !== branch || !isValidJobRecord(converted))
    return undefined
  return `Task ${id} was made by Coral 0.17, which named its branch ${branch}. Its edits are still in ${String(value.worktree.path)}. To use it here, run git branch -m ${branch} ${next} in ${converted.spec.repository.source}, then change the same name in ${jobRecordPath(id)}.`
}

export function readJob(id: string): JobRecord
{
  assertStateDirectories(id)
  const path = jobRecordPath(id)
  if (!existsSync(path)) throw new Error(`Task not found: ${id}`)
  const value = readValue(path, MAX_RECORD_BYTES)
  if (!isValidJobRecord(value) || value.id !== id)
  {
    throw new Error(
      oldBranchProblem(id, value) ??
        `Invalid task record ${id}; preserve the file and correct the draft or restore its last valid record`
    )
  }
  return value
}

export function writeJob(job: JobRecord): void
{
  if (!isValidJobRecord(job))
    throw new Error('Refusing to persist an invalid task record')
  prepareDirectory(job.id)
  const path = jobRecordPath(job.id)
  if (existsSync(path))
  {
    const previous = readJob(job.id)
    if (
      previous.status !== 'draft' &&
      (jobSpecDigest(previous.spec) !== jobSpecDigest(job.spec) ||
        JSON.stringify(previous.approval) !== JSON.stringify(job.approval))
    )
    {
      throw new Error(
        `Approved task ${job.id} cannot change its specification or approval`
      )
    }
  }
  // measure the indented JSON that writeJsonFile writes, matching readJob
  if (Buffer.byteLength(JSON.stringify(job, null, 2)) > MAX_RECORD_BYTES)
  {
    throw new Error(`Task ${job.id} exceeded its record storage limit`)
  }
  writeJsonFile(path, job)
}

export interface JobListing
{
  jobs: JobRecord[]
  // unreadable records stay on disk for the user to fix; they never block
  // listing or the queue
  invalid: { id: string; error: string }[]
}

// records by path, reused while their files stay unchanged
export type KnownJobRecords = Map<string, { revision: string; job: JobRecord }>

// every write replaces the file, so a new one always has another revision
function jobRecordRevision(path: string): string
{
  const info = lstatSync(path, { bigint: true })
  return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(':')
}

// a caller that lists often passes `known` and must not change the records
export function listJobRecords(known?: KnownJobRecords): JobListing
{
  assertStateDirectories()
  const listing: JobListing = { jobs: [], invalid: [] }
  const seen = new Set<string>()
  if (!existsSync(jobsDirectory())) return listing
  for (const entry of readdirSync(jobsDirectory(), { withFileTypes: true }))
  {
    const path = join(jobsDirectory(), entry.name, 'job.json')
    if (!entry.isDirectory() || !JOB_ID.test(entry.name) || !existsSync(path))
      continue
    try
    {
      // taken before the read, so a write in between is read again next time
      const revision = jobRecordRevision(path)
      let record = known?.get(path)
      if (record?.revision !== revision)
      {
        const directory = jobDirectory(entry.name)
        removeStaleTemps(directory, readdirSync(directory))
        record = { revision, job: readJob(entry.name) }
        known?.set(path, record)
      }
      seen.add(path)
      listing.jobs.push(record.job)
    }
    catch (error)
    {
      listing.invalid.push({ id: entry.name, error: toErrorMessage(error) })
    }
  }
  for (const path of known?.keys() ?? [])
    if (!seen.has(path)) known!.delete(path)
  listing.jobs.sort(
    (a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id)
  )
  listing.invalid.sort((a, b) => a.id.localeCompare(b.id))
  return listing
}

export function listJobs(): JobRecord[]
{
  return listJobRecords().jobs
}

export function readJobEvents(id: string, after = 0): JobEvent[]
{
  assertStateDirectories(id)
  if (!integer(after))
    throw new Error('Task log cursor must be a nonnegative integer')
  const path = join(jobDirectory(id), 'events.json')
  if (!existsSync(path)) return []
  const value = readValue(path, MAX_EVENTS_BYTES)
  if (!Array.isArray(value)) throw new Error(`Invalid task events: ${id}`)
  let previous = 0
  for (const event of value)
  {
    if (
      !isPlainObject(event) ||
      !integer(event.sequence) ||
      event.sequence <= previous ||
      !timestamp(event.at) ||
      !nonempty(event.type, 80) ||
      !text(event.text, MAX_EVENT_TEXT)
    )
    {
      throw new Error(`Invalid task event stream: ${id}`)
    }
    previous = event.sequence
  }
  const events = (value as JobEvent[]).filter((event) => event.sequence > after)
  if (events.length > 0 && events[0].sequence > after + 1)
  {
    events.unshift({
      sequence: events[0].sequence - 1,
      at: events[0].at,
      type: 'truncated',
      text: '[Earlier task events were pruned from the bounded log.]',
    })
  }
  return events
}

// events this process appended but has not written yet; a flush re-reads the
// file, so events another owner wrote meanwhile are kept
interface PendingEvents
{
  events: Omit<JobEvent, 'sequence'>[]
  timer?: ReturnType<typeof setTimeout>
  // a failed timer flush surfaces on the next append or flush
  error?: unknown
}

const pendingEvents = new Map<string, PendingEvents>()

function eventSize(event: JobEvent): number
{
  // the element text inside JSON.stringify([event], null, 2), w/o "[\n" and "\n]"
  return Buffer.byteLength(JSON.stringify([event], null, 2)) - 4
}

function takePendingEvents(id: string): PendingEvents | undefined
{
  const pending = pendingEvents.get(id)
  if (!pending) return undefined
  pendingEvents.delete(id)
  if (pending.timer) clearTimeout(pending.timer)
  if (pending.error !== undefined) throw pending.error
  return pending
}

// one read and one whole-file write however many events are added; running
// byte totals keep eviction from re-serializing the log per evicted event
function writeEvents(id: string, added: Omit<JobEvent, 'sequence'>[]): void
{
  const events = readJobEvents(id).filter((event) => event.type !== 'truncated')
  const sizes = events.map(eventSize)
  let sizeTotal = sizes.reduce((total, size) => total + size, 0)
  for (const entry of added)
  {
    const event = { sequence: (events.at(-1)?.sequence ?? 0) + 1, ...entry }
    events.push(event)
    sizes.push(eventSize(event))
    sizeTotal += sizes.at(-1)!
    // the file is "[\n", the elements joined by ",\n", then "\n]"
    while (
      events.length > 1 &&
      (2 + sizeTotal + 2 * events.length > MAX_EVENTS_BYTES ||
        events.length > MAX_EVENTS)
    )
    {
      events.shift()
      sizeTotal -= sizes.shift()!
    }
  }
  writeJsonFile(join(prepareDirectory(id), 'events.json'), events)
}

// one supervisor or its active worker owns writes; viewers only read whole
// files. coalesced appends wait up to EVENT_FLUSH_MS, and any plain append
// writes them first, so phase and settlement events stay in order
export function appendJobEvent(
  id: string,
  type: string,
  value: string,
  options: { coalesce?: boolean } = {}
): void
{
  if (!nonempty(type, 80)) throw new Error('Invalid task event type')
  const sanitized = sanitizeUntrustedText(value)
  const entry = {
    at: new Date().toISOString(),
    type,
    text:
      sanitized.length > MAX_EVENT_TEXT
        ? sanitized.slice(0, MAX_EVENT_TEXT - 20) + '\n[output truncated]'
        : sanitized,
  }
  if (!options.coalesce)
  {
    writeEvents(id, [...(takePendingEvents(id)?.events ?? []), entry])
    return
  }
  let pending = pendingEvents.get(id)
  if (pending?.error !== undefined) takePendingEvents(id)
  if (!pending)
  {
    pending = { events: [] }
    pendingEvents.set(id, pending)
  }
  pending.events.push(entry)
  pending.timer ??= setTimeout(
    () => flushJobEvents(id, { deferError: true }),
    EVENT_FLUSH_MS
  )
}

// write coalesced events now; the worker calls this when it is told to stop
// and before it exits. deferError keeps a failure for the next append or flush
// to report, as a timer flush does
export function flushJobEvents(
  id: string,
  options: { deferError?: boolean } = {}
): void
{
  try
  {
    const pending = takePendingEvents(id)
    if (pending?.events.length) writeEvents(id, pending.events)
  }
  catch (error)
  {
    if (!options.deferError) throw error
    pendingEvents.set(id, { events: [], error })
  }
}

export function writeJobSnapshot(
  id: string,
  session: SessionData,
  onNotice?: (notice: string) => void
): string
{
  const { data: encoded, notices } = encodeSessionSnapshot(session)
  const valid = decodeSessionPreview(encoded)
  if (!valid || valid.meta.id !== id)
    throw new Error(`Invalid task checkpoint: ${id}`)
  const data = JSON.stringify(encoded, null, 2)
  if (Buffer.byteLength(data) > MAX_SNAPSHOT_BYTES)
    throw new Error(`Task ${id} checkpoint is too large`)
  const name = `snapshot-${randomUUID()}.json`
  // the record will name this file, so its bytes have to reach the disk first
  writeNewPrivateFile(join(prepareDirectory(id), name), data, true)
  for (const notice of notices) onNotice?.(notice)
  return name
}

// full command output is immutable evidence beside the record
export function writeJobCommandOutput(id: string, output: string): string
{
  const name = `output-${randomUUID()}.log`
  writeFileSync(join(prepareDirectory(id), name), output, {
    flag: 'wx',
    mode: 0o600,
  })
  return name
}

export function jobCommandOutputPath(id: string, name: string): string
{
  if (!OUTPUT_NAME.test(name)) throw new Error('Invalid task output name')
  return join(jobDirectory(id), name)
}

export function readJobSnapshot(id: string, name: string): SessionData
{
  assertStateDirectories(id)
  if (!SNAPSHOT_NAME.test(name)) throw new Error('Invalid task checkpoint name')
  const session = decodeSessionData(
    readValue(join(jobDirectory(id), name), MAX_SNAPSHOT_BYTES)
  )
  if (!session || session.meta.id !== id)
    throw new Error(`Invalid task checkpoint: ${id}`)
  return session
}
