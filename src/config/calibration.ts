// src/config/calibration.ts
// persisted context-window measurements for one model on this machine

import { createHash } from 'node:crypto'
import { normalizeOllamaHost } from '../ollama/host.js'
import { coralHomePath } from '../utils/coral-home.js'
import { isPlainObject } from '../utils/guards.js'
import { readJsonObjectFile, writeJsonFile } from '../utils/json.js'
import type { MachineIdentity, MemoryKind } from './memory-budget.js'

export const CALIBRATION_RECORD_VERSION = 1

// bump when the accuracy questions change, so older scores & the cap they set
// are dropped while the memory trials keep counting
export const ACCURACY_WORKLOAD_VERSION = 1

const MiB = 1024 ** 2
const DIGEST_PATTERN = /^[0-9a-f]{64}$/

// strictest first
export const CONTEXT_PROFILES = ['safe', 'default', 'aggressive'] as const

export type ContextProfile = (typeof CONTEXT_PROFILES)[number]

export type CalibratedWindows = Record<ContextProfile, number>

// VRAM each profile leaves free on a discrete GPU. llama.cpp starts moving
// layers to the CPU at 1 GiB, so aggressive goes right up to it
const MIN_FREE_VRAM_BYTES: CalibratedWindows = {
  safe: 1_536 * MiB,
  default: 1_280 * MiB,
  aggressive: 1_024 * MiB,
}

// fraction of RAM the model may use on unified memory. free memory there
// depends on what else is open, while the model's share repeats
const MAX_MODEL_SHARE: CalibratedWindows = {
  safe: 0.35,
  default: 0.5,
  aggressive: 0.65,
}

// smallest share of its window a confirm prompt must fill. the input limit is
// 75% of a 16K window & more above that, so this leaves room for a near miss
const MIN_CONFIRM_FILL = 0.7

export interface CalibrationTrial
{
  // num_ctx the runner was loaded with
  window: number
  // search nominates a window w/ a short request; confirm fills the prompt
  kind: 'search' | 'confirm'
  // prompt tokens Ollama counted, 0 when the request never finished
  promptTokens: number
  // lowest free VRAM on a discrete GPU, else lowest free RAM, during the trial
  lowestFreeBytes: number
  // (baseline free - lowest free) / total memory. clamp it to 0..1, since the
  // writer rejects anything else
  modelShare: number
  // the runner reported the whole model in GPU memory
  fullyOnGpu: boolean
  // the request finished; whether memory met a profile's limit is computed on read
  ok: boolean
  // why it failed, set when ok is false
  failure?: string
  // wall time of the trial
  seconds: number
  // ISO time the trial ended
  at: string
}

export interface CalibrationScore
{
  // window asks at the measured window; control asks the same w/ a short prompt
  kind: 'window' | 'control'
  // num_ctx the questions ran at
  window: number
  correct: number
  total: number
}

export interface CalibrationAccuracy
{
  // ACCURACY_WORKLOAD_VERSION of the questions behind these scores
  workloadVersion: number
  scores: CalibrationScore[]
  // highest checked window that kept its accuracy, set only when aggressive had
  // to step down; no profile picks a window above it
  capWindow?: number
}

// what a measurement depends on besides the model & the server address
export interface CalibrationConditions
{
  machine: MachineIdentity
  // K/V cache type declared in ollama.kvCacheType, f16 when unset
  kvCacheType: string
  // from /api/version, undefined when it could not be read
  ollamaVersion?: string
  // ModelInfo.runner, undefined on servers that do not report it
  runner?: string
}

export interface CalibrationRecord extends CalibrationConditions
{
  version: typeof CALIBRATION_RECORD_VERSION
  // manifest digest from /api/tags, 64 lowercase hex characters
  digest: string
  // normalizeOllamaHost of the server the trials ran on
  server: string
  // tag that was measured, for display; a renamed tag keeps its record
  model: string
  // ISO time the calibration finished
  measuredAt: string
  trials: CalibrationTrial[]
  accuracy?: CalibrationAccuracy
  // why the answers at the aggressive window were not checked
  accuracySkipped?: string
}

export type CalibrationCheck =
  | { status: 'fresh' }
  // still used, but the reason is shown
  | { status: 'stale'; reason: string }
  | { status: 'ignored'; reason: string }

// === Profile selection ===

