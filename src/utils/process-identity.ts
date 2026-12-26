// src/utils/process-identity.ts
// start-time & boot identity reads that tell a live owner from a reused pid

import {
  execFile,
  execFileSync,
  type ExecFileException,
} from 'node:child_process'
import { readFileSync, readlinkSync } from 'node:fs'
import { uptime } from 'node:os'
import { childProcessEnv } from './process.js'

const PS_PATH = '/bin/ps'
// one clock & locale, so a recorded start time stays comparable as a string
const PS_ENV = childProcessEnv({ TZ: 'UTC', LC_ALL: 'C' })
// start time, group, & state from one ps row
const IDENTITY_COLUMNS = ['-o', 'lstart=', '-o', 'pgid=', '-o', 'stat=']
// ps lstart in the C locale, e.g. "Sun Nov  8 17:44:26 2026"
const PS_START_TIME =
  /^[A-Z][a-z]{2} [A-Z][a-z]{2} [ \d]\d \d{2}:\d{2}:\d{2} \d{4}/
// "<boot id>:<pid namespace inode>:<start ticks since boot>" from procfs
const LINUX_START_TIME = /^([0-9a-f-]{36}):(\d+):(\d+)$/
// the lease check runs inside a SQLite write transaction, so bound the spawn
const SYNC_READ_TIMEOUT_MS = 1_000
const BOOT_ID = /^[0-9a-f-]{36}$/
const LINUX_MACHINE_ID = /^[0-9a-f]{32}$/
const DARWIN_PLATFORM_UUID =
  /"IOPlatformUUID"\s*=\s*"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})"/i
const LINUX_MACHINE_ID_PATHS = ['/etc/machine-id', '/var/lib/dbus/machine-id']
const ALL_ZERO_ID = /^[0-]+$/
// never equal to recorded start ticks, which are digits only
const EXITED = 'exited'
let bootIdentityValue: Promise<string | undefined> | undefined
let machineIdentityValue: string | undefined

// a zombie has exited and only waits for its parent to collect it
function isZombieRow(row: string): boolean
{
  return row.split(/\s+/).at(-1)!.startsWith('Z')
}

// "<lstart> <pgid>" from one ps row; a missing or zombie process reads as gone
function identityFromRow(row: string): string | undefined
{
  if (!row || isZombieRow(row)) return undefined
  const state = row.split(/\s+/).at(-1)!
  return row.slice(0, -state.length).trim() || undefined
}

function linuxBootId(): string | undefined
{
  try
  {
    const identity = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8')
      .trim()
      .toLowerCase()
    return BOOT_ID.test(identity) ? identity : undefined
  }
  catch
  {
    return undefined
  }
}

// the inode of this process's pid namespace, e.g. "4026531836" from
// "pid:[4026531836]"; a recorded pid only names a process inside it
function linuxPidNamespace(): string | undefined
{
  try
  {
    return /^pid:\[(\d+)\]$/.exec(readlinkSync('/proc/self/ns/pid'))?.[1]
  }
  catch
  {
    return undefined
  }
}

// procfs start ticks count from boot, so a wall-clock step never moves them
// the way it moves ps lstart; EXITED for a zombie, undefined when unreadable
function linuxStartTicks(procEntry: string): string | undefined
{
  try
  {
    const stat = readFileSync(`/proc/${procEntry}/stat`, 'utf8')
    // fields after "(comm)" start at state (field 3); starttime is field 22
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
    const ticks = fields[19]
    if (fields[0] === 'Z' || fields[0] === 'X') return EXITED
    return ticks && /^\d+$/.test(ticks) ? ticks : undefined
  }
  catch
  {
    return undefined
  }
}

// /proc/<pid> names the right process only when the mounted procfs belongs
// to this pid namespace, as after `unshare -p` without --mount-proc it may not
function procMatchesPidNamespace(): boolean
{
  try
  {
    return readlinkSync('/proc/self') === String(process.pid)
  }
  catch
  {
    return false
  }
}

