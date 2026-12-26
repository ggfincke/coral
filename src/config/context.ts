// src/config/context.ts
// memory-aware context-window sizing

import { setTimeout as wait } from 'node:timers/promises'
import {
  checkCalibration,
  CONTEXT_PROFILES,
  readCalibrationRecord,
  selectCalibratedWindows,
  type CalibratedWindows,
  type ContextProfile,
} from './calibration.js'
import {
  resolveMachineIdentity,
  type MemoryBudget,
  type MemoryKind,
} from './memory-budget.js'
import { loadProjectConfig, loadUserConfig } from './project-config.js'
import { DEFAULT_OLLAMA_HOST, isLoopbackOllamaHost } from '../ollama/host.js'
import {
  modelLookupKey,
  normalizedArtifactDigest,
} from '../ollama/model-name.js'
import { readOllamaVersion } from '../ollama/server-version.js'
import { parseModelRef } from '../providers/model-ref.js'
import type { Model, ModelInfo } from '../types/inference.js'
import { raceAbort } from '../utils/abort.js'
import { isPlainObject, positiveInteger } from '../utils/guards.js'

// reserve a fixed fraction of unified memory for the GPU on Apple Silicon
const USABLE_MEMORY_FRACTION = 0.75

// reserve memory for weights, KV cache, compute buffers, Ollama, and the OS
const MEMORY_RESERVE_BYTES = 6 * 1024 ** 3

// dedicated VRAM needs room for the CUDA context, a compute graph that grows w/
// the window, hybrid recurrent state, and a desktop sharing the GPU; 2 GiB let a
// 27B hybrid spill to the CPU at 128K on a 24 GiB card
const DISCRETE_RESERVE_BYTES = 4 * 1024 ** 3

// estimate KV elements at f16 width unless the user says the server runs a
// quantized cache, so the memory bound stays conservative by default
const F16_KV_ELEMENT_BYTES = 2

// bytes per KV element for each OLLAMA_KV_CACHE_TYPE value; the quantized
// types store 32 values per block plus a 2-byte scale
const KV_ELEMENT_BYTES: ReadonlyMap<string, number> = new Map([
  ['f16', F16_KV_ELEMENT_BYTES],
  ['q8_0', 34 / 32],
  ['q4_0', 18 / 32],
])

// keep a tight memory budget from producing an unusable context window
export const MIN_NUM_CTX = 8_192

// round the pinned window down for predictable KV allocation
export const NUM_CTX_GRANULARITY = 1_024

// default local prompt cap; pins a 65,536 window, which fits a 27B hybrid
// fully on a 24 GiB GPU. a measured window can lift it for that model
export const MAX_REQUEST_PROMPT_TOKENS = 57_344

// a discrete card whose weights overflow it by at most this ratio still runs
// mostly on the GPU, so a known KV cost gets a bounded budget, not the minimum
const PARTIAL_OFFLOAD_WEIGHT_RATIO = 1.1
const PARTIAL_OFFLOAD_KV_BYTES = 256 * 1024 ** 2

// trust the smaller GPU weight figure only when it leaves room for the runner &
// a desktop; a build that leaves less already spills at the minimum window
const GPU_WEIGHT_HEADROOM_BYTES = 3 * 1024 ** 3

// pin sliding-window architectures to their native window because their GGUF
// metadata overstates long-context KV use when treated as full attention
const SLIDING_WINDOW_ARCHS = new Set(['gemma', 'gemma2', 'gemma3', 'gemma4'])

export interface ContextConfig
{
  // explicit ceiling from the environment or .coral.json
  maxNumCtx?: number
  // local prompt ceiling; also trims the pinned local window to what it can fill
  maxPromptTokens?: number
}

// pause before retrying a failed /api/tags lookup
const LIST_MODELS_RETRY_DELAY_MS = 150