// one trial against one profile's memory limit
export function trialMeetsProfile(
  trial: CalibrationTrial,
  memoryKind: MemoryKind,
  profile: ContextProfile
): boolean
{
  if (!trial.ok) return false
  return memoryKind === 'discrete'
    ? trial.fullyOnGpu && trial.lowestFreeBytes >= MIN_FREE_VRAM_BYTES[profile]
    : trial.modelShare <= MAX_MODEL_SHARE[profile]
}

// a confirm request finished w/ a prompt that really filled its window
export function isFilledTrial(trial: CalibrationTrial): boolean
{
  return (
    trial.kind === 'confirm' &&
    trial.ok &&
    trial.promptTokens >= trial.window * MIN_CONFIRM_FILL
  )
}

// windows whose every full prompt finished inside a profile's limit. a window
// can be filled twice, & one miss outweighs an earlier pass
export function passingWindows(
  trials: readonly CalibrationTrial[],
  memoryKind: MemoryKind,
  profile: ContextProfile
): number[]
{
  const passes = new Map<number, boolean>()
  for (const trial of trials)
  {
    if (trial.kind !== 'confirm') continue
    const pass =
      isFilledTrial(trial) && trialMeetsProfile(trial, memoryKind, profile)
    passes.set(trial.window, pass && (passes.get(trial.window) ?? true))
  }
  return [...passes]
    .filter(([, pass]) => pass)
    .map(([window]) => window)
    .sort((left, right) => left - right)
}

// pick the largest confirmed window inside each profile's limit, or undefined
// when none passes aggressive. each limit contains the stricter ones, so
// starting from the smallest passing window keeps safe <= default <= aggressive
export function selectCalibratedWindows(
  trials: readonly CalibrationTrial[],
  memoryKind: MemoryKind,
  capWindow = Number.POSITIVE_INFINITY
): CalibratedWindows | undefined
{
  const passing = (profile: ContextProfile) =>
    passingWindows(trials, memoryKind, profile).filter(
      (window) => window <= capWindow
    )
  const usable = passing('aggressive')
  if (usable.length === 0) return undefined
  const smallest = usable.reduce((low, window) => Math.min(low, window))
  const largest = (windows: number[]) =>
    windows.reduce((high, window) => Math.max(high, window), smallest)
  return {
    safe: largest(passing('safe')),
    default: largest(passing('default')),
    aggressive: largest(usable),
  }
}

// === Freshness ===

// compare a record w/ the setup it is about to be used on
export function checkCalibration(
  record: CalibrationConditions,
  current: CalibrationConditions
): CalibrationCheck
{
  const mismatch = conditionMismatch(record, current)
  if (mismatch) return { status: 'ignored', reason: mismatch }

  if (!record.machine.gpu || !current.machine.gpu)
  {
    return {
      status: 'stale',
      reason: `the ${record.machine.platform === 'darwin' ? 'Mac chip' : 'GPU'} is unknown`,
    }
  }
  if (!record.ollamaVersion || !current.ollamaVersion)
    return { status: 'stale', reason: 'the Ollama version is unknown' }
  if (record.ollamaVersion !== current.ollamaVersion)
  {
    return {
      status: 'stale',
      reason: `Ollama changed from ${record.ollamaVersion} to ${current.ollamaVersion}`,
    }
  }
  if (!record.runner || !current.runner)
    return { status: 'stale', reason: 'the Ollama runner is unknown' }
  return { status: 'fresh' }
}

// a difference that makes the measured memory use meaningless here
function conditionMismatch(
  record: CalibrationConditions,
  current: CalibrationConditions
): string | undefined
{
  const was = record.machine
  const now = current.machine
  if (was.platform !== now.platform || was.arch !== now.arch)
    return 'the operating system or CPU type changed'
  // a name that could not be read is no proof of other hardware
  const otherGpu = was.gpu && now.gpu && was.gpu !== now.gpu
  if (was.memoryKind !== now.memoryKind || otherGpu)
    return `the ${was.platform === 'darwin' ? 'Mac chip' : 'GPU'} changed`
  if (was.memoryBytes !== now.memoryBytes)
    return `the amount of ${was.memoryKind === 'discrete' ? 'VRAM' : 'RAM'} changed`
  if (record.kvCacheType !== current.kvCacheType)
  {
    return `ollama.kvCacheType changed from ${record.kvCacheType} to ${current.kvCacheType}`
  }
  if (record.runner && current.runner && record.runner !== current.runner)
    return `the Ollama runner changed from ${record.runner} to ${current.runner}`
  return undefined
}

