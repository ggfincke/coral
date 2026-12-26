// src/jobs/runtime.ts
// resolve private task-control paths, locks, the awake clock, and the Coral entrypoint

import { createHash } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
} from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import Database from 'better-sqlite3'
import { jobsDirectory } from './store.js'

// aliases and client-specific temporary directories must resolve to one supervisor
function canonicalJobsDirectory(): string
{
  let ancestor = resolve(jobsDirectory())
  const missing: string[] = []
  while (!existsSync(ancestor))
  {
    missing.unshift(basename(ancestor))
    ancestor = dirname(ancestor)
  }
  return join(realpathSync(ancestor), ...missing)
}

export function jobProcessEnvironment(
  base: NodeJS.ProcessEnv = process.env
): NodeJS.ProcessEnv
{
  return { ...base, CORAL_HOME: dirname(canonicalJobsDirectory()) }
}

function ensureOwnedDirectory(directory: string): void
{
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const info = lstatSync(directory)
  if (
    !info.isDirectory() ||
    info.isSymbolicLink() ||
    (process.getuid && info.uid !== process.getuid())
  )
  {
    throw new Error(
      'Task control directory is not privately owned by this user.'
    )
  }
  chmodSync(directory, 0o700)
}

export function jobRuntimePaths(): {
  directory: string
  socket: string
  lock: string
  workerLock: string
  owner: string
  active: string
  cancel: string
}
{
  const hash = createHash('sha256')
    .update(canonicalJobsDirectory())
    .digest('hex')
    .slice(0, 20)
  const directory = join(
    '/tmp',
    `coral-jobs-${process.getuid?.() ?? 'user'}-${hash}`
  )
  ensureOwnedDirectory(directory)
  // ownership sits beside the records it protects, since another container can
  // share CORAL_HOME but not /tmp; only the socket needs the short /tmp path
  const control = join(canonicalJobsDirectory(), 'control')
  ensureOwnedDirectory(control)
  return {
    directory,
    // an older supervisor deletes control.sock when it exits
    socket: join(directory, 'supervisor.sock'),
    lock: join(control, 'supervisor.sqlite'),
    workerLock: join(control, 'worker.sqlite'),
    owner: join(control, 'owner.json'),
    active: join(control, 'active.json'),
    cancel: join(control, 'cancel.json'),
  }
}

export interface JobLock
{
  release(): void
}

// * the kernel drops this lock when its holder dies, however it dies & whatever
// pid namespace it ran in, so nobody has to guess from a recorded pid. never
// open the file any other way: closing any descriptor on it frees the lock
export function takeJobLock(path: string): JobLock | undefined
{
  const database = new Database(path, { timeout: 0 })
  try
  {
    database.exec('BEGIN EXCLUSIVE')
    return { release: () => database.close() }
  }
  catch (error)
  {
    database.close()
    if ((error as { code?: string }).code === 'SQLITE_BUSY') return undefined
    throw error
  }
}

export async function waitForJobLock(
  path: string,
  waitMs: number
): Promise<JobLock | undefined>
{
  const until = performance.now() + waitMs
  for (;;)
  {
    const lock = takeJobLock(path)
    if (lock || performance.now() >= until) return lock
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}

// how often a running task records its active time
export const JOB_HEARTBEAT_MS = 1000
const MAX_AWAKE_TICK_MS = 2 * JOB_HEARTBEAT_MS

// whole awake ms since the previous call. a longer gap was host sleep or a
// frozen process, so it counts as one capped tick; some monotonic clocks keep
// running through sleep, so the clock alone is not enough
export function awakeTicker(): () => number
{
  let last = performance.now()
  return () =>
  {
    const now = performance.now()
    const elapsed = Math.floor(now - last)
    // keep the fraction, or frequent calls would each round time away
    last = elapsed > MAX_AWAKE_TICK_MS ? now : last + elapsed
    return Math.min(MAX_AWAKE_TICK_MS, elapsed)
  }
}

function resolvedJobEntrypoint(): { source: boolean; entry: string }
{
  const source = import.meta.url.endsWith('.ts')
  const entry = fileURLToPath(
    new URL(source ? '../cli/main.tsx' : '../cli/main.js', import.meta.url)
  )
  return { source, entry }
}

// fingerprint of the task code on disk, which a supervisor launched now would
// run; undefined when it cannot be read, as after the install was removed.
// always read fresh, so a Coral left open during an upgrade gets the new one
export function supervisorBuild(): string | undefined
{
  try
  {
    const { entry } = resolvedJobEntrypoint()
    const folder = dirname(fileURLToPath(import.meta.url))
    const files = [
      entry,
      fileURLToPath(new URL('../../package.json', import.meta.url)),
      ...readdirSync(folder)
        .sort()
        .map((name) => join(folder, name)),
    ]
    const hash = createHash('sha256')
    for (const file of files)
      hash.update(file).update('\0').update(readFileSync(file)).update('\0')
    return hash.digest('hex').slice(0, 16)
  }
  catch
  {
    return undefined
  }
}

export function coralJobProcessArgs(...args: string[]): string[]
{
  const { source, entry } = resolvedJobEntrypoint()
  return source
    ? ['--import', import.meta.resolve('tsx'), entry, 'jobs', ...args]
    : [entry, 'jobs', ...args]
}
