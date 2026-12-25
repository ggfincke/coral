// src/jobs/supervisor.ts
// serialize the durable task queue independently of interactive client lifetimes

import { randomUUID } from 'node:crypto'
import { spawn, type ChildProcess } from 'node:child_process'
import { chmodSync, existsSync, statSync, readFileSync, rmSync } from 'node:fs'
import { createServer, type Socket } from 'node:net'
import { hostname } from 'node:os'
import { join } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { setTimeout as delay } from 'node:timers/promises'
import { writeJsonFile } from '../utils/json.js'
import { toErrorMessage } from '../utils/errors.js'
import {
  appendJobEvent,
  assertVisibleJobCommands,
  formatJobError,
  isValidJobRecord,
  jobRecordPath,
  jobsDirectory,
  jobSpecDigest,
  listJobs,
  parseJobSpec,
  readJob,
  writeJob,
} from './store.js'
import {
  assertJobsPlatform,
  captureOwnedProcess,
  cleanupJobProcesses,
  decodeOwner,
  processIdentity,
  terminateOwnedGroup,
  type OwnedJobProcess,
} from './process.js'
import {
  awakeTicker,
  coralJobProcessArgs,
  JOB_HEARTBEAT_MS,
  jobProcessEnvironment,
  jobRuntimePaths,
  takeJobLock,
  supervisorBuild,
  waitForJobLock,
  type JobLock,
} from './runtime.js'
import { assertJobWorktree } from './git.js'
import {
  canCancelJob,
  canContinueJob,
  type JobRecord,
  type JobRequest,
  type JobResponse,
} from './types.js'

export interface SupervisorOwner
{
  version: 1
  pid: number
  token: string
  // ps start time and group, for readers that match a live process exactly
  identity: string
  // names the holder for someone in another container
  host: string
  // supervisorBuild() at launch, so a newer Coral can tell it is outdated
  build?: string
}

interface ActiveWorker
{
  jobId: string
  owner: OwnedJobProcess
}

