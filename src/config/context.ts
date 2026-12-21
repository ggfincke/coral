// src/config/context.ts
// memory-aware context-window sizing

import { loadProjectConfig, loadUserConfig } from './project-config.js'
import { modelLookupKey } from '../ollama/model-name.js'
import type { Model, ModelInfo } from '../types/inference.js'
import { isPlainObject, positiveInteger } from '../utils/guards.js'
import type { MemoryBudget, MemoryKind } from './memory-budget.js'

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
// fully on a 24 GiB GPU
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

// setting that held a local window below the model's native context
export type LocalContextCapSource =
  'CORAL_NUM_CTX' | 'context.maxNumCtx' | 'ollama.minNumCtx' | 'memory estimate'

export interface ContextWindowResolverDependencies
{
  model: string
  cwd: string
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
  // set for hosted APIs, which size the response separately from the window
  hostedOutputTokens?: number
  // uncapped hosted model limit, for explaining a capped window
  hostedNativeContext?: number
  // set when a local window sits below the native context, for /status
  capSource?: LocalContextCapSource
}

function envInteger(name: string): number | undefined
{
  return positiveInteger(Number.parseInt(process.env[name] ?? '', 10))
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
export function resolveContextConfig(cwd: string): ContextConfig
{
  const user = contextSection(loadUserConfig().context)
  const project = contextSection(loadProjectConfig(cwd).context)
  const config: ContextConfig = {}
  const userMax = positiveInteger(user.maxNumCtx)
  const projectMax = positiveInteger(project.maxNumCtx)
  const maxNumCtx =
    envNumCtx() ??
    (userMax !== undefined && projectMax !== undefined
      ? Math.min(userMax, projectMax)
      : (userMax ?? projectMax))
  if (maxNumCtx !== undefined) config.maxNumCtx = maxNumCtx
  const userPrompt = positiveInteger(user.maxPromptTokens)
  const projectPrompt = positiveInteger(project.maxPromptTokens)
  const maxPromptTokens =
    envMaxPromptTokens() ??
    (projectPrompt !== undefined
      ? Math.min(projectPrompt, userPrompt ?? MAX_REQUEST_PROMPT_TOKENS)
      : userPrompt)
  if (maxPromptTokens !== undefined) config.maxPromptTokens = maxPromptTokens
  return config
}

function contextSection(raw: unknown): Record<string, unknown>
{
  return isPlainObject(raw) ? raw : {}
}

// read the KV cache type the user declares for their Ollama server in
// ~/.coral.json ollama.kvCacheType; Coral cannot see the server's own
// environment, and anything unrecognized falls back to f16
export function resolveKvElementBytes(): number
{
  const raw = loadUserConfig().ollama
  const type =
    isPlainObject(raw) && typeof raw.kvCacheType === 'string'
      ? raw.kvCacheType.trim().toLowerCase()
      : ''
  return KV_ELEMENT_BYTES.get(type) ?? F16_KV_ELEMENT_BYTES
}

// read the local window the user wants even when the memory estimate is lower,
// from ~/.coral.json only so a cloned repo cannot exhaust GPU memory
function userMinNumCtx(): number | undefined
{
  const raw = loadUserConfig().ollama
  const value = isPlainObject(raw) ? raw.minNumCtx : undefined
  return Number.isInteger(value) ? positiveInteger(value) : undefined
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
  const maxNumCtx = resolveContextConfig(deps.cwd).maxNumCtx
  const manifestBytes = await resolveModelWeightBytes(
    deps.model,
    deps.listModels,
    signal
  )
  const memory = await deps.memory
  const weightBytes = pooledWeightBytes(
    memory,
    manifestBytes,
    info.cpuWeightBytes
  )
  const memoryCap = computeMemoryCappedContext({
    totalMemBytes: memory.totalBytes,
    memoryKind: memory.kind,
    weightBytes,
    nativeContext,
    kvBytesPerToken: estimateKvBytesPerToken(info, resolveKvElementBytes()),
  })

  // raise the memory cap before the user ceiling so an explicit ceiling wins,
  // then enforce the minimum and native bounds
  const minNumCtx = userMinNumCtx()
  const raised = Math.max(memoryCap, minNumCtx ?? 0)
  const budget = Math.min(raised, maxNumCtx ?? Number.POSITIVE_INFINITY)
  const contextWindow = Math.min(nativeContext, Math.max(MIN_NUM_CTX, budget))

  const resolved: ResolvedContextWindow = {
    contextWindow,
    nativeContext,
    memoryCap,
    weightBytes,
    maxNumCtx,
  }
  if (contextWindow < nativeContext)
  {
    resolved.capSource =
      maxNumCtx !== undefined && maxNumCtx < raised
        ? envNumCtx() !== undefined
          ? 'CORAL_NUM_CTX'
          : 'context.maxNumCtx'
        : minNumCtx !== undefined && minNumCtx > memoryCap
          ? 'ollama.minNumCtx'
          : 'memory estimate'
  }
  return resolved
}

// round down to the context granularity without rounding small values to zero
function roundDownToGranularity(value: number): number
{
  if (value <= NUM_CTX_GRANULARITY) return value
  return Math.floor(value / NUM_CTX_GRANULARITY) * NUM_CTX_GRANULARITY
}

// look up active model weight size, treating unknown sizes as zero
async function resolveModelWeightBytes(
  model: string,
  listModels: (signal?: AbortSignal) => Promise<Model[]>,
  signal?: AbortSignal
): Promise<number>
{
  try
  {
    const models = await listModels(signal)
    const exact = models.find((candidate) => candidate.name === model)
    if (exact) return exact.size ?? 0

    const key = modelLookupKey(model)
    let weightBytes = 0
    for (const candidate of models)
    {
      const matches = [candidate.name, candidate.model].some(
        (name) => typeof name === 'string' && modelLookupKey(name) === key
      )
      const size = candidate.size ?? 0
      if (matches && Number.isFinite(size) && size >= 0)
      {
        // ambiguous aliases use the conservative weight without selecting a model
        weightBytes = Math.max(weightBytes, size)
      }
    }
    return weightBytes
  }
  catch (err)
  {
    if (signal?.aborted) throw err
    return 0
  }
}
