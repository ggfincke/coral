// src/jobs/process.ts
// own task process groups through launch barriers, identity checks, and joined exit

import { randomUUID } from 'node:crypto'
import { execFile, spawn } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { ensurePrivateDir } from '../utils/fs.js'
import { toErrorMessage } from '../utils/errors.js'
import { writeJsonFile } from '../utils/json.js'
import {
  bootIdentity,
  hasStartTime,
  isBootIdentity,
  linuxProcessStartTime,
  processIdentity,
  psLaunchError,
} from '../utils/process-identity.js'
import {
  BoundedOutput,
  childProcessEnv,
  drainChildOutput,
} from '../utils/process.js'
import { sanitizeUntrustedText } from '../utils/untrusted-text.js'
import { jobDirectory } from './store.js'
import { queryDarwinProcesses } from './darwin-process.js'

export { processIdentity }

const OUTPUT_LIMIT = 1024 * 1024
const PROCESS_TOKEN_KEY = 'CORAL_JOB_PROCESS_TOKEN'

export interface OwnedJobProcess
{
  pid: number
  token: string
  identity: string
  uniqueId?: string
  bootId?: string
  // from linuxProcessStartTime; identity moves when the clock is set, this not
  startTime?: string
}

export interface JobCommandOptions
{
  cwd: string
  signal?: AbortSignal
  timeoutMs?: number
  jobId?: string
}

export function assertJobsPlatform(): void
{
  if (process.platform !== 'darwin' && process.platform !== 'linux')
  {
    throw new Error('Background coding tasks currently require macOS or Linux.')
  }
}

function ps(args: string[], maxBuffer = OUTPUT_LIMIT): Promise<string>
{
  return new Promise((resolve, reject) =>
  {
    execFile(
      '/bin/ps',
      args,
      { maxBuffer, env: childProcessEnv({ TZ: 'UTC', LC_ALL: 'C' }) },
      (error, stdout) =>
      {
        if (error && Number(error.code) !== 1) reject(psLaunchError(error))
        else resolve(stdout.trim())
      }
    )
  })
}

// inherited launch tokens identify ordinary descendants that create a new session
async function tokenMembers(token: string): Promise<number[]>
{
  const rows = await ps(
    ['axeww', '-o', 'pid=', '-o', 'stat=', '-o', 'args='],
    64 * 1024 * 1024
  )
  const marker = `${PROCESS_TOKEN_KEY}=${token}`
  return rows.split('\n').flatMap((row) =>
  {
    const fields = row.trim().split(/\s+/)
    return fields.includes(marker) && !fields[1]?.startsWith('Z')
      ? [Number(fields[0])]
      : []
  })
}

// the start time in a processIdentity value ("<lstart> <pgid>"), or undefined
// when the value is not one this module recorded
function identityStartMs(identity: string): number | undefined
{
  const split = identity.trimEnd().lastIndexOf(' ')
  // ps prints it in UTC, w/o naming the zone
  const started = Date.parse(`${identity.slice(0, split)} UTC`)
  return split > 0 && Number.isFinite(started) ? started : undefined
}

async function groupMembers(pid: number): Promise<number[]>
{
  const rows = await ps(['-ax', '-o', 'pid=', '-o', 'pgid=', '-o', 'stat='])
  return rows.split('\n').flatMap((row) =>
  {
    const [member, group, state] = row.trim().split(/\s+/)
    return Number(group) === pid && !state?.startsWith('Z')
      ? [Number(member)]
      : []
  })
}

export async function captureOwnedProcess(
  pid: number,
  token: string
): Promise<OwnedJobProcess>
{
  const identity = await processIdentity(pid)
  if (!identity)
    throw new Error('Task process exited before its launch was recorded.')
  if (Number(identity.trim().split(/\s+/).at(-1)) !== pid)
  {
    throw new Error(
      'Task process did not receive an independent process group.'
    )
  }
  if (process.platform === 'darwin')
  {
    const birth = (await queryDarwinProcesses([pid]))[0]
    if (!birth)
      throw new Error(
        'Task process exited before its birth identity was recorded.'
      )
    return {
      pid,
      token,
      identity,
      uniqueId: birth.uniqueId,
      bootId: await bootIdentity(),
    }
  }
  const bootId = await bootIdentity()
  const startTime = linuxProcessStartTime(pid)
  return {
    pid,
    token,
    identity,
    ...(bootId ? { bootId } : {}),
    ...(startTime ? { startTime } : {}),
  }
}