// what decided a local window. an estimate for a remote server still uses this
// machine's memory, so it says so
export type LocalContextCapSource =
  | 'CORAL_NUM_CTX'
  | 'context.maxNumCtx'
  | 'ollama.minNumCtx'
  | 'memory estimate'
  | 'memory estimate from this machine'
  | 'memory estimate, model size unknown'
  | 'memory estimate from this machine, model size unknown'
  | `measured, ${ContextProfile} profile`

export interface ContextProfileOption
{
  profile: ContextProfile
  // effective pinned window after applying native, min, and explicit ceilings
  window: number
  // raw calibrated window before ceilings and minimums
  measuredWindow: number
  maxPromptTokens?: number
  // true when an explicit ceiling, minimum, or native limit changed the window
  capped: boolean
}

export type ContextWindowProvenance =
  'measured' | 'estimated' | 'stale' | 'ignored' | 'unavailable'

// the pinned window & what decided it, shared across /status, ACP, & inventory
export interface ContextCapSummary
{
  window: number
  // the model's own limit, equal to window when nothing narrowed it
  native: number
  // setting, measurement, or estimate that set the window
  source: string
  // why the measurement that set the window may be out of date
  stale?: string
  // why a measurement for this model was not used
  ignored?: string
  // why the window rests on system RAM instead of VRAM
  probeFailure?: string
}

export interface ListedModelManifest
{
  // unique matching entry from /api/tags; unset when missing or ambiguous
  match?: Model
  // all matching entries (length 1 on exact match or unique lookup key)
  matches: Model[]
  // conservative max weight across matching entries, 0 when unknown
  bytes: number
  // normalized 64-hex digest from a unique match
  digest?: string
  // true when every matching entry runs on Ollama cloud hardware
  remote: boolean
}

export interface ContextWindowResolverDependencies
{
  model: string
  cwd: string
  // Ollama server the model runs on, the default local one when omitted
  host?: string
  // optional per-session profile override; unset falls back to env/config/'default'
  contextProfile?: ContextProfile
  // awaited after the model lookups so a slow GPU probe never delays them
  memory: MemoryBudget | Promise<MemoryBudget>
  showModel: (model: string, signal?: AbortSignal) => Promise<ModelInfo>
  listModels: (signal?: AbortSignal) => Promise<Model[]>
}

export interface ResolvedContextWindow
{
  contextWindow: number
  nativeContext: number
  memoryCap: number
  weightBytes: number
  maxNumCtx?: number
  // local prompt cap for this model, unset when the generic one applies
  maxPromptTokens?: number
  // set for hosted APIs, which size the response separately from the window
  hostedOutputTokens?: number
  // uncapped hosted model limit, for explaining a capped window
  hostedNativeContext?: number
  // set when a local window was measured or sits below the native context, for
  // /status
  capSource?: LocalContextCapSource
  // why the measurement behind this window may be out of date
  staleMeasurement?: string
  // why a measurement for this model was not used
  ignoredMeasurement?: string
  // why the estimate rests on system RAM instead of VRAM
  memoryProbeFailure?: string
  // active profile from profileOptions when a usable local measurement exists
  activeProfile?: ContextProfile
  // distinct effective profile choices from a usable local measurement,
  // honoring limits and filtering window collisions
  profileOptions?: ContextProfileOption[]
  // local sizing provenance; omitted for hosted models
  provenance?: Exclude<ContextWindowProvenance, 'unavailable'>
}

function envInteger(name: string): number | undefined
{
  const raw = process.env[name]?.trim()
  if (!raw || !/^\d+$/.test(raw)) return undefined
  const parsed = Number(raw)
  return Number.isSafeInteger(parsed) ? positiveInteger(parsed) : undefined
}

function envNumCtx(): number | undefined
{
  return envInteger('CORAL_NUM_CTX')
}

// local prompt cap from the environment, which wins over every config file
export function envMaxPromptTokens(): number | undefined
{
  return envInteger('CORAL_MAX_PROMPT_TOKENS')
}

