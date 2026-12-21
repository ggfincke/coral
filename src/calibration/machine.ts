// src/calibration/machine.ts
// read free memory & power state, & watch both while a request runs

import { totalmem } from 'node:os'
import { setTimeout as wait } from 'node:timers/promises'
import { toError } from '../utils/errors.js'
import { execFileCommand } from '../utils/process.js'

const MiB = 1024 ** 2
const COMMAND_TIMEOUT_MS = 3_000
const SAMPLE_INTERVAL_MS = 200

// memory counts as settled after this many readings in a row stay this close
const SETTLED_READINGS = 5
const SETTLED_BYTES = 32 * MiB
const RECOVERED_SHARE = 0.97
const MAX_SETTLE_READINGS = 150

// one failed reading is a hiccup, a run of them means the numbers are gone
const MAX_FAILED_READINGS = 5
const READINGS_PER_POWER_CHECK = 25

export interface MemoryMeter
{
  // ms between readings
  intervalMs: number
  // free bytes on the fullest GPU, or in system RAM on a Mac
  readFree(): Promise<number>
  // reject when the machine should not run a long load now
  checkPower(): Promise<void>
}

// ends the whole run, unlike an error that only fails one trial
export class CalibrationStop extends Error
{
  override readonly name = 'CalibrationStop'
}

async function commandOutput(file: string, args: string[]): Promise<string>
{
  const result = await execFileCommand(file, args, {
    timeout: COMMAND_TIMEOUT_MS,
  })
  if (!result.ok) throw new Error(`${file} failed: ${result.message}`)
  return result.stdout
}

const nvidiaMeter: MemoryMeter = {
  intervalMs: SAMPLE_INTERVAL_MS,
  async readFree()
  {
    const output = await commandOutput('nvidia-smi', [
      '--query-gpu=memory.free',
      '--format=csv,noheader,nounits',
    ])
    const free = output.trim().split('\n')
    if (!free.every((line) => /^\d+$/.test(line.trim())))
      throw new Error('nvidia-smi did not report free memory')
    return Math.min(...free.map(Number)) * MiB
  },
  async checkPower()
  {},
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
  async checkPower()
  {
    const output = await commandOutput('pmset', ['-g', 'batt'])
    if (!output.includes("drawing from 'AC Power'"))
      throw new CalibrationStop('This Mac is on battery. Plug it in first.')
  },
}

export function systemMemoryMeter(): MemoryMeter
{
  return process.platform === 'darwin' ? macMeter : nvidiaMeter
}

// a long run must not end because one command was slow
async function readFreeWithRetry(
  meter: MemoryMeter,
  signal: AbortSignal
): Promise<number>
{
  for (let attempt = 1; ; attempt++)
  {
    signal.throwIfAborted()
    try
    {
      return await meter.readFree()
    }
    catch (error)
    {
      if (attempt >= MAX_FAILED_READINGS) throw error
      await wait(meter.intervalMs, undefined, { signal })
    }
  }
}

// free memory once it stops moving. a Mac can report the old value for seconds
// after an unload, so it also waits to get most of the earlier amount back
export async function settledFree(
  meter: MemoryMeter,
  signal: AbortSignal,
  earlierFree = 0
): Promise<number>
{
  let last = await readFreeWithRetry(meter, signal)
  let steady = 1
  for (
    let reading = 1;
    (steady < SETTLED_READINGS || last < earlierFree * RECOVERED_SHARE) &&
    reading < MAX_SETTLE_READINGS;
    reading++
  )
  {
    await wait(meter.intervalMs, undefined, { signal })
    const next = await readFreeWithRetry(meter, signal)
    steady = Math.abs(next - last) <= SETTLED_BYTES ? steady + 1 : 1
    last = next
  }
  return last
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
      const free = await meter.readFree()
      failures = 0
      lowestFree = Math.min(lowestFree, free)
      if (free < floorBytes)
        guard.abort(new Error('free memory ran too low, so it was stopped'))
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
  const checkPower = () =>
    meter.checkPower().catch((error: unknown) =>
    {
      // a slow pmset is not proof of a battery
      if (error instanceof CalibrationStop) guard.abort(error)
    })
  const watch = async () =>
  {
    for (let reading = 1; ; reading++)
    {
      // one last reading after the request, when a prompt is at its largest
      const last = finished
      await sample()
      if (last) return
      if (reading % READINGS_PER_POWER_CHECK === 0) await checkPower()
      await wait(meter.intervalMs)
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
  if ('error' in outcome && outcome.error instanceof CalibrationStop)
    throw outcome.error
  if (!Number.isFinite(lowestFree))
    throw new CalibrationStop('Free memory could not be read during a trial')
  return { lowestFree, ...outcome }
}
