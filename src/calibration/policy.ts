// src/calibration/policy.ts
// decide which windows to try next & when a long prompt loses accuracy

import { requestBudgetCapacity } from '../agent/request/budget.js'
import {
  passingWindows,
  trialMeetsProfile,
  type CalibrationTrial,
  type ContextProfile,
} from '../config/calibration.js'
import type { MemoryKind } from '../config/memory-budget.js'

const KiB = 1_024

// smaller windows leave a coding turn too little room to be worth pinning
export const MIN_MEASURED_WINDOW = 16 * KiB

// long enough to show how long documents tokenize & whether prompts are reused,
// since MLX saves its place only every several thousand tokens. reads in seconds
export const SAMPLE_TOKENS = 20_000

// fine steps where a GPU runs out, coarse ones where a prompt takes minutes
const FINE_STEP = 8 * KiB
const FINE_LIMIT = 256 * KiB
const COARSE_STEP = 64 * KiB

// free RAM below this makes a Mac swap, so a trial stops there
export const MIN_FREE_RAM_SHARE = 0.15

// readings move this much between identical runs, so a better guess has to
// clear the limit by more before it costs another full prompt
const NOISE_BYTES = 64 * 1024 ** 2
const NOISE_SHARE = 0.01

// questions per round, & the lost answers that call for more or a smaller window
export const QUESTIONS_PER_ROUND = 12
const RECHECK_GAP = 3
const FAILING_GAP = 6

export interface WindowPlan
{
  // windows to choose from, smallest first
  windows: readonly number[]
  memoryKind: MemoryKind
  memoryBytes: number
  // llama.cpp claims its whole K/V cache at load, so a short request shows what
  // a full one uses. MLX grows w/ the prompt, so only filled prompts count
  allocatesAtLoad: boolean
  // where to begin when short requests cannot search
  firstConfirm: number
}

// every window worth measuring up to the model's own limit
export function windowGrid(nativeContext: number): number[]
{
  const windows: number[] = []
  let window = MIN_MEASURED_WINDOW
  while (window <= nativeContext)
  {
    windows.push(window)
    window += window < FINE_LIMIT ? FINE_STEP : COARSE_STEP
  }
  // the resolver pins the native window itself when memory allows
  const last = windows.at(-1)
  if (last !== undefined && last < nativeContext) windows.push(nativeContext)
  return windows
}

// input tokens the Agent would send at a window once it is measured
export function promptLimit(window: number): number
{
  return requestBudgetCapacity(window, undefined, window).promptLimit
}

// next window for a short request: double until one misses aggressive's limit,
// then bisect. starting low keeps a huge native window from spilling to the CPU.
// a Mac only tries what should fit, since a miss squeezes every other app
export function nextSearch(
  plan: WindowPlan,
  trials: readonly CalibrationTrial[]
): number | undefined
{
  const searched = trials.filter((trial) => trial.kind === 'search')
  const meets = (trial: CalibrationTrial) =>
    trialMeetsProfile(trial, plan.memoryKind, 'aggressive')
  const { windows } = plan
  if (!plan.allocatesAtLoad)
  {
    // one load is still needed for the weights & a long sample. keep it small,
    // since a runner w/o a name may claim its whole cache at load after all
    if (searched.length === 0)
      return (
        windows.find((next) => promptLimit(next) >= SAMPLE_TOKENS) ?? windows[0]
      )
    const smallerLeft = searched.every((trial) => trial.window !== windows[0])
    return smallerLeft && !searched.some(meets) ? windows[0] : undefined
  }

  const low = searched
    .filter(meets)
    .reduce((best, trial) => Math.max(best, windows.indexOf(trial.window)), -1)
  const high = searched
    .filter((trial) => !meets(trial))
    .map((trial) => windows.indexOf(trial.window))
    .filter((index) => index > low)
    .reduce((best, index) => Math.min(best, index), windows.length)
  if (high - low <= 1) return undefined
  if (low === -1) return windows[0]
  if (high < windows.length) return windows[Math.floor((low + high) / 2)]
  const doubled = Math.max(
    low + 1,
    windows.findLastIndex((next) => next <= windows[low]! * 2)
  )
  if (plan.memoryKind === 'discrete') return windows[doubled]
  // small windows cost less per token, so only the two largest show the slope
  const largest = searched
    .filter(meets)
    .sort((left, right) => left.window - right.window)
    .slice(-2)
  const expect = expectation(plan, largest, false)
  if (!expect) return windows[doubled]
  return windows
    .slice(low + 1, doubled + 1)
    .findLast((window) => meets(expect(window)))
}