// resolve context and local prompt ceilings: the environment wins, and a
// project can only tighten the user's ceilings (or the default prompt cap) so
// a cloned repo cannot grow the pinned window
export function resolveContextConfig(
  cwd: string,
  measuredWindow = 0
): ContextConfig
{
  return contextConfigResolver(cwd)(measuredWindow)
}

function contextConfigResolver(cwd: string)
{
  const user = contextSection(loadUserConfig().context)
  const project = contextSection(loadProjectConfig(cwd).context)
  const promptOverride = envMaxPromptTokens()
  const windowOverride = envNumCtx()
  return (measuredWindow = 0) =>
  {
    const config: ContextConfig = {}
    const userMax = positiveInteger(user.maxNumCtx)
    const projectMax = positiveInteger(project.maxNumCtx)
    const maxNumCtx =
      windowOverride ??
      (userMax !== undefined && projectMax !== undefined
        ? Math.min(userMax, projectMax)
        : (userMax ?? projectMax))
    if (maxNumCtx !== undefined) config.maxNumCtx = maxNumCtx
    // a measured window replaces the generic cap; the request budget still takes
    // the response reserve out of it
    const userPrompt =
      positiveInteger(user.maxPromptTokens) ??
      (measuredWindow > MAX_REQUEST_PROMPT_TOKENS ? measuredWindow : undefined)
    const projectPrompt = positiveInteger(project.maxPromptTokens)
    const maxPromptTokens =
      promptOverride ??
      (projectPrompt !== undefined
        ? Math.min(projectPrompt, userPrompt ?? MAX_REQUEST_PROMPT_TOKENS)
        : userPrompt)
    if (maxPromptTokens !== undefined) config.maxPromptTokens = maxPromptTokens
    return config
  }
}

function contextSection(raw: unknown): Record<string, unknown>
{
  return isPlainObject(raw) ? raw : {}
}

// read the KV cache type the user declares for their Ollama server in
// ~/.coral.json ollama.kvCacheType; Coral cannot see the server's own
// environment, and anything unrecognized falls back to f16
export function resolveKvCacheType(): string
{
  const raw = loadUserConfig().ollama
  const type =
    isPlainObject(raw) && typeof raw.kvCacheType === 'string'
      ? raw.kvCacheType.trim().toLowerCase()
      : ''
  return KV_ELEMENT_BYTES.has(type) ? type : 'f16'
}

// bytes per KV element for the declared cache type
export function resolveKvElementBytes(): number
{
  return KV_ELEMENT_BYTES.get(resolveKvCacheType()) ?? F16_KV_ELEMENT_BYTES
}

export function parseContextProfile(
  value: unknown
): ContextProfile | undefined
{
  const name = typeof value === 'string' ? value.trim().toLowerCase() : ''
  return CONTEXT_PROFILES.find((profile) => profile === name)
}

// how much of the hardware a measured window may use. user-only like the rest
// of the ollama section, and an unusable env value leaves the file in charge
export function resolveContextProfile(): ContextProfile
{
  const raw = loadUserConfig().ollama
  return (
    parseContextProfile(process.env.CORAL_CONTEXT_PROFILE) ??
    parseContextProfile(isPlainObject(raw) ? raw.contextProfile : undefined) ??
    'default'
  )
}

// apply local min, ceiling, and native bounds to one raw candidate window
function clampLocalWindow(
  window: number,
  limits: {
    nativeContext: number
    maxNumCtx?: number
    minNumCtx?: number
  }
): number
{
  const raised = Math.max(window, limits.minNumCtx ?? 0)
  const budget = Math.min(raised, limits.maxNumCtx ?? Number.POSITIVE_INFINITY)
  return Math.min(limits.nativeContext, Math.max(MIN_NUM_CTX, budget))
}

