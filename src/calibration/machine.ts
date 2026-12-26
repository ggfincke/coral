// src/calibration/machine.ts
// read free memory & power state, & watch both while a request runs

import { totalmem } from 'node:os'
import { setTimeout as wait } from 'node:timers/promises'
import { formatBytes } from '../utils/bytes.js'
import { toError } from '../utils/errors.js'
import { execFileCommand } from '../utils/process.js'

const MiB = 1024 ** 2
const COMMAND_TIMEOUT_MS = 3_000
const SAMPLE_INTERVAL_MS = 200

// the limits below are hundredths of a percent of total memory, compared as
// whole numbers so a reading exactly on one does not fail on rounding
const BASIS_POINTS = 10_000

// memory counts as settled once this many readings in a row stay this close.
// one step of the whole percents a Mac reports has to pass as steady
const SETTLED_READINGS = 5
const SETTLED_POINTS = 150
const MAX_SETTLE_READINGS = 150

// an unload should bring free memory back to about where the run began. other
// apps move it, so a steady reading further off is still taken after the wait
const RECOVERED_POINTS = 300
const MAX_DRIFT_POINTS = 1_000

// one failed reading is a hiccup, a run of them means the numbers are gone
const MAX_FAILED_READINGS = 5
const READINGS_PER_POWER_CHECK = 25

// a GPU that lost this much holds part of the model. a desktop moves less, & one
// layer w/ its cache takes more
const GPU_IN_USE_MIB = 256

export interface MemoryMeter
{
  // ms between readings
  intervalMs: number
  // free bytes on all GPUs, or in system RAM on a Mac. in a trial, on the
  // fullest GPU that holds part of the model
  readFree(inTrial?: boolean): Promise<number>
  // denominator for baseline drift checks; smallest active GPU on multi-GPU
  baselineScaleBytes?(totalBytes: number): number | undefined
  // bytes macOS keeps in its memory compressor, 0 where there is none
  readCompressed(): Promise<number>
  // reject when the machine should not run a long load now
  checkPower(): Promise<void>
}

// ends the whole run, unlike an error that only fails one trial
export class CalibrationStop extends Error
{
  override readonly name = 'CalibrationStop'
}

// a Mac ran too low on memory, which is a measured miss
export class MemoryFloorError extends Error
{
  override readonly name = 'MemoryFloorError'
}

async function commandOutput(file: string, args: string[]): Promise<string>
{
  const result = await execFileCommand(file, args, {
    timeout: COMMAND_TIMEOUT_MS,
  })
  if (!result.ok) throw new Error(`${file} failed: ${result.message}`)
  return result.stdout
}

async function readGpuFreeMiB(): Promise<number[]>
{
  const output = await commandOutput('nvidia-smi', [
    '--query-gpu=memory.free',
    '--format=csv,noheader,nounits',
  ])
  const free: number[] = []
  for (const raw of output.split('\n'))
  {
    const line = raw.trim()
    if (!line) continue
    if (/^\d+$/.test(line)) free.push(Number(line))
    // skip [N/A] / [Not Supported] rows from integrated or MIG devices
    else if (!/^\[.+\]$/.test(line))
      throw new Error('nvidia-smi did not report free memory')
  }
  if (free.length === 0)
    throw new Error('nvidia-smi did not report free memory')
  return free
}

// Ollama can leave a small display card alone, & its low reading says nothing
// about the model. during a trial only GPUs that lost memory since the last
// reading w/o a model count
function nvidiaMeter(gpuBytes?: readonly number[]): MemoryMeter
{
  let rest: number[] = []
  let active: number[] = []
  return {
    intervalMs: SAMPLE_INTERVAL_MS,
    async readFree(inTrial = false)
    {
      const free = await readGpuFreeMiB()
      if (!inTrial)
      {
        rest = free
        return free.reduce((sum, amount) => sum + amount, 0) * MiB
      }
      const usedIndices: number[] = []
      const used: number[] = []
      for (let gpu = 0; gpu < free.length; gpu++)
      {
        const amount = free[gpu]!
        if ((rest[gpu] ?? 0) - amount >= GPU_IN_USE_MIB)
        {
          usedIndices.push(gpu)
          used.push(amount)
        }
      }
      if (usedIndices.length > 0) active = usedIndices
      // before the load no card counts yet, so report the one w/ the most room
      return (used.length > 0 ? Math.min(...used) : Math.max(...free)) * MiB
    },
    baselineScaleBytes(totalBytes: number)
    {
      const pool =
        gpuBytes && gpuBytes.length === rest.length
          ? active.length > 0
            ? active.map((gpu) => gpuBytes[gpu]!)
            : gpuBytes
          : undefined
      if (pool && pool.length > 0) return Math.min(...pool)
      return rest.length > 1 ? totalBytes / rest.length : totalBytes
    },
    readCompressed: async () => 0,
    async checkPower()
    {},
  }
}