// next window to fill for a profile, or undefined once nothing larger is
// expected to fit its limit
export function nextConfirm(
  plan: WindowPlan,
  trials: readonly CalibrationTrial[],
  profile: ContextProfile
): number | undefined
{
  const meets = (trial: CalibrationTrial) =>
    trialMeetsProfile(trial, plan.memoryKind, profile)
  const searched = trials.filter((trial) => trial.kind === 'search')
  // weights that miss the limit almost empty miss it at every window
  if (!plan.allocatesAtLoad && searched.length > 0 && !searched.some(meets))
    return undefined

  const confirmed = passingWindows(trials, plan.memoryKind, profile).at(-1) ?? 0
  const missed = trials
    .filter((trial) => !meets(trial))
    .reduce((best, trial) => Math.min(best, trial.window), Infinity)
  const open = plan.windows.filter(
    (window) => window > confirmed && window < missed
  )
  if (open.length === 0) return undefined

  const expect = expectation(plan, trials, confirmed > 0)
  if (!expect)
  {
    // one reading gives no slope, so begin at the estimate or halve a miss
    const target = Math.min(plan.firstConfirm, missed / 2)
    return open.findLast((window) => window <= target) ?? open[0]
  }
  // a confirm miss w/o a usable reading (OOM, floor hit, or GPU spill) is
  // invisible to fitLine; if the line still predicts it fits, bisect instead
  // of walking down one grid step at a time
  const blindMiss = trials.some(
    (trial) =>
      trial.kind === 'confirm' &&
      trial.window === missed &&
      !meets(trial) &&
      (!trial.ok ||
        trial.promptTokens === 0 ||
        (plan.memoryKind === 'discrete' && !trial.fullyOnGpu))
  )
  if (blindMiss && meets(expect(missed)) && meets(expect(open.at(-1)!)))
  {
    return open[Math.floor(open.length / 2)]
  }
  const known = new Set(
    plan.allocatesAtLoad ? searched.filter(meets).map((t) => t.window) : []
  )
  const best = open.findLast(
    (window) => (!confirmed && known.has(window)) || meets(expect(window))
  )
  // try the smallest window before saying the model does not fit
  return best ?? (profile === 'aggressive' && !confirmed ? open[0] : undefined)
}

// what a filled trial at a window should read, from a straight line through the
// finished ones. undefined w/o two different points
function expectation(
  plan: WindowPlan,
  trials: readonly CalibrationTrial[],
  climbing: boolean
): ((window: number) => CalibrationTrial) | undefined
{
  const discrete = plan.memoryKind === 'discrete'
  // layers moved to the CPU free VRAM, so spilled readings say nothing. a window
  // dropped during its questions still read its prompt, so that reading counts
  const usable = trials.filter(
    (trial) => trial.promptTokens > 0 && (!discrete || trial.fullyOnGpu)
  )
  const last = usable.at(-1)
  const line = fitLine(
    usable.map((trial) => [
      plan.allocatesAtLoad ? trial.window : trial.promptTokens,
      discrete ? trial.lowestFreeBytes : trial.modelShare,
    ])
  )
  if (!last || !line) return undefined
  const startShare = last.lowestFreeBytes / plan.memoryBytes + last.modelShare
  return (window) =>
  {
    const reading = line(plan.allocatesAtLoad ? window : promptLimit(window))
    const share = discrete ? 0 : reading + (climbing ? NOISE_SHARE : 0)
    const freeBytes = discrete
      ? reading - (climbing ? NOISE_BYTES : 0)
      : (startShare - share) * plan.memoryBytes
    return {
      ...last,
      window,
      modelShare: share,
      lowestFreeBytes: freeBytes,
      fullyOnGpu: true,
      ok: discrete || freeBytes >= MIN_FREE_RAM_SHARE * plan.memoryBytes,
    }
  }
}

// least-squares line through the points
function fitLine(
  points: readonly (readonly [number, number])[]
): ((x: number) => number) | undefined
{
  const meanX = points.reduce((sum, [x]) => sum + x, 0) / points.length
  const meanY = points.reduce((sum, [, y]) => sum + y, 0) / points.length
  const spread = points.reduce((sum, [x]) => sum + (x - meanX) ** 2, 0)
  if (!(spread > 0)) return undefined
  const slope =
    points.reduce((sum, [x, y]) => sum + (x - meanX) * (y - meanY), 0) / spread
  return (x) => meanY + slope * (x - meanX)
}

// windows a profile could pick, smallest first
export function confirmedWindows(
  plan: WindowPlan,
  trials: readonly CalibrationTrial[]
): number[]
{
  return passingWindows(trials, plan.memoryKind, 'aggressive')
}

// compare answers to the same questions asked w/ a long & a short prompt
export function judgeAccuracy(
  long: readonly boolean[],
  control: readonly boolean[]
): 'kept' | 'lost' | 'ask more'
{
  const correct = (answers: readonly boolean[]) =>
    answers.filter(Boolean).length
  const gap = correct(control.slice(0, long.length)) - correct(long)
  if (long.length <= QUESTIONS_PER_ROUND)
    return gap >= RECHECK_GAP ? 'ask more' : 'kept'
  return gap >= FAILING_GAP ? 'lost' : 'kept'
}