// === Storage ===

// the version stays out of the name so a recalibration always replaces the
// record for the same model & server
function recordPath(digest: string, server: string): string
{
  const name = createHash('sha256')
    .update(JSON.stringify({ digest, server }))
    .digest('hex')
  return coralHomePath('calibration.d', `${name}.json`)
}

// path to the stored record for one model on one host
export function calibrationRecordPath(digest: string, host: string): string
{
  return recordPath(digest, normalizeOllamaHost(host))
}

// the record for this model on this server; a missing, corrupt, or
// unknown-version file reads as absent
export function readCalibrationRecord(
  digest: string,
  host: string
): CalibrationRecord | undefined
{
  if (!DIGEST_PATTERN.test(digest)) return undefined
  const server = normalizeOllamaHost(host)
  const record = parseRecord(readJsonObjectFile(recordPath(digest, server)))
  return record?.digest === digest && record.server === server
    ? record
    : undefined
}

// replace the record in one atomic write, refusing one that would read back as
// absent
export function writeCalibrationRecord(record: CalibrationRecord): void
{
  if (
    !parseRecord(record) ||
    record.server !== normalizeOllamaHost(record.server)
  )
  {
    throw new Error(`Invalid calibration record for ${record.model}`)
  }
  writeJsonFile(recordPath(record.digest, record.server), record)
}

function parseRecord(value: unknown): CalibrationRecord | undefined
{
  if (
    !isPlainObject(value) ||
    value.version !== CALIBRATION_RECORD_VERSION ||
    typeof value.digest !== 'string' ||
    !DIGEST_PATTERN.test(value.digest) ||
    typeof value.server !== 'string' ||
    typeof value.model !== 'string' ||
    typeof value.measuredAt !== 'string' ||
    typeof value.kvCacheType !== 'string' ||
    !isOptionalString(value.ollamaVersion) ||
    !isOptionalString(value.runner) ||
    !isOptionalString(value.accuracySkipped) ||
    !isMachine(value.machine) ||
    !Array.isArray(value.trials) ||
    !value.trials.every(isTrial)
  )
  {
    return undefined
  }
  const record = value as unknown as CalibrationRecord
  if (value.accuracy === undefined) return record
  if (!isPlainObject(value.accuracy)) return undefined
  // scores from other questions may not even have this shape
  if (value.accuracy.workloadVersion !== ACCURACY_WORKLOAD_VERSION)
    return { ...record, accuracy: undefined }
  return isAccuracy(value.accuracy) ? record : undefined
}

function isMachine(value: unknown): value is MachineIdentity
{
  return (
    isPlainObject(value) &&
    typeof value.platform === 'string' &&
    typeof value.arch === 'string' &&
    (value.memoryKind === 'unified' || value.memoryKind === 'discrete') &&
    isPositiveInteger(value.memoryBytes) &&
    typeof value.gpu === 'string'
  )
}

function isTrial(value: unknown): value is CalibrationTrial
{
  return (
    isPlainObject(value) &&
    isPositiveInteger(value.window) &&
    (value.kind === 'search' || value.kind === 'confirm') &&
    isAmount(value.promptTokens) &&
    value.promptTokens <= value.window &&
    isAmount(value.lowestFreeBytes) &&
    isAmount(value.modelShare) &&
    value.modelShare <= 1 &&
    typeof value.fullyOnGpu === 'boolean' &&
    typeof value.ok === 'boolean' &&
    isOptionalString(value.failure) &&
    isAmount(value.seconds) &&
    typeof value.at === 'string'
  )
}

function isAccuracy(value: Record<string, unknown>): boolean
{
  return (
    (value.capWindow === undefined || isPositiveInteger(value.capWindow)) &&
    Array.isArray(value.scores) &&
    value.scores.every(
      (score: unknown) =>
        isPlainObject(score) &&
        (score.kind === 'window' || score.kind === 'control') &&
        isPositiveInteger(score.window) &&
        isAmount(score.correct) &&
        isPositiveInteger(score.total) &&
        score.correct <= score.total
    )
  )
}

function isOptionalString(value: unknown): value is string | undefined
{
  return value === undefined || typeof value === 'string'
}

function isAmount(value: unknown): value is number
{
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

// a whole count of at least one, such as a window in tokens
function isPositiveInteger(value: unknown): value is number
{
  return Number.isSafeInteger(value) && (value as number) > 0
}