// a record from another boot is dead whatever its pid; one from another pid
// namespace names an unrelated pid here, so it stays unknown (alive)
function isLinuxRecordGone(
  pid: number,
  [, bootId, namespace, ticks]: RegExpExecArray
): boolean
{
  const liveBootId = linuxBootId()
  if (!liveBootId) return false
  if (liveBootId !== bootId) return true
  if (linuxPidNamespace() !== namespace) return false
  if (isPidAbsent(pid)) return true
  if (!procMatchesPidNamespace()) return false
  const liveTicks = linuxStartTicks(String(pid))
  return liveTicks !== undefined && liveTicks !== ticks
}

// only ESRCH proves absence; EPERM means some process holds the pid
export function isPidAbsent(pid: number): boolean
{
  try
  {
    process.kill(pid, 0)
    return false
  }
  catch (error)
  {
    return (error as NodeJS.ErrnoException | undefined)?.code === 'ESRCH'
  }
}

function readPsRow(pid: number): string
{
  try
  {
    return execFileSync(PS_PATH, ['-p', String(pid), ...IDENTITY_COLUMNS], {
      env: PS_ENV,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: SYNC_READ_TIMEOUT_MS,
    }).trim()
  }
  catch
  {
    return ''
  }
}

function startTimeFromRow(row: string): string | undefined
{
  return PS_START_TIME.exec(identityFromRow(row) ?? '')?.[0]
}

// like ownProcessStartTime, for any live pid; only Linux has one that a clock
// step cannot move
export function linuxProcessStartTime(pid: number): string | undefined
{
  if (process.platform !== 'linux' || !procMatchesPidNamespace())
    return undefined
  const bootId = linuxBootId()
  const namespace = linuxPidNamespace()
  const ticks = linuxStartTicks(String(pid))
  return bootId && namespace && ticks && ticks !== EXITED
    ? `${bootId}:${namespace}:${ticks}`
    : undefined
}

// whether a live pid is still the process a start time was recorded for;
// undefined when this pid namespace or platform cannot tell
export function hasStartTime(
  pid: number,
  recorded: string
): boolean | undefined
{
  const live = linuxProcessStartTime(pid)
  const then = LINUX_START_TIME.exec(recorded)
  if (!live || !then) return undefined
  if (live === recorded) return true
  const now = LINUX_START_TIME.exec(live)!
  return then[1] !== now[1] || then[2] === now[2] ? false : undefined
}

// an opaque start time for this process, equal only for the same process in
// the same boot & pid namespace, or undefined when it cannot be read
export function ownProcessStartTime(): string | undefined
{
  if (process.platform === 'linux')
  {
    const bootId = linuxBootId()
    const namespace = linuxPidNamespace()
    const ticks = linuxStartTicks('self')
    return bootId && namespace && ticks
      ? `${bootId}:${namespace}:${ticks}`
      : undefined
  }
  if (process.platform === 'darwin')
    return startTimeFromRow(readPsRow(process.pid))
  return undefined
}

// whether a pid recorded w/ a start time is conclusively no longer that
// process: absent, a zombie, or one whose known start time differs. a value
// that is not a known start time for this platform only recovers on absence
export function isRecordedProcessGone(
  pid: number,
  recordedStartTime: string
): boolean
{
  const linux = LINUX_START_TIME.exec(recordedStartTime)
  if (linux && process.platform === 'linux')
    return isLinuxRecordGone(pid, linux)
  if (isPidAbsent(pid)) return true
  if (process.platform !== 'darwin') return false
  if (PS_START_TIME.exec(recordedStartTime)?.[0] !== recordedStartTime)
    return false
  const row = readPsRow(pid)
  if (row && isZombieRow(row)) return true
  const liveStartTime = startTimeFromRow(row)
  return liveStartTime !== undefined && liveStartTime !== recordedStartTime
}