// derive distinct profile choices from calibrated windows after honoring local
// bounds, anchoring on default so collisions never drop the default selection
export function filterContextProfileOptions(
  windows: CalibratedWindows,
  limits: {
    nativeContext: number
    maxNumCtx?: number
    minNumCtx?: number
  }
): ContextProfileOption[]
{
  const optionFor = (profile: ContextProfile): ContextProfileOption =>
  {
    const measuredWindow = windows[profile]
    const window = clampLocalWindow(measuredWindow, limits)
    return {
      profile,
      window,
      measuredWindow,
      capped: window !== measuredWindow,
    }
  }
  const safe = optionFor('safe')
  const middle = optionFor('default')
  const aggressive = optionFor('aggressive')
  const options: ContextProfileOption[] = []
  if (safe.window < middle.window) options.push(safe)
  options.push(middle)
  if (aggressive.window > middle.window) options.push(aggressive)
  return options
}

// read the local window the user wants even when the memory estimate is lower,
// from ~/.coral.json only so a cloned repo cannot exhaust GPU memory
function userMinNumCtx(): number | undefined
{
  const raw = loadUserConfig().ollama
  const value = isPlainObject(raw) ? raw.minNumCtx : undefined
  return Number.isInteger(value) ? positiveInteger(value) : undefined
}

// values in the ollama section that the readers above & the startup model skip
export function ollamaConfigIssues(): string[]
{
  const raw = loadUserConfig().ollama
  if (raw === undefined) return []
  if (!isPlainObject(raw)) return ['~/.coral.json: ollama must be an object']
  const { kvCacheType, contextProfile, defaultModel, minNumCtx } = raw
  const oneOf = (names: Iterable<string>) => `one of ${[...names].join(', ')}`
  const expected: Array<readonly [string, unknown, boolean, string]> = [
    [
      'kvCacheType',
      kvCacheType,
      typeof kvCacheType === 'string' &&
        KV_ELEMENT_BYTES.has(kvCacheType.trim().toLowerCase()),
      oneOf(KV_ELEMENT_BYTES.keys()),
    ],
    [
      'contextProfile',
      contextProfile,
      parseContextProfile(contextProfile) !== undefined,
      oneOf(CONTEXT_PROFILES),
    ],
    [
      'defaultModel',
      defaultModel,
      typeof defaultModel === 'string' && defaultModel.trim() !== '',
      'a nonempty string',
    ],
    [
      'minNumCtx',
      minNumCtx,
      userMinNumCtx() !== undefined,
      'a positive integer',
    ],
  ]
  return expected.flatMap(([key, value, valid, wanted]) =>
    value === undefined || valid
      ? []
      : [`~/.coral.json: ollama.${key} is ignored, expected ${wanted}`]
  )
}

// estimate full-attention KV-cache bytes per token, or return undefined when
// the model metadata cannot describe a meaningful KV bound
export function estimateKvBytesPerToken(
  info: ModelInfo,
  elementBytes = F16_KV_ELEMENT_BYTES
): number | undefined
{
  // treat sliding-window families as KV-light so callers pin their native window
  if (info.architecture && SLIDING_WINDOW_ARCHS.has(info.architecture))
  {
    return undefined
  }

  const { keyLength, valueLength } = info
  const kvHeads = info.totalKvHeads ?? uniformKvHeads(info)
  if (!kvHeads || !keyLength || !valueLength) return undefined
  return kvHeads * (keyLength + valueLength) * elementBytes
}

// KV heads across all layers when every attention layer has the same count;
// hybrid SSM/DeltaNet models keep a KV cache only on every Nth layer
function uniformKvHeads(info: ModelInfo): number | undefined
{
  const { blockCount, kvHeadCount, fullAttentionInterval } = info
  if (!blockCount || !kvHeadCount) return undefined
  const attentionLayers =
    fullAttentionInterval && fullAttentionInterval > 1
      ? Math.floor(blockCount / fullAttentionInterval)
      : blockCount
  return attentionLayers * kvHeadCount
}