// kernel parent identities survive reparenting and cover protected macOS binaries
async function darwinDescendants(
  owner: OwnedJobProcess
): Promise<Map<number, string>>
{
  const descendants = new Map<number, string>()
  if (process.platform !== 'darwin' || !owner.uniqueId || !owner.bootId)
    return descendants
  const processes = await queryDarwinProcesses()
  const identities = new Set([owner.uniqueId])
  let changed = true
  while (changed)
  {
    changed = false
    for (const candidate of processes)
    {
      if (descendants.has(candidate.pid)) continue
      if (
        identities.has(candidate.uniqueId) ||
        identities.has(candidate.parentUniqueId)
      )
      {
        descendants.set(candidate.pid, candidate.uniqueId)
        identities.add(candidate.uniqueId)
        changed = true
      }
    }
  }
  return descendants
}

async function memberStartKey(pid: number): Promise<string | undefined>
{
  return linuxProcessStartTime(pid) ?? (await processIdentity(pid))
}

async function rememberGroupMembers(
  members: number[],
  seen?: Map<number, string>
): Promise<void>
{
  if (!seen) return
  for (const member of members)
  {
    const key = await memberStartKey(member)
    if (key) seen.set(member, key)
  }
}

async function inspectOwnedGroup(
  owner: OwnedJobProcess,
  seen?: Map<number, string>
): Promise<{ members: number[]; groupOwned: boolean }>
{
  decodeOwner(owner)
  if (owner.bootId)
  {
    const current = await bootIdentity()
    if (current !== undefined && current !== owner.bootId)
      return { members: [], groupOwned: false }
  }
  const members = await groupMembers(owner.pid)
  const detached = await tokenMembers(owner.token)
  const native = await darwinDescendants(owner)
  const proven = new Set([...detached, ...native.keys()])
  if (seen?.size)
  {
    for (const member of members)
    {
      const expected = seen.get(member)
      if (expected !== undefined && (await memberStartKey(member)) === expected)
        proven.add(member)
    }
  }
  if (!members.length) return { members: [...proven], groupOwned: false }
  const identity = await processIdentity(owner.pid)
  if (
    native.get(owner.pid) === owner.uniqueId &&
    owner.uniqueId &&
    identity !== undefined &&
    identity !== owner.identity
  )
    throw new Error(
      `Cannot establish ownership of task process group ${owner.pid}; queue is blocked.`
    )
  const sameStart = owner.startTime
    ? hasStartTime(owner.pid, owner.startTime)
    : undefined
  const leaderOurs =
    identity !== undefined &&
    (sameStart ?? identity === owner.identity) &&
    (!owner.uniqueId || native.get(owner.pid) === owner.uniqueId)
  if (leaderOurs)
  {
    await rememberGroupMembers(members, seen)
    return { members: [...new Set([...members, ...proven])], groupOwned: true }
  }
  // * a pgid in use is never reallocated, so a live leader pid w/ another start
  // was reused after the recorded group emptied; never signal its members
  const recordedStart = identityStartMs(owner.identity)
  const liveStart =
    identity === undefined ? undefined : identityStartMs(identity)
  const reusedLeader =
    identity !== undefined &&
    !proven.has(owner.pid) &&
    (!owner.uniqueId || native.get(owner.pid) !== owner.uniqueId) &&
    (sameStart === undefined
      ? recordedStart !== undefined &&
        liveStart !== undefined &&
        liveStart > recordedStart
      : !sameStart)
  if (reusedLeader) return { members: [...proven], groupOwned: false }

  // once the leader exits and at least one live member of this pgid is proven
  // ours, the pgid has never emptied or been reallocated, so the group is ours
  if (identity === undefined && members.some((member) => proven.has(member)))
  {
    await rememberGroupMembers(members, seen)
    return { members: [...new Set([...members, ...proven])], groupOwned: true }
  }

  // after the leader exits w/ no proven member yet, every descendant needs the token
  for (const member of members)
  {
    if (proven.has(member)) continue
    const args = await ps(['eww', '-p', String(member), '-o', 'args='])
    if (!args) continue
    const marker = `${PROCESS_TOKEN_KEY}=${owner.token}`
    if (!args.split(/\s+/).includes(marker))
    {
      throw new Error(
        `Cannot establish ownership of task process group ${owner.pid}; queue is blocked.`
      )
    }
  }
  return { members: [...new Set([...members, ...proven])], groupOwned: true }
}