// explain missing or blocked /bin/ps in terms of the package users install
export function psLaunchError(error: ExecFileException): Error
{
  if (
    error.code === 'ENOENT' ||
    error.code === 'EACCES' ||
    error.code === 'EPERM'
  )
  {
    return new Error(
      `Background tasks require ${PS_PATH} (usually in the procps package on Linux), which could not be executed (${error.message}).`,
      { cause: error }
    )
  }
  return error
}

// start time and process group distinguish a live owner from a reused pid
export function processIdentity(pid: number): Promise<string | undefined>
{
  return new Promise((resolve, reject) =>
  {
    execFile(
      PS_PATH,
      ['-p', String(pid), ...IDENTITY_COLUMNS],
      { env: PS_ENV },
      (error, stdout) =>
      {
        if (error && Number(error.code) !== 1) reject(psLaunchError(error))
        else resolve(identityFromRow(stdout.trim()))
      }
    )
  })
}

function readLinuxMachineId(): string | undefined
{
  for (const path of LINUX_MACHINE_ID_PATHS)
  {
    try
    {
      const id = readFileSync(path, 'utf8').trim().toLowerCase()
      if (LINUX_MACHINE_ID.test(id) && !ALL_ZERO_ID.test(id))
        return `machine-id:${id}`
    }
    catch
    {
      // try the next standard path before falling back
    }
  }
  return undefined
}

function readDarwinMachineId(): string | undefined
{
  try
  {
    const output = execFileSync(
      '/usr/sbin/ioreg',
      ['-rd1', '-c', 'IOPlatformExpertDevice'],
      {
        env: childProcessEnv(),
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: SYNC_READ_TIMEOUT_MS,
      }
    )
    const uuid = DARWIN_PLATFORM_UUID.exec(output)?.[1]?.toLowerCase()
    return uuid && !ALL_ZERO_ID.test(uuid) ? `machine-id:${uuid}` : undefined
  }
  catch
  {
    return undefined
  }
}

// stable per-machine id that survives DHCP or network hostname changes;
// only successful reads are cached so a transient spawn failure retries
export function machineIdentity(): string | undefined
{
  if (machineIdentityValue !== undefined) return machineIdentityValue
  const id =
    process.platform === 'linux'
      ? readLinuxMachineId()
      : process.platform === 'darwin'
        ? readDarwinMachineId()
        : undefined
  if (id !== undefined) machineIdentityValue = id
  return id
}

// approximate wall-clock epoch ms of the machine's last boot, or undefined
export function lastBootTimeMs(): number | undefined
{
  const upSeconds = uptime()
  if (!Number.isFinite(upSeconds) || upSeconds < 0) return undefined
  const boot = Date.now() - upSeconds * 1_000
  return Number.isFinite(boot) && boot > 0 ? boot : undefined
}

// whether a recorded value has the shape of a boot identity
export function isBootIdentity(value: string): boolean
{
  return BOOT_ID.test(value)
}

// a record from an earlier boot cannot own any live process, whatever its pid.
// macOS ownership depends on it; on Linux it is a best-effort shortcut, so an
// unreadable boot id leaves ownership to the identity checks as before
export function bootIdentity(): Promise<string | undefined>
{
  if (bootIdentityValue) return bootIdentityValue
  const pending =
    process.platform === 'linux'
      ? Promise.resolve(linuxBootId())
      : darwinBootSession()
  bootIdentityValue = pending
  // a read that failed or found nothing is tried again next time
  const forget = () =>
  {
    if (bootIdentityValue === pending) bootIdentityValue = undefined
  }
  pending.then((id) => id ?? forget(), forget)
  return pending
}

function darwinBootSession(): Promise<string>
{
  return new Promise((resolve, reject) =>
  {
    execFile(
      '/usr/sbin/sysctl',
      ['-n', 'kern.bootsessionuuid'],
      { env: childProcessEnv() },
      (error, stdout) =>
      {
        const identity = stdout.trim().toLowerCase()
        if (error || !BOOT_ID.test(identity))
          reject(
            new Error(
              'Cannot establish the macOS boot identity for task ownership.'
            )
          )
        else resolve(identity)
      }
    )
  })
}