export interface BudgetInputs
{
  totalMemBytes: number
  // defaults to unified memory
  memoryKind?: MemoryKind
  weightBytes: number
  nativeContext: number
  // undefined means the KV bound cannot be estimated
  kvBytesPerToken?: number
}

// choose the largest context window that fits memory and the native limit
export function computeMemoryCappedContext(inputs: BudgetInputs): number
{
  const { totalMemBytes, weightBytes, nativeContext, kvBytesPerToken } = inputs
  const discrete = inputs.memoryKind === 'discrete'
  const forKv = discrete
    ? totalMemBytes - weightBytes - DISCRETE_RESERVE_BYTES
    : totalMemBytes * USABLE_MEMORY_FRACTION -
      weightBytes -
      MEMORY_RESERVE_BYTES
  const kvKnown = kvBytesPerToken !== undefined && kvBytesPerToken > 0

  // a near-fit discrete card w/ a known KV cost never budgets less than the
  // partial-offload floor, so a model that barely fits never gets a smaller
  // window than one that overflows the card
  const nearFit =
    discrete && weightBytes <= totalMemBytes * PARTIAL_OFFLOAD_WEIGHT_RATIO
  const kvBytes =
    nearFit && kvKnown ? Math.max(forKv, PARTIAL_OFFLOAD_KV_BYTES) : forKv

  // weights and reserve already exhaust memory
  if (kvBytes <= 0) return MIN_NUM_CTX

  // sliding-window or unknown-KV models use the native window after the weight check
  if (!kvKnown) return nativeContext
  return kvCappedContext(kvBytes, kvBytesPerToken, nativeContext)
}

// weights the memory pool has to hold. a discrete GPU skips tables the runner
// keeps in system RAM, while unified memory holds everything either way
export function pooledWeightBytes(
  memory: MemoryBudget,
  weightBytes: number,
  cpuWeightBytes = 0
): number
{
  if (memory.kind !== 'discrete') return weightBytes
  const onGpu = weightBytes - cpuWeightBytes
  return onGpu > 0 && memory.totalBytes - onGpu >= GPU_WEIGHT_HEADROOM_BYTES
    ? onGpu
    : weightBytes
}

// fit as many tokens as the KV byte budget holds, within native and minimum
function kvCappedContext(
  kvBytes: number,
  kvBytesPerToken: number,
  nativeContext: number
): number
{
  const byMemory = Math.floor(kvBytes / kvBytesPerToken)
  const capped = Math.max(MIN_NUM_CTX, Math.min(nativeContext, byMemory))
  return roundDownToGranularity(capped)
}

// resolve the pinned context window from model metadata and local config
export async function resolvePinnedContextWindow(
  deps: ContextWindowResolverDependencies,
  signal?: AbortSignal
): Promise<ResolvedContextWindow | undefined>
{
  let info: ModelInfo
  try
  {
    info = await deps.showModel(deps.model, signal)
  }
  catch (err)
  {
    if (signal?.aborted) throw err
    return undefined
  }

  if (info.contextLength <= 0) return undefined

  const nativeContext = info.contextLength
  // hosted windows arrive already capped by the provider's cost ceiling, so
  // only the explicit environment override narrows them further; config-file
  // ceilings exist for local memory and do not apply
  if (info.hosted)
  {
    const maxNumCtx = envNumCtx()
    const contextWindow = Math.min(
      nativeContext,
      Math.max(MIN_NUM_CTX, maxNumCtx ?? Number.POSITIVE_INFINITY)
    )
    return {
      contextWindow,
      nativeContext,
      memoryCap: nativeContext,
      weightBytes: 0,
      maxNumCtx,
      hostedOutputTokens: info.hosted.maxOutputTokens,
      hostedNativeContext: info.hosted.nativeContextTokens,
    }
  }
  return resolveLocalWindow(deps, info, signal)
}