export async function ownedGroupMembers(
  owner: OwnedJobProcess
): Promise<number[]>
{
  return (await inspectOwnedGroup(owner)).members
}

async function waitForGroup(
  owner: OwnedJobProcess,
  durationMs: number,
  seen?: Map<number, string>
): Promise<boolean>
{
  const until = performance.now() + durationMs
  do
  {
    if (!(await inspectOwnedGroup(owner, seen)).members.length) return true
    await new Promise((resolve) => setTimeout(resolve, 25))
  } while (performance.now() < until)
  // the last sleep may have been a long one, as when the host was suspended
  return !(await inspectOwnedGroup(owner, seen)).members.length
}

export async function terminateOwnedGroup(
  owner: OwnedJobProcess
): Promise<void>
{
  const seen = new Map<number, string>()
  for (const signal of ['SIGTERM', 'SIGKILL'] as const)
  {
    const { members, groupOwned } = await inspectOwnedGroup(owner, seen)
    if (!members.length) return
    const native = await darwinDescendants(owner)
    // * signal the whole group whenever this pass proved the group is ours;
    // avoids comparing two ps snapshots while children are forking
    if (groupOwned)
    {
      try
      {
        process.kill(-owner.pid, signal)
      }
      catch (error)
      {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
      }
    }
    for (const member of members)
    {
      const key = await memberStartKey(member)
      if (!key) continue
      const provenSeen = seen.get(member) === key
      if (!provenSeen)
      {
        const args = await ps(['eww', '-p', String(member), '-o', 'args='])
        if (
          !args.split(/\s+/).includes(`${PROCESS_TOKEN_KEY}=${owner.token}`)
        )
        {
          const uniqueId = native.get(member)
          if (
            !uniqueId ||
            (await queryDarwinProcesses([member]))[0]?.uniqueId !== uniqueId
          )
            continue
        }
      }
      if ((await memberStartKey(member)) !== key) continue
      try
      {
        process.kill(member, signal)
      }
      catch (error)
      {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
      }
    }
    if (await waitForGroup(owner, 1500, seen)) return
  }
  throw new Error(
    `Task process group ${owner.pid} has not stopped; queue is blocked.`
  )
}

function processesDirectory(id: string): string
{
  const directory = join(jobDirectory(id), 'processes')
  ensurePrivateDir(directory)
  return directory
}

export function decodeOwner(value: unknown): OwnedJobProcess
{
  const owner = value as Partial<OwnedJobProcess> | null
  if (
    !owner ||
    !Number.isSafeInteger(owner.pid) ||
    Number(owner.pid) <= 1 ||
    typeof owner.token !== 'string' ||
    !/^[0-9a-f-]{36}$/.test(owner.token) ||
    typeof owner.identity !== 'string' ||
    !owner.identity ||
    (owner.uniqueId !== undefined &&
      (typeof owner.uniqueId !== 'string' ||
        !/^[1-9][0-9]*$/.test(owner.uniqueId))) ||
    (owner.bootId !== undefined &&
      (typeof owner.bootId !== 'string' || !isBootIdentity(owner.bootId))) ||
    (owner.startTime !== undefined &&
      (typeof owner.startTime !== 'string' || !owner.startTime))
  )
    throw new Error('Invalid task process ownership record; queue is blocked.')
  return owner as OwnedJobProcess
}

export async function cleanupJobProcesses(id: string): Promise<void>
{
  // looking for leftovers must not recreate a task folder the user deleted
  const directory = join(jobDirectory(id), 'processes')
  if (!existsSync(directory)) return
  for (const name of readdirSync(directory))
  {
    if (!/^[0-9a-f-]{36}\.json$/.test(name)) continue
    const path = join(directory, name)
    try
    {
      const owner = decodeOwner(JSON.parse(readFileSync(path, 'utf8')))
      await terminateOwnedGroup(owner)
    }
    catch (error)
    {
      throw new Error(
        `${toErrorMessage(error)} Process record: ${path}. If none of that task's commands are still running, remove the record and retry.`,
        { cause: error }
      )
    }
    rmSync(path)
  }
}