const macMeter: MemoryMeter = {
  intervalMs: SAMPLE_INTERVAL_MS,
  async readFree()
  {
    const output = await commandOutput('memory_pressure', ['-Q'])
    const percent = Number(/(\d+)%/.exec(output)?.[1])
    if (!Number.isFinite(percent))
      throw new Error('memory_pressure did not report free memory')
    return (percent / 100) * totalmem()
  },
  async readCompressed()
  {
    const output = await commandOutput('vm_stat', [])
    const pageBytes = Number(/page size of (\d+) bytes/.exec(output)?.[1])
    const pages = Number(
      /Pages occupied by compressor:\s+(\d+)/.exec(output)?.[1]
    )
    if (!Number.isFinite(pageBytes * pages))
      throw new Error('vm_stat did not report compressed memory')
    return pages * pageBytes
  },
  async checkPower()
  {
    const output = await commandOutput('pmset', ['-g', 'batt'])
    if (!output.includes("drawing from 'AC Power'"))
      throw new CalibrationStop('This Mac is on battery. Plug it in first.')
  },
}

export function systemMemoryMeter(gpuBytes?: readonly number[]): MemoryMeter
{
  return process.platform === 'darwin' ? macMeter : nvidiaMeter(gpuBytes)
}

// why a run has to stop now. a slow pmset is not proof of a battery
export async function batteryStop(
  meter: MemoryMeter
): Promise<CalibrationStop | undefined>
{
  try
  {
    await meter.checkPower()
  }
  catch (error)
  {
    if (error instanceof CalibrationStop) return error
  }
  return undefined
}

// a long run must not end because one command was slow
async function readWithRetry(
  meter: MemoryMeter,
  signal: AbortSignal,
  read: () => Promise<number>
): Promise<number>
{
  for (let attempt = 1; ; attempt++)
  {
    signal.throwIfAborted()
    try
    {
      return await read()
    }
    catch (error)
    {
      if (attempt >= MAX_FAILED_READINGS) throw error
      await wait(meter.intervalMs, undefined, { signal })
    }
  }
}

// memory state w/ no model loaded
export interface Baseline
{
  freeBytes: number
  compressedBytes: number
}

// a large load makes macOS compress other apps' memory, & that stays used after
// the model is gone. only a drop beyond it can be another app or a slow unload
function missingBytes(now: Baseline, start: Baseline): number
{
  const compressed = Math.max(0, now.compressedBytes - start.compressedBytes)
  return start.freeBytes - now.freeBytes - compressed
}

// free memory rose, so another app gave some back while a model was loaded
export function gainedMemory(
  now: Baseline,
  before: Baseline,
  totalBytes: number
): boolean
{
  const gained =
    ((now.freeBytes - before.freeBytes) / totalBytes) * BASIS_POINTS
  return Math.round(gained) > RECOVERED_POINTS
}