// what a calibration record for this model says: a window, or why not to use it
type ContextMeasurement =
  | {
      window: number
      profile: ContextProfile
      windows: CalibratedWindows
      stale?: string
    }
  | {
      window?: undefined
      windows?: undefined
      stale?: undefined
      ignored: string
    }

// look up a measurement for these exact weights on this machine. the version &
// chip probes run only once a record exists, so nobody else waits for them
async function resolveMeasurement(
  digest: string | undefined,
  host: string,
  runner: string | undefined,
  memory: MemoryBudget,
  requestedProfile: ContextProfile | undefined,
  signal?: AbortSignal
): Promise<ContextMeasurement | undefined>
{
  if (!digest || !isLoopbackOllamaHost(host)) return undefined
  const record = readCalibrationRecord(digest, host)
  if (!record) return undefined
  const [machine, ollamaVersion] = await Promise.all([
    resolveMachineIdentity(memory),
    readOllamaVersion(host, signal),
  ])
  const check = checkCalibration(record, {
    machine,
    kvCacheType: resolveKvCacheType(),
    ollamaVersion,
    runner,
  })
  // the hardware did not change when VRAM just could not be read
  if (check.status === 'ignored')
    return { ignored: memory.probeFailure ?? check.reason }
  const windows = selectCalibratedWindows(
    record.trials,
    record.machine.memoryKind,
    record.accuracy?.capWindow
  )
  if (!windows) return { ignored: 'no measured window fits' }
  const profile = requestedProfile ?? resolveContextProfile()
  return {
    window: windows[profile],
    profile,
    windows,
    stale: check.status === 'stale' ? check.reason : undefined,
  }
}