interface CommandExit
{
  code: number | null
  signal: NodeJS.Signals | null
}

function exitNote({ code, signal }: CommandExit): string | undefined
{
  if (signal) return `Command killed by ${signal}.`
  return code === 0 ? undefined : `Command exited with status ${String(code)}.`
}

export async function runJobCommand(
  command: string,
  options: JobCommandOptions
): Promise<{ ok: boolean; output: string }>
{
  assertJobsPlatform()
  options.signal?.throwIfAborted()
  const token = randomUUID()
  // no command starts until its independently owned process group is durably recorded
  const child = spawn(
    '/bin/bash',
    [
      '--noprofile',
      '--norc',
      '-p',
      '-c',
      'IFS= builtin read -r coral_launch || builtin exit 125; builtin exec /bin/bash -c "$1"',
      'coral-task',
      command,
    ],
    {
      cwd: options.cwd,
      detached: true,
      env: childProcessEnv({ [PROCESS_TOKEN_KEY]: token }),
      stdio: ['pipe', 'pipe', 'pipe'],
    }
  )
  // stdout & stderr interleave in arrival order, each w/ its own decoder
  const output = new BoundedOutput(OUTPUT_LIMIT)
  const flushes = [child.stdout, child.stderr].map((stream) =>
    output.capture(stream)
  )
  child.stdin.on('error', () =>
  {})
  const exited = new Promise<CommandExit>((resolve, reject) =>
  {
    child.once('error', reject)
    child.once('exit', (code, signal) => resolve({ code, signal }))
  })
  // attach a rejection handler before awaiting process-identity I/O
  void exited.catch(() =>
  {})
  let owner: OwnedJobProcess | undefined
  let recordPath: string | undefined
  let stop: Promise<void> | undefined
  let stopError: unknown
  let stopNote: string | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  const requestStop = (note: string) =>
  {
    stopNote ??= note
    child.stdin.end()
    if (owner && !stop)
    {
      stop = terminateOwnedGroup(owner).catch((error: unknown) =>
      {
        stopError = error
        // wake the worker even when group ownership cannot be established
        child.kill('SIGTERM')
      })
    }
  }
  const onAbort = () => requestStop('Command cancelled.')
  const clearStopWatch = () =>
  {
    if (timer) clearTimeout(timer)
    options.signal?.removeEventListener('abort', onAbort)
  }
  try
  {
    if (!child.pid) throw new Error('Could not launch task command.')
    owner = await captureOwnedProcess(child.pid, token)
    if (options.jobId)
    {
      recordPath = join(processesDirectory(options.jobId), `${token}.json`)
      writeJsonFile(recordPath, owner)
    }
    options.signal?.addEventListener('abort', onAbort, { once: true })
    if (options.timeoutMs !== undefined)
    {
      const timeoutMs = Math.max(1, options.timeoutMs)
      timer = setTimeout(
        () => requestStop(`Command deadline expired after ${timeoutMs} ms.`),
        timeoutMs
      )
    }
    if (options.signal?.aborted) onAbort()
    else child.stdin.end('start\n')
    const exit = await exited
    // a finished command cannot time out or be cancelled during the checks below
    clearStopWatch()
    // 'exit' can fire before the last reads; descendants left holding the
    // pipes are stopped below
    await drainChildOutput([child.stdout, child.stderr])
    for (const flush of flushes) flush()
    await stop
    if (stopError) throw stopError
    const leftover = (await ownedGroupMembers(owner)).length > 0
    if (leftover) await terminateOwnedGroup(owner)
    if (recordPath) rmSync(recordPath)
    const notes = [
      stopNote,
      leftover
        ? 'Background descendants were stopped; task commands must remain foreground.'
        : undefined,
      // a stopped command's own status only says that it was stopped
      stopNote ? undefined : exitNote(exit),
    ].filter((note) => note !== undefined)
    return {
      ok: exit.code === 0 && notes.length === 0,
      output: sanitizeUntrustedText(
        [output.toString(), ...notes].join('\n')
      ).slice(-OUTPUT_LIMIT),
    }
  }
  finally
  {
    clearStopWatch()
    child.stdin.end()
    if (owner)
    {
      await terminateOwnedGroup(owner)
      if (recordPath) rmSync(recordPath, { force: true })
    }
    else child.kill('SIGTERM')
    await exited.catch(() =>
    {})
  }
}