export function readSupervisorOwner(): SupervisorOwner | undefined
{
  const path = jobRuntimePaths().owner
  let serialized: string
  try
  {
    serialized = readFileSync(path, 'utf8')
  }
  catch (error)
  {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
  let owner: SupervisorOwner | null
  try
  {
    owner = JSON.parse(serialized) as SupervisorOwner | null
  }
  catch
  {
    throw new Error(
      `Invalid supervisor ownership record (${path}); task execution is blocked.`
    )
  }
  if (
    !owner ||
    owner.version !== 1 ||
    !Number.isSafeInteger(owner.pid) ||
    owner.pid <= 1 ||
    typeof owner.token !== 'string' ||
    !/^[0-9a-f-]{36}$/.test(owner.token) ||
    typeof owner.identity !== 'string' ||
    !owner.identity ||
    typeof owner.host !== 'string' ||
    (owner.build !== undefined && typeof owner.build !== 'string')
  )
  {
    throw new Error(
      `Invalid supervisor ownership record (${path}); task execution is blocked.`
    )
  }
  return owner
}

// ! only the lock proves a supervisor is alive. owner.json outlives a killed
// one, & its pid can belong to anything after a restart or in another container
export function isSupervisorOwnerGone(): boolean
{
  const lock = takeJobLock(jobRuntimePaths().lock)
  lock?.release()
  return lock !== undefined
}

// true only when the supervisor lock can be taken; a missing, damaged, or
// unreadable one proves nothing, since Coral 0.18 kept its lock elsewhere
export function isSupervisorProvenGone(): boolean
{
  try
  {
    return (
      existsSync(join(jobsDirectory(), 'control', 'supervisor.sqlite')) &&
      isSupervisorOwnerGone()
    )
  }
  catch
  {
    return false
  }
}

// a damaged event log must not keep a task's status from being saved, & a task
// folder the user deleted stays deleted
function noteJobEvent(id: string, type: string, text: string): void
{
  if (!existsSync(jobRecordPath(id))) return
  try
  {
    appendJobEvent(id, type, text)
  }
  catch
  {
    // the record itself says what happened
  }
}

const QUEUED_ENVIRONMENT_LOST_REASON =
  'The task supervisor stopped before this task ran, so the environment of the shell that queued it is gone. Resume it from a shell with the intended environment.'
const STOPPED_SUPERVISOR_REASON =
  'The task supervisor was stopped. Resume explicitly to reconcile this task.'

// consumedMs is the time the supervisor saw pass, when it watched the worker
function settleRunningJob(
  job: JobRecord,
  status: 'interrupted' | 'cancelled',
  reason: string,
  consumedMs = 0
): void
{
  if (job.status !== 'running') return
  if (job.activeSince)
  {
    job.consumedMs = Math.max(job.consumedMs, consumedMs)
    delete job.activeSince
  }
  delete job.settledStatus
  job.status = status
  job.error = reason
  // the event lands first so a viewer that sees the settled status has it
  noteJobEvent(job.id, status, reason)
  writeJob(job)
}

// a problem confined to one task parks it for the user instead of stopping
// the queue; nothing was left running for it
function requireInput(job: JobRecord, reason: string): void
{
  delete job.activeSince
  delete job.settledStatus
  job.status = 'needs_input'
  job.error = formatJobError(reason)
  noteJobEvent(job.id, 'needs_input', job.error)
  writeJob(job)
}

function isDirectory(path: string): boolean
{
  try
  {
    return statSync(path).isDirectory()
  }
  catch
  {
    return false
  }
}

function readActiveWorker(path: string): ActiveWorker | undefined
{
  if (!existsSync(path)) return undefined
  try
  {
    const active = JSON.parse(readFileSync(path, 'utf8')) as ActiveWorker | null
    if (!active || !/^[0-9a-f]{8}$/.test(active.jobId)) throw new Error()
    return { jobId: active.jobId, owner: decodeOwner(active.owner) }
  }
  catch
  {
    throw new Error(
      `The record of the last task worker is damaged, so no task can start. Check that no Coral task is still running, then delete ${path}.`
    )
  }
}

// the task whose cancel was accepted but had not finished, if any. the live
// worker owns events.json, so the supervisor keeps the request in its own file
function readCancelMark(path: string): string | undefined
{
  try
  {
    return (JSON.parse(readFileSync(path, 'utf8')) as { jobId?: string }).jobId
  }
  catch
  {
    return undefined
  }
}

function recoverRunningJob(
  job: JobRecord,
  cancelledJobId: string | undefined,
  reason: string
): void
{
  if (job.status !== 'running') return
  const cancelled = cancelledJobId === job.id
  if (cancelled)
    noteJobEvent(
      job.id,
      'cancel_requested',
      'Cancellation was requested while the task was running.'
    )
  settleRunningJob(
    job,
    'interrupted',
    cancelled
      ? 'Cancellation was requested, but the task supervisor stopped before it finished. Resume explicitly to reconcile this task.'
      : reason
  )
}

async function recoverPreviousWorker(): Promise<void>
{
  const paths = jobRuntimePaths()
  const active = readActiveWorker(paths.active)
  const cancelledJobId = readCancelMark(paths.cancel)
  // stop the old worker before inspecting command journals it could still update
  if (active) await terminateOwnedGroup(active.owner)
  // a worker in another container cannot be seen or signalled from here
  const lock = await waitForJobLock(paths.workerLock, 10_000)
  if (!lock)
    throw new Error(
      `A Coral task worker is still running, possibly in another container that shares this folder. Stop it before starting tasks here. It holds ${paths.workerLock}.`
    )
  lock.release()
  if (active)
  {
    await cleanupJobProcesses(active.jobId)
    let job: JobRecord | undefined
    try
    {
      job = readJob(active.jobId)
    }
    catch
    {
      // one deleted or damaged record must not stop every other task; the
      // listing still reports a damaged one
    }
    if (job)
      recoverRunningJob(
        job,
        cancelledJobId,
        'The previous supervisor stopped. Resume explicitly to reconcile this task.'
      )
    rmSync(paths.active)
  }
  for (const job of listJobs())
  {
    if (job.status !== 'running') continue
    await cleanupJobProcesses(job.id)
    recoverRunningJob(
      job,
      cancelledJobId,
      'Execution stopped without a settled task result. Resume explicitly to reconcile it.'
    )
  }
  rmSync(paths.cancel, { force: true })
}

async function acquireSupervisor(): Promise<
  { owner: SupervisorOwner; lock: JobLock } | undefined
>
{
  const paths = jobRuntimePaths()
  // one try only: a spare that waited could outlive & replace the real one. a
  // miss caused by a client's brief check is relaunched by the client
  const lock = takeJobLock(paths.lock)
  if (!lock) return undefined
  try
  {
    const identity = await processIdentity(process.pid)
    if (!identity)
      throw new Error('Could not establish supervisor process identity.')
    const owner: SupervisorOwner = {
      version: 1,
      pid: process.pid,
      token: randomUUID(),
      identity,
      host: hostname(),
      build: supervisorBuild(),
    }
    writeJsonFile(paths.owner, owner)
    return { owner, lock }
  }
  catch (error)
  {
    lock.release()
    throw error
  }
}

function validEnvironment(value: unknown): value is Record<string, string>
{
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const entries = Object.entries(value)
  let bytes = 0
  for (const [key, entry] of entries)
  {
    if (
      !key ||
      key.includes('=') ||
      key.includes('\0') ||
      typeof entry !== 'string' ||
      entry.includes('\0')
    )
      return false
    bytes += key.length + entry.length
  }
  return entries.length <= 4096 && bytes <= 1024 * 1024
}

const MAX_INSTRUCTIONS_CHARS = 100_000

function validateRequest(value: unknown): JobRequest
{
  const request = value as JobRequest
  if (!request || typeof request !== 'object')
    throw new Error('Invalid task request.')
  if (request.action === 'ping' || request.action === 'retire_if_idle')
    return request
  if (
    !['start', 'cancel', 'resume', 'edit'].includes(request.action) ||
    !('id' in request) ||
    typeof request.id !== 'string' ||
    !/^[0-9a-f]{8}$/.test(request.id)
  )
  {
    throw new Error('Invalid task request.')
  }
  if (request.action === 'edit')
  {
    if (typeof request.digest !== 'string')
      throw new Error('Draft editing requires its previous digest.')
    request.spec = parseJobSpec(request.spec)
  }
  if (
    (request.action === 'start' || request.action === 'resume') &&
    !validEnvironment(request.environment)
  )
  {
    throw new Error('Task requests must carry the requesting environment.')
  }
  if (
    request.action === 'start' &&
    (request.hostShell !== true || typeof request.digest !== 'string')
  )
  {
    throw new Error(
      'Starting requires confirmation of this exact draft and host shell execution.'
    )
  }
  if (
    request.action === 'resume' &&
    typeof request.instructions === 'string' &&
    request.instructions.length > MAX_INSTRUCTIONS_CHARS
  )
  {
    throw new Error(
      `Continuation instructions are ${request.instructions.length} characters; the limit is ${MAX_INSTRUCTIONS_CHARS}.`
    )
  }
  if (
    request.action === 'resume' &&
    (typeof request.instructions !== 'string' ||
      request.instructions.includes('\0') ||
      (request.shellResolution !== undefined &&
        !['continue', 'retry'].includes(request.shellResolution)) ||
      (request.setupResolution !== undefined &&
        !['retry', 'skip'].includes(request.setupResolution)))
  )
  {
    throw new Error('Invalid continuation instructions.')
  }
  return request
}

export async function runJobSupervisor(signal?: AbortSignal): Promise<void>
{
  assertJobsPlatform()
  const acquired = await acquireSupervisor()
  if (!acquired) return
  const { owner, lock } = acquired
  const paths = jobRuntimePaths()
  let active: ChildProcess | undefined
  let activeId: string | undefined
  let activeOwner: OwnedJobProcess | undefined
  let cancelRequested = false
  let stopping = false
  let retiring = false
  let blocked: string | undefined
  let queueRun: Promise<void> | undefined
  let serial = Promise.resolve()
  // held in memory only, never in task records: environments carry secrets
  const environments = new Map<string, Record<string, string>>()
  const sockets = new Set<Socket>()
  let idle: ReturnType<typeof setTimeout> | undefined
  let forceStop: ReturnType<typeof setTimeout> | undefined
  // ends the wait for a worker whose forced stop failed
  let abandonWorker: ((error: unknown) => void) | undefined
  let budgetStop: ReturnType<typeof setInterval> | undefined

  // * when worker ownership or control state cannot be proved, stop taking
  // work and exit; the next client starts a fresh supervisor whose recovery
  // re-checks the active-worker journal instead of leaving a wedged process
  const failClosed = (error: unknown) =>
  {
    blocked ??= toErrorMessage(error)
    if (stopping) return
    if (idle) clearTimeout(idle)
    // leave time for in-flight responses to reach their clients
    idle = setTimeout(shutdown, 1000)
  }

  const persistControl = (operation: () => void) =>
  {
    try
    {
      operation()
    }
    catch (error)
    {
      failClosed(error)
      throw error
    }
  }

  const scheduleForceStop = (target: OwnedJobProcess) =>
  {
    forceStop ??= setTimeout(() =>
    {
      void terminateOwnedGroup(target).catch((error: unknown) =>
        abandonWorker?.(error)
      )
    }, 5000)
  }

  const stopWorker = () =>
  {
    // a worker told to stop before its identity is recorded would exit and
    // look like a failed launch; drain stops it right after recording it
    if (!activeOwner) return
    active?.send({ type: stopping ? 'shutdown' : 'cancel' }, () =>
    {})
    scheduleForceStop(activeOwner)
  }

  // their environments die with this process, so waiting tasks go back to the
  // user now instead of looking queued until some later command
  const parkQueuedJobs = () =>
  {
    for (const job of listJobs())
    {
      if (job.status !== 'queued') continue
      try
      {
        requireInput(job, QUEUED_ENVIRONMENT_LOST_REASON)
      }
      catch
      {
        // the next supervisor parks what could not be saved here
      }
    }
  }

  const settleStopped = (job: JobRecord, consumedMs = 0) =>
  {
    if (cancelRequested)
      settleRunningJob(
        job,
        'cancelled',
        'Task cancellation interrupted execution.',
        consumedMs
      )
    else
      settleRunningJob(
        job,
        'interrupted',
        stopping
          ? STOPPED_SUPERVISOR_REASON
          : 'The worker exited before settling the task. Resume explicitly to inspect its changes.',
        consumedMs
      )
  }

  const drain = async () =>
  {
    while (!stopping && !blocked)
    {
      const job = listJobs()
        .filter((entry) => entry.status === 'queued')
        .sort(
          (a, b) =>
            (a.queueOrder ?? 0) - (b.queueOrder ?? 0) ||
            (a.queuedAt ?? '').localeCompare(b.queuedAt ?? '') ||
            a.id.localeCompare(b.id)
        )[0]
      if (!job) return
      if (!job.approval || job.approval.digest !== jobSpecDigest(job.spec))
      {
        job.status = 'needs_input'
        job.error =
          'The approved draft changed; prepare and confirm a new task.'
        writeJob(job)
        continue
      }
      if (!isDirectory(job.spec.repository.source))
      {
        requireInput(
          job,
          `The source checkout is missing: ${job.spec.repository.source}. Restore it, then resume this task.`
        )
        continue
      }
      const environment = environments.get(job.id)
      if (!environment)
      {
        requireInput(job, QUEUED_ENVIRONMENT_LOST_REASON)
        continue
      }
      environments.delete(job.id)
      // an earlier run's cancel must not be read as one for this run
      rmSync(paths.cancel, { force: true })
      job.status = 'running'
      job.activeSince = new Date().toISOString()
      writeJob(job)
      const token = randomUUID()
      const child = spawn(
        process.execPath,
        coralJobProcessArgs('_worker', job.id),
        {
          cwd: job.spec.repository.source,
          detached: true,
          env: {
            ...jobProcessEnvironment(environment),
            CORAL_JOB_PROCESS_TOKEN: token,
          },
          stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        }
      )
      active = child
      activeId = job.id
      cancelRequested = false
      const exited = new Promise<number | null>((resolve, reject) =>
      {
        child.once('error', reject)
        child.once('exit', resolve)
      })
      void exited.catch(() =>
      {})
      const abandoned = new Promise<never>((_resolve, reject) =>
      {
        abandonWorker = reject
      })
      void abandoned.catch(() =>
      {})
      try
      {
        if (!child.pid)
        {
          // spawn failed outright, so no worker or command was started
          const reason = await exited.then(
            () => 'no process was created',
            (error: unknown) => toErrorMessage(error)
          )
          requireInput(
            readJob(job.id),
            `Could not start the task worker (${reason}). Resume this task to retry.`
          )
          continue
        }
        try
        {
          activeOwner = await captureOwnedProcess(child.pid, token)
        }
        catch (error)
        {
          // a worker that died before 'start' ran nothing, so only this task
          // is affected; its exit may be reported a moment after ps misses it
          const gone = await Promise.race([
            exited.then(() => true),
            delay(200, false, { ref: false }),
          ])
          if (!gone) throw error
          settleStopped(readJob(job.id))
          continue
        }
        writeJsonFile(paths.active, { jobId: job.id, owner: activeOwner })
        // the worker enforces its own limit; this catches one that hangs, &
        // counts awake time like it does so host sleep is not charged
        let consumedMs = job.consumedMs
        const awakeMs = awakeTicker()
        if (stopping || cancelRequested) stopWorker()
        else
        {
          child.send({ type: 'start' }, () =>
          {})
          budgetStop = setInterval(() =>
          {
            consumedMs += awakeMs()
            if (consumedMs < job.spec.activeTimeLimitMs + 1000 || forceStop)
              return
            child.send({ type: 'deadline' }, () =>
            {})
            if (activeOwner) scheduleForceStop(activeOwner)
          }, JOB_HEARTBEAT_MS)
        }
        const exitCode = await Promise.race([exited, abandoned])
        consumedMs += awakeMs()
        await terminateOwnedGroup(activeOwner)
        await cleanupJobProcesses(job.id)
        const settled = readJob(job.id)
        if (
          exitCode === 0 &&
          settled.settledStatus &&
          !cancelRequested &&
          !stopping
        )
        {
          const worktreeProblem =
            settled.settledStatus === 'ready_for_review'
              ? await assertJobWorktree(settled).then(
                  () => undefined,
                  (error: unknown) => toErrorMessage(error)
                )
              : undefined
          // a cancel accepted during that check still counts
          if (cancelRequested) settleStopped(settled, consumedMs)
          else if (worktreeProblem)
            requireInput(
              settled,
              `The task finished, but its worktree failed verification: ${worktreeProblem}`
            )
          else
          {
            settled.status = settled.settledStatus
            delete settled.settledStatus
            appendJobEvent(
              job.id,
              settled.status,
              'Worker and task commands have stopped.'
            )
            writeJob(settled)
          }
        }
        else settleStopped(settled, consumedMs)
        rmSync(paths.active)
      }
      catch (error)
      {
        failClosed(error)
        // stop the worker first so its flushed events precede this one;
        // leave ownership journals intact when cleanup cannot be proved
        if (activeOwner) await terminateOwnedGroup(activeOwner).catch(() =>
        {})
        else child.kill('SIGTERM')
        // a worker that survives even this must not keep the process alive;
        // active.json lets the next supervisor try again
        if (child.connected) child.disconnect()
        child.unref()
        noteJobEvent(
          job.id,
          'error',
          `Queue stopped: ${toErrorMessage(error)}. The next task command restarts the supervisor and recovers this task.`
        )
      }
      finally
      {
        if (forceStop) clearTimeout(forceStop)
        if (budgetStop) clearInterval(budgetStop)
        budgetStop = undefined
        forceStop = undefined
        abandonWorker = undefined
        active = undefined
        activeId = undefined
        activeOwner = undefined
      }
    }
  }

  const kick = () =>
  {
    // a blocked supervisor keeps its pending fail-closed shutdown
    if (blocked) return
    if (idle) clearTimeout(idle)
    if (queueRun || stopping) return
    queueRun = drain()
      .catch(failClosed)
      .finally(() =>
      {
        queueRun = undefined
        if (!stopping && !blocked)
        {
          try
          {
            if (listJobs().some((job) => job.status === 'queued'))
            {
              kick()
              return
            }
          }
          catch (error)
          {
            failClosed(error)
            return
          }
          // an idle supervisor is demand-started again by the next mutating client
          idle = setTimeout(shutdown, 60_000)
        }
      })
  }

  // a request the record cannot hold is the client's error; failing it here,
  // before any event or environment changes, keeps the queue running
  const assertStorable = (job: JobRecord) =>
  {
    if (!isValidJobRecord(job))
      throw new Error(
        'This request would make the task record invalid; nothing was changed.'
      )
  }

  // checked again after each wait: a request must not change a task once the
  // supervisor is stopping or its client has given up and reported a failure
  const refusal = (socket: Socket): JobResponse | undefined =>
  {
    if (socket.destroyed)
      return { ok: false, error: 'The client stopped waiting.' }
    if (blocked)
      return {
        ok: false,
        error: `${blocked} The task supervisor is restarting; retry shortly.`,
      }
    if (stopping || retiring)
      return { ok: false, error: 'Task supervisor is stopping. Retry shortly.' }
    return undefined
  }

  const handle = async (
    request: JobRequest,
    socket: Socket
  ): Promise<JobResponse> =>
  {
    const refused = refusal(socket)
    if (refused) return refused
    if (request.action === 'ping')
    {
      // clients ping before each request, so a pending idle shutdown must not
      // close the socket between that ping and the request that follows
      if (idle && !queueRun)
      {
        clearTimeout(idle)
        idle = setTimeout(shutdown, 60_000)
      }
      return { ok: true }
    }
    if (request.action === 'retire_if_idle')
    {
      const busy =
        Boolean(queueRun) ||
        Boolean(active) ||
        listJobs().some((entry) => entry.status === 'queued')
      if (busy)
      {
        return {
          ok: false,
          error:
            'An older task supervisor is still finishing a task. Wait for it to finish and retry.',
        }
      }
      retiring = true
      if (idle) clearTimeout(idle)
      // let this reply flush before closing client sockets
      idle = setTimeout(shutdown, 50)
      return { ok: true }
    }
    const job = readJob(request.id)
    if (request.action === 'edit')
    {
      if (
        job.status !== 'draft' ||
        jobSpecDigest(job.spec) !== request.digest
      )
      {
        throw new Error(
          'This draft changed or was started. Reload it before editing.'
        )
      }
      job.spec = request.spec
      job.updatedAt = new Date().toISOString()
      persistControl(() => writeJob(job))
    }
    else if (request.action === 'start')
    {
      if (job.status !== 'draft')
        throw new Error('Only a draft task can be started.')
      if (request.digest !== jobSpecDigest(job.spec))
        throw new Error('The draft changed. Review it before starting.')
      // the record may have been edited on disk since it was planned
      assertVisibleJobCommands(job.spec)
      job.approval = {
        digest: request.digest,
        hostShell: true,
        approvedAt: new Date().toISOString(),
      }
      job.status = 'queued'
      // a draft's notice about local config files has been read by now
      delete job.error
      job.queuedAt = new Date().toISOString()
      job.queueOrder =
        Math.max(0, ...listJobs().map((entry) => entry.queueOrder ?? 0)) + 1
      assertStorable(job)
      environments.set(job.id, request.environment!)
      persistControl(() =>
      {
        appendJobEvent(job.id, 'queued', 'Approved task added to the queue.')
        writeJob(job)
      })
      kick()
    }
    else if (request.action === 'cancel')
    {
      if (job.status === 'running')
      {
        if (activeId !== job.id)
          throw new Error(
            'Task ownership is uncertain; cancellation was not sent.'
          )
        try
        {
          writeJsonFile(paths.cancel, { jobId: job.id })
        }
        catch
        {
          // only a crash report needs it, so a full disk must not stop a cancel
        }
        cancelRequested = true
        stopWorker()
      }
      else if (canCancelJob(job))
      {
        // unprovable leftovers block only this task's control, not the queue
        await cleanupJobProcesses(job.id)
        const refusedNow = refusal(socket)
        if (refusedNow) return refusedNow
        environments.delete(job.id)
        job.status = 'cancelled'
        persistControl(() => writeJob(job))
      }
    }
    else
    {
      if (!canContinueJob(job))
      {
        throw new Error('Only a settled or interrupted task can be continued.')
      }
      if (!job.approval || job.approval.digest !== jobSpecDigest(job.spec))
      {
        throw new Error(
          'Task approval no longer matches its specification. Prepare a new draft.'
        )
      }
      if (job.consumedMs >= job.spec.activeTimeLimitMs)
      {
        throw new Error(
          'This task exhausted its approved time. Prepare a new task with an appropriate limit.'
        )
      }
      await cleanupJobProcesses(job.id)
      const refusedNow = refusal(socket)
      if (refusedNow) return refusedNow
      // new words replace the old; w/o any, words no writable turn has
      // finished are still owed to the owner. empty marks a plain resume
      job.continuation = request.instructions.trim()
        ? request.instructions
        : (job.continuation ?? '')
      job.resumeSetup = request.setupResolution
      job.resumeShell = request.shellResolution
      job.status = 'queued'
      job.queuedAt = new Date().toISOString()
      job.queueOrder =
        Math.max(0, ...listJobs().map((entry) => entry.queueOrder ?? 0)) + 1
      delete job.error
      assertStorable(job)
      environments.set(job.id, request.environment!)
      persistControl(() =>
      {
        appendJobEvent(
          job.id,
          'queued',
          'Explicit continuation queued; consumed time and repair attempts are retained.'
        )
        writeJob(job)
      })
      kick()
    }
    return { ok: true, job: readJob(job.id) }
  }

  const server = createServer((socket) =>
  {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
    socket.on('error', () =>
    {})
    socket.setTimeout(10_000, () => socket.destroy())
    let buffer = ''
    let received = false
    // multibyte characters may straddle chunk boundaries
    const decoder = new StringDecoder('utf8')
    socket.on('data', (chunk) =>
    {
      if (received) return
      buffer += decoder.write(chunk)
      if (buffer.length > 8 * 1024 * 1024)
      {
        socket.destroy()
        return
      }
      if (!buffer.includes('\n')) return
      received = true
      serial = serial
        .then(async () =>
        {
          try
          {
            const message = JSON.parse(
              buffer.slice(0, buffer.indexOf('\n'))
            ) as { token?: unknown; request?: unknown }
            if (message.token !== owner.token)
              throw new Error('Task control authentication failed.')
            const response = await handle(
              validateRequest(message.request),
              socket
            )
            socket.end(`${JSON.stringify(response)}\n`)
          }
          catch (error)
          {
            socket.end(
              `${JSON.stringify({ ok: false, error: toErrorMessage(error) })}\n`
            )
          }
        })
        .catch(() =>
        {
          socket.destroy()
        })
    })
  })
  let resolveStopped: () => void = () =>
  {}
  const stopped = new Promise<void>((resolve) =>
  {
    resolveStopped = resolve
  })
  function shutdown(): void
  {
    if (stopping) return
    stopping = true
    if (idle) clearTimeout(idle)
    stopWorker()
    for (const socket of sockets) socket.destroy()
    server.close(() => resolveStopped())
  }

  try
  {
    await recoverPreviousWorker()
    rmSync(paths.socket, { force: true })
    await new Promise<void>((resolve, reject) =>
    {
      server.once('error', reject)
      server.listen(paths.socket, () =>
      {
        chmodSync(paths.socket, 0o600)
        resolve()
      })
    })
    signal?.addEventListener('abort', shutdown, { once: true })
    if (signal?.aborted) shutdown()
    else kick()
    await stopped
    await serial
    await queueRun
    parkQueuedJobs()
  }
  finally
  {
    signal?.removeEventListener('abort', shutdown)
    if (idle) clearTimeout(idle)
    if (forceStop) clearTimeout(forceStop)
    // the lock goes last, so a successor cannot have its files removed here
    try
    {
      rmSync(paths.socket, { force: true })
      rmSync(paths.owner, { force: true })
    }
    finally
    {
      lock.release()
    }
  }
}