// size a local model from a measurement or the memory estimate, then apply the
// user's minimum, explicit ceilings, & the native limit
async function resolveLocalWindow(
  deps: ContextWindowResolverDependencies,
  info: ModelInfo,
  signal?: AbortSignal
): Promise<ResolvedContextWindow>
{
  const {
    model,
    cwd,
    listModels,
    host = DEFAULT_OLLAMA_HOST,
    contextProfile,
  } = deps
  const nativeContext = info.contextLength
  const manifest = await resolveModelManifest(model, listModels, signal)
  // a hung GPU tool can take ten seconds, so a cancel does not wait for it
  const memory = await raceAbort(Promise.resolve(deps.memory), signal)
  const measured = await resolveMeasurement(
    manifest.digest,
    host,
    info.runner,
    memory,
    contextProfile,
    signal
  )
  const configFor = contextConfigResolver(cwd)
  const config = configFor(measured?.window)
  const weightBytes = pooledWeightBytes(
    memory,
    manifest.bytes,
    info.cpuWeightBytes
  )
  // a cloud model runs on other hardware, so local memory does not bound it
  const estimate = manifest.remote
    ? nativeContext
    : computeMemoryCappedContext({
        totalMemBytes: memory.totalBytes,
        memoryKind: memory.kind,
        weightBytes,
        nativeContext,
        kvBytesPerToken: estimateKvBytesPerToken(info, resolveKvElementBytes()),
      })
  const sizeKnown = manifest.remote || manifest.bytes > 0
  const memoryCap = measured?.window ?? estimate
  const minNumCtx = userMinNumCtx()

  // raise the memory cap before the user ceiling so an explicit ceiling wins,
  // then enforce the minimum and native bounds
  const raise = (cap: number) => Math.max(cap, minNumCtx ?? 0)
  const clamp = (cap: number) =>
    Math.min(cap, config.maxNumCtx ?? Number.POSITIVE_INFINITY)
  const pin = (cap: number) =>
    Math.min(nativeContext, Math.max(MIN_NUM_CTX, cap))
  const raised = raise(memoryCap)
  const budget = clamp(raised)
  const pinnedMemory = pin(memoryCap)
  const pinnedRaised = pin(raised)
  const contextWindow = pin(budget)
  const narrowedByCeiling = contextWindow < pinnedRaised
  const raisedByMin = !narrowedByCeiling && pinnedRaised > pinnedMemory
  // a measurement that something else overrode has nothing to explain
  const used =
    measured &&
    !narrowedByCeiling &&
    !raisedByMin &&
    contextWindow === measured.window
      ? measured
      : undefined
  const profileOptions = measured?.windows
    ? filterContextProfileOptions(measured.windows, {
        nativeContext,
        maxNumCtx: config.maxNumCtx,
        minNumCtx,
      }).map((option) =>
        {
        const { maxPromptTokens } = configFor(option.measuredWindow)
        return maxPromptTokens === undefined
          ? option
          : { ...option, maxPromptTokens }
      })
    : undefined
  const activeProfile =
    measured?.windows && profileOptions
      ? (profileOptions.find((option) => option.window === contextWindow)
          ?.profile ?? 'default')
      : undefined
  const provenance: Exclude<ContextWindowProvenance, 'unavailable'> =
    measured?.window !== undefined
      ? measured.stale
        ? 'stale'
        : 'measured'
      : measured?.ignored !== undefined
        ? 'ignored'
        : 'estimated'

  return {
    contextWindow,
    nativeContext,
    memoryCap,
    weightBytes,
    ...config,
    capSource: used
      ? `measured, ${activeProfile ?? used.profile} profile`
      : contextWindow < nativeContext ||
          (!sizeKnown && !narrowedByCeiling && !raisedByMin)
        ? localCapSource(narrowedByCeiling, raisedByMin, host, sizeKnown)
        : undefined,
    // a ceiling can sit between the estimate & the measurement, so the pin
    // still rests on the measurement when the estimate alone would differ
    staleMeasurement:
      used || contextWindow !== pin(clamp(raise(estimate)))
        ? measured?.stale
        : undefined,
    ignoredMeasurement:
      measured?.window === undefined ? measured?.ignored : undefined,
    ...(memory.probeFailure && !manifest.remote
      ? { memoryProbeFailure: memory.probeFailure }
      : {}),
    ...(activeProfile ? { activeProfile } : {}),
    ...(profileOptions ? { profileOptions } : {}),
    provenance,
  }
}

// name the setting or estimate that holds an unmeasured window down
function localCapSource(
  narrowedByCeiling: boolean,
  raisedByMin: boolean,
  host: string,
  sizeKnown: boolean
): LocalContextCapSource
{
  if (narrowedByCeiling)
    return envNumCtx() !== undefined ? 'CORAL_NUM_CTX' : 'context.maxNumCtx'
  if (raisedByMin) return 'ollama.minNumCtx'
  const base = isLoopbackOllamaHost(host)
    ? 'memory estimate'
    : 'memory estimate from this machine'
  return sizeKnown ? base : `${base}, model size unknown`
}

// name what set the effective pinned window across /status, ACP, & inventory
export function describeContextCap(
  model: string,
  resolved: ResolvedContextWindow,
  contextWindow: number
): ContextCapSummary | undefined
{
  if (resolved.hostedOutputTokens !== undefined)
  {
    const native = resolved.hostedNativeContext ?? resolved.nativeContext
    if (contextWindow < resolved.nativeContext)
    {
      return { window: contextWindow, native, source: 'CORAL_NUM_CTX' }
    }
    if (
      resolved.hostedNativeContext !== undefined &&
      contextWindow < resolved.hostedNativeContext
    )
    {
      const { provider } = parseModelRef(model)
      return {
        window: contextWindow,
        native: resolved.hostedNativeContext,
        source: `providers.${provider}.maxContextTokens`,
      }
    }
    return undefined
  }
  const {
    capSource,
    staleMeasurement,
    ignoredMeasurement,
    memoryProbeFailure: probeFailure,
  } = resolved
  const trimmedByPromptCap = contextWindow < resolved.contextWindow
  if (
    !trimmedByPromptCap &&
    contextWindow >= resolved.nativeContext &&
    !capSource &&
    !ignoredMeasurement &&
    !probeFailure
  )
  {
    return undefined
  }
  const native = resolved.nativeContext
  const source = trimmedByPromptCap
    ? envMaxPromptTokens() !== undefined
      ? 'CORAL_MAX_PROMPT_TOKENS'
      : 'context.maxPromptTokens'
    : (capSource ?? 'memory estimate')
  return {
    window: contextWindow,
    native,
    source,
    ...(staleMeasurement ? { stale: staleMeasurement } : {}),
    ...(ignoredMeasurement ? { ignored: ignoredMeasurement } : {}),
    ...(probeFailure ? { probeFailure } : {}),
  }
}