// memory state once it stops moving. a Mac can report the old value for seconds
// after an unload, & a baseline read then would hide what the model uses
export async function settledBaseline(
  meter: MemoryMeter,
  signal: AbortSignal,
  totalBytes: number,
  start?: Baseline
): Promise<Baseline>
{
  const recent: number[] = []
  let missing = 0
  const points = (bytes: number, scale = totalBytes) =>
    Math.round((bytes / scale) * BASIS_POINTS)
  // scale discrete multi-GPU drift by the smallest active GPU, not summed VRAM
  const driftScale = () => meter.baselineScaleBytes?.(totalBytes) ?? totalBytes
  const steady = () =>
    recent.length === SETTLED_READINGS &&
    points(Math.max(...recent) - Math.min(...recent)) <= SETTLED_POINTS
  for (let reading = 0; reading < MAX_SETTLE_READINGS; reading++)
  {
    if (reading > 0) await wait(meter.intervalMs, undefined, { signal })
    recent.push(await readWithRetry(meter, signal, () => meter.readFree()))
    if (recent.length > SETTLED_READINGS) recent.shift()
    if (!steady()) continue
    const baseline: Baseline = {
      freeBytes: recent.at(-1)!,
      compressedBytes: await readWithRetry(meter, signal, () =>
        meter.readCompressed()
      ),
    }
    missing = start ? missingBytes(baseline, start) : 0
    // wait longer for a drop that may still recover, then accept a small one
    const limit =
      reading === MAX_SETTLE_READINGS - 1 ? MAX_DRIFT_POINTS : RECOVERED_POINTS
    if (points(missing, driftScale()) <= limit) return baseline
  }
  throw new CalibrationStop(
    steady()
      ? `Free memory is ${formatBytes(missing)} below where this run began. Close what was opened since, check that no other model is loaded, then try again.`
      : 'Free memory keeps moving. Close apps that are busy, then try again.'
  )
}

export interface WatchedRequest<T>
{
  lowestFree: number
  // exactly one is set
  value?: T
  error?: Error
}

// run one request while sampling free memory. it is aborted when memory drops
// below the floor, the power goes, or readings stop
export async function watchMemory<T>(
  meter: MemoryMeter,
  floorBytes: number,
  signal: AbortSignal,
  request: (signal: AbortSignal) => Promise<T>
): Promise<WatchedRequest<T>>
{
  const guard = new AbortController()
  const guarded = AbortSignal.any([signal, guard.signal])
  let lowestFree = Infinity
  let failures = 0
  let finished = false

  const sample = async () =>
  {
    try
    {
      const free = await meter.readFree(true)
      failures = 0
      lowestFree = Math.min(lowestFree, free)
      if (free < floorBytes)
        guard.abort(
          new MemoryFloorError('free memory ran too low, so it was stopped')
        )
    }
    catch (error)
    {
      if (++failures < MAX_FAILED_READINGS) return
      guard.abort(
        new CalibrationStop(
          `Free memory can no longer be read: ${toError(error).message}`
        )
      )
    }
  }
  const checkPower = async () =>
  {
    const stop = await batteryStop(meter)
    if (stop) guard.abort(stop)
  }
  const watch = async () =>
  {
    // nobody reads these numbers once the run is cancelled
    for (let reading = 1; !signal.aborted; reading++)
    {
      // a full check after the request too, when a prompt is at its largest
      const last = finished
      await sample()
      if (signal.aborted) return
      if (last || reading % READINGS_PER_POWER_CHECK === 0) await checkPower()
      if (guard.signal.aborted || (last && failures === 0)) return
      await wait(meter.intervalMs, undefined, { signal: guarded }).catch(
        () => undefined
      )
    }
  }

  const watching = watch()
  let outcome: { value: T } | { error: Error }
  try
  {
    outcome = { value: await request(guarded) }
    // a stream cut by an abort can end without throwing
    guarded.throwIfAborted()
  }
  catch (error)
  {
    outcome = { error: toError(guarded.aborted ? guarded.reason : error) }
  }
  finished = true
  await watching
  signal.throwIfAborted()
  // the last check can still fail a request that answered, but a request that
  // broke on its own keeps its error, since low memory did not cause it
  if (guard.signal.aborted && 'value' in outcome)
    outcome = { error: toError(guard.signal.reason) }
  if ('error' in outcome && outcome.error instanceof CalibrationStop)
    throw outcome.error
  if (!Number.isFinite(lowestFree))
    throw new CalibrationStop('Free memory could not be read during a trial')
  return { lowestFree, ...outcome }
}