// single-line reason for inventory & model-control summaries, keeping stale
// and ignored explanations ahead of cap settings w/o repeating fresh profiles
export function contextCapReason(
  cap: ContextCapSummary | undefined,
  provenance?: ContextWindowProvenance
): string | undefined
{
  if (!cap) return undefined
  if (cap.stale) return cap.stale
  if (cap.ignored) return cap.ignored
  if (provenance === 'measured' && cap.source.startsWith('measured, '))
  {
    return undefined
  }
  return cap.source
}

// round down to the context granularity without rounding small values to zero
function roundDownToGranularity(value: number): number
{
  if (value <= NUM_CTX_GRANULARITY) return value
  return Math.floor(value / NUM_CTX_GRANULARITY) * NUM_CTX_GRANULARITY
}

// retry once when /api/tags fails after /api/show worked, so a brief blip does
// not drop weights and digest for the whole session
async function listModelsWithRetry(
  listModels: (signal?: AbortSignal) => Promise<Model[]>,
  signal?: AbortSignal
): Promise<Model[] | undefined>
{
  for (let attempt = 0; attempt < 2; attempt++)
  {
    if (attempt > 0)
      await wait(LIST_MODELS_RETRY_DELAY_MS, undefined, { signal })
    try
    {
      return await listModels(signal)
    }
    catch (err)
    {
      if (signal?.aborted) throw err
    }
  }
  return undefined
}

// resolve a model name against listed /api/tags entries: exact name first,
// then canonical lookup key across name and model fields
export function findModelManifest(
  model: string,
  models: readonly Model[]
): ListedModelManifest
{
  const exact = models.find((candidate) => candidate.name === model)
  const key = modelLookupKey(model)
  const matches = exact
    ? [exact]
    : models.filter((candidate) =>
        [candidate.name, candidate.model].some(
          (name) => typeof name === 'string' && modelLookupKey(name) === key
        )
      )
  // ambiguous aliases use the conservative weight without selecting a model
  let bytes = 0
  for (const { size = 0 } of matches)
  {
    if (Number.isFinite(size)) bytes = Math.max(bytes, size)
  }
  const match = matches.length === 1 ? matches[0] : undefined
  return {
    ...(match ? { match } : {}),
    matches,
    bytes,
    digest: (match && normalizedArtifactDigest(match.digest)) || undefined,
    remote:
      matches.length > 0 &&
      matches.every((candidate) => Boolean(candidate.remote_host)),
  }
}

// look up the active model's weight size, manifest digest, and whether Ollama
// runs it in the cloud, treating an unknown size as zero
async function resolveModelManifest(
  model: string,
  listModels: (signal?: AbortSignal) => Promise<Model[]>,
  signal?: AbortSignal
): Promise<{ bytes: number; digest?: string; remote: boolean }>
{
  const models = (await listModelsWithRetry(listModels, signal)) ?? []
  const { bytes, digest, remote } = findModelManifest(model, models)
  return { bytes, digest, remote }
}
