// src/inventory/models.ts
// collect model inventory and bounded per-model sizing/capability details

import { effectiveWindow, effectiveProfiles } from '../agent/request/budget.js'
import {
  isEmbeddingOnlyModel,
  resolveModelControls,
  resolvePreferredLocalModel,
  sortLocalChatModels,
  type ContextProfile,
  type ContextWindowProvenance,
  type HostedEffortSummary,
} from '../config/model-controls.js'
import {
  envMaxPromptTokens,
  type ResolvedContextWindow,
} from '../config/context.js'
import {
  resolveMemoryBudget,
  type MemoryBudget,
} from '../config/memory-budget.js'
import { OllamaClient } from '../ollama/client.js'
import { DEFAULT_OLLAMA_HOST, normalizeOllamaHost } from '../ollama/host.js'
import {
  findRunningModel,
  readOllamaRunningModels,
  type OllamaShowMetadata,
  type RunningModel,
} from '../ollama/metadata.js'
import { normalizedArtifactDigest } from '../ollama/model-name.js'
import { configuredHostedEffort, HOSTED_EFFORTS } from '../providers/config.js'
import { parseModelRef } from '../providers/model-ref.js'
import {
  RoutingInferenceClient,
  type BackendAvailability,
  type ListedModelsByBackend,
} from '../providers/router.js'
import type { Model, ModelInfo } from '../types/inference.js'
import { toErrorMessage } from '../utils/errors.js'

export const MAX_MODEL_DETAILS_BATCH = 32

const DETAIL_LOOKUP_CONCURRENCY = 4
const INVENTORY_TIMEOUT_MS = 8_000
const DETAILS_TIMEOUT_MS = 15_000
const PER_MODEL_DETAIL_TIMEOUT_MS = 8_000
const PS_TIMEOUT_MS = 2_000

export interface ModelInventoryEntry
{
  name: string
  // hosted models only; lets a picker offer effort before a session exists
  effort?: HostedEffortSummary
  digest?: string
  window?: number
  native?: number
  provenance?: ContextWindowProvenance
  reason?: string
  loaded?: boolean
  loadedWindow?: number
  vramBytes?: number
  profiles?: ContextProfile[]
  profileWindows?: Partial<Record<ContextProfile, number>>
  thinking?: string[]
}

export interface ModelInventoryOutput
{
  preferredModel?: string
  backends: BackendAvailability
  models: ModelInventoryEntry[]
}

export interface CollectModelInventoryOptions
{
  host?: string
  listModelsByBackend?: (signal?: AbortSignal) => Promise<ListedModelsByBackend>
  readRunning?: (signal?: AbortSignal) => Promise<RunningModel[] | undefined>
}

export interface CollectModelDetailsOptions
{
  names: readonly string[]
  cwd: string
  host?: string
  memory?: MemoryBudget | Promise<MemoryBudget>
  listOllamaModels?: (signal?: AbortSignal) => Promise<Model[]>
  showOllamaMetadata?: (
    model: string,
    signal?: AbortSignal
  ) => Promise<OllamaShowMetadata>
  showHostedModel?: (model: string, signal?: AbortSignal) => Promise<ModelInfo>
  readRunning?: (signal?: AbortSignal) => Promise<RunningModel[] | undefined>
}

function combineSignals(
  signal: AbortSignal | undefined,
  timeoutMs: number
): AbortSignal
{
  const timeout = AbortSignal.timeout(timeoutMs)
  return signal ? AbortSignal.any([signal, timeout]) : timeout
}

function attachRunningMetadata(
  entry: ModelInventoryEntry,
  running: readonly RunningModel[] | undefined,
  digest: string | undefined
): void
{
  if (running === undefined) return
  const match = findRunningModel(running, entry.name, digest)
  entry.loaded = match !== undefined
  if (match && match.contextLength > 0) entry.loadedWindow = match.contextLength
  if (match && match.gpuBytes > 0) entry.vramBytes = match.gpuBytes
}

function hostedEffortFor(name: string): HostedEffortSummary | undefined
{
  const { provider } = parseModelRef(name)
  if (provider === 'ollama') return undefined
  return {
    default: configuredHostedEffort(provider),
    levels: HOSTED_EFFORTS,
  }
}

// what to say about a local window. why its measurement is out of date or unused
// comes first, then the prompt cap when that trimmed the window
function localReason(
  context: ResolvedContextWindow,
  window: number,
  sizingReason: string | undefined
): string | undefined
{
  const measurement = context.staleMeasurement ?? context.ignoredMeasurement
  if (measurement || window >= context.contextWindow)
    return measurement ?? sizingReason
  return envMaxPromptTokens() !== undefined
    ? 'CORAL_MAX_PROMPT_TOKENS'
    : 'context.maxPromptTokens'
}

// run an async mapper across items with a fixed concurrency ceiling
async function mapBounded<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>
): Promise<R[]>
{
  const results = new Array<R>(items.length)
  let nextIndex = 0

  async function runWorker(): Promise<void>
  {
    while (nextIndex < items.length)
    {
      const index = nextIndex
      nextIndex += 1
      results[index] = await worker(items[index]!, index)
    }
  }

  const workers = Array.from(
    { length: Math.min(limit, items.length) },
    runWorker
  )
  await Promise.all(workers)
  return results
}

// collect the full cheap inventory across Ollama & configured hosted providers
export async function collectModelInventory(
  options: CollectModelInventoryOptions = {},
  signal?: AbortSignal
): Promise<ModelInventoryOutput>
{
  const host = normalizeOllamaHost(options.host ?? DEFAULT_OLLAMA_HOST)
  const requestSignal = combineSignals(signal, INVENTORY_TIMEOUT_MS)

  const router = options.listModelsByBackend
    ? undefined
    : new RoutingInferenceClient(host)
  const listByBackend =
    options.listModelsByBackend ??
    ((abortSignal?: AbortSignal) => router!.listModelsByBackend(abortSignal))
  const readRunning =
    options.readRunning ??
    ((abortSignal?: AbortSignal) =>
      readOllamaRunningModels(host, abortSignal, {
        timeoutMs: PS_TIMEOUT_MS,
        ttlMs: 0,
      }))

  const [listed, running] = await Promise.all([
    listByBackend(requestSignal),
    readRunning(requestSignal).catch((err) =>
    {
      if (signal?.aborted) throw err
      return undefined
    }),
  ])

  const localModels = sortLocalChatModels(listed.models)
  const preferredModel = resolvePreferredLocalModel(listed.models)

  const seen = new Set<string>(localModels.map((model) => model.name))
  const hostedModels: Model[] = []
  for (const model of listed.models)
  {
    const name = model.name.trim()
    if (!name || seen.has(name) || isEmbeddingOnlyModel(name)) continue
    if (parseModelRef(name).provider === 'ollama') continue
    seen.add(name)
    hostedModels.push({ ...model, name })
  }

  const ollamaRunning = listed.backends.ollama ? running : undefined
  const entries: ModelInventoryEntry[] = []
  for (const model of localModels)
  {
    const entry: ModelInventoryEntry = { name: model.name }
    const digest = normalizedArtifactDigest(model.digest) ?? undefined
    if (digest) entry.digest = digest
    attachRunningMetadata(entry, ollamaRunning, digest)
    entries.push(entry)
  }

  for (const model of hostedModels)
  {
    const effort = hostedEffortFor(model.name)
    entries.push(effort ? { name: model.name, effort } : { name: model.name })
  }

  return {
    ...(preferredModel ? { preferredModel } : {}),
    backends: listed.backends,
    models: entries,
  }
}

function normalizeDetailNames(names: readonly string[]): string[]
{
  const unique: string[] = []
  const seen = new Set<string>()
  for (const raw of names)
  {
    const name = raw.trim()
    if (!name || seen.has(name)) continue
    seen.add(name)
    unique.push(name)
    if (unique.length >= MAX_MODEL_DETAILS_BATCH) break
  }
  return unique
}

// fetch sizing, profile, residency, & thinking metadata for a bounded list of
// named models without running inference
export async function collectModelDetails(
  options: CollectModelDetailsOptions,
  signal?: AbortSignal
): Promise<ModelInventoryOutput>
{
  const host = normalizeOllamaHost(options.host ?? DEFAULT_OLLAMA_HOST)
  const names = normalizeDetailNames(options.names)
  const batchSignal = combineSignals(signal, DETAILS_TIMEOUT_MS)

  const backends: BackendAvailability = {
    ollama: false,
    openai: false,
    anthropic: false,
  }
  if (names.length === 0) return { backends, models: [] }

  const needsOllama = names.some(
    (name) =>
      parseModelRef(name).provider === 'ollama' && !isEmbeddingOnlyModel(name)
  )
  const needsHosted = names.some(
    (name) => parseModelRef(name).provider !== 'ollama'
  )

  const ollama =
    needsOllama && (!options.listOllamaModels || !options.showOllamaMetadata)
      ? new OllamaClient(host)
      : undefined
  const router =
    needsHosted && !options.showHostedModel
      ? new RoutingInferenceClient(host, ollama ? { ollama } : {})
      : undefined

  const memoryPromise = needsOllama
    ? Promise.resolve(options.memory ?? resolveMemoryBudget())
    : undefined

  let ollamaModels: Model[] | undefined
  let ollamaError: string | undefined
  let running: RunningModel[] | undefined

  if (needsOllama)
  {
    const listOllama =
      options.listOllamaModels ??
      ((abortSignal?: AbortSignal) => ollama!.listModels(abortSignal))
    const readRunning =
      options.readRunning ??
      ((abortSignal?: AbortSignal) =>
        readOllamaRunningModels(host, abortSignal, {
          timeoutMs: PS_TIMEOUT_MS,
          ttlMs: 0,
        }))

    const [tagsResult, psResult] = await Promise.all([
      listOllama(batchSignal).then(
        (models) => ({ ok: true as const, models }),
        (err: unknown) =>
        {
          if (signal?.aborted) throw err
          return { ok: false as const, reason: toErrorMessage(err) }
        }
      ),
      readRunning(batchSignal).catch((err) =>
      {
        if (signal?.aborted) throw err
        return undefined
      }),
    ])

    if (tagsResult.ok)
    {
      backends.ollama = true
      ollamaModels = tagsResult.models
      running = psResult
    }
    else
    {
      ollamaError = tagsResult.reason
    }
  }

  const preferredModel = ollamaModels
    ? resolvePreferredLocalModel(ollamaModels)
    : undefined

  const showOllama =
    options.showOllamaMetadata ??
    ((target: string, abortSignal?: AbortSignal) =>
      ollama!.showModelMetadata(target, abortSignal))
  const showHosted =
    options.showHostedModel ??
    ((target: string, abortSignal?: AbortSignal) =>
      router!.showModel(target, abortSignal))

  const models = await mapBounded(
    names,
    DETAIL_LOOKUP_CONCURRENCY,
    async (name): Promise<ModelInventoryEntry> =>
    {
      const { provider } = parseModelRef(name)
      const itemSignal = combineSignals(
        batchSignal,
        PER_MODEL_DETAIL_TIMEOUT_MS
      )

      if (provider === 'ollama')
      {
        if (isEmbeddingOnlyModel(name))
        {
          return {
            name,
            provenance: 'unavailable',
            reason: 'Embedding models cannot be used for chat',
          }
        }
        if (ollamaError !== undefined)
        {
          return {
            name,
            provenance: 'unavailable',
            reason: ollamaError,
          }
        }

        let ollamaMetadata: OllamaShowMetadata | undefined
        let showError: string | undefined
        try
        {
          ollamaMetadata = await showOllama(name, itemSignal)
        }
        catch (err)
        {
          if (signal?.aborted) throw err
          showError = toErrorMessage(err)
        }

        if (!ollamaMetadata)
        {
          const entry: ModelInventoryEntry = {
            name,
            provenance: 'unavailable',
            reason: showError ?? 'Unable to inspect Ollama model',
          }
          attachRunningMetadata(entry, running, undefined)
          return entry
        }

        const controls = await resolveModelControls(
          {
            model: name,
            cwd: options.cwd,
            host,
            memory: memoryPromise,
            models: ollamaModels,
            ollamaMetadata,
          },
          signal
        )
        const entry: ModelInventoryEntry = { name }
        if (controls.digest) entry.digest = controls.digest
        if (controls.context)
        {
          entry.window = effectiveWindow(controls.context)
          entry.native = controls.context.nativeContext
        }
        if (controls.provenance) entry.provenance = controls.provenance
        const reason =
          controls.context && entry.window !== undefined
            ? localReason(controls.context, entry.window, controls.reason)
            : controls.reason
        if (reason) entry.reason = reason
        attachRunningMetadata(entry, running, controls.digest)
        if (controls.context && controls.contextProfiles.length > 0)
        {
          const profiles = effectiveProfiles(options.cwd, controls.context)
          entry.profiles = profiles.map((opt) => opt.profile)
          entry.profileWindows = Object.fromEntries(
            profiles.map(({ profile, window }) => [profile, window])
          )
        }
        if (controls.thinking && controls.thinking.values.length > 0)
        {
          entry.thinking = [...controls.thinking.values]
        }
        return entry
      }

      // only the caller's cancel ends the batch; a slow lookup marks its model
      const controls = await resolveModelControls(
        {
          model: name,
          cwd: options.cwd,
          host,
          showModel: (target) => showHosted(target, itemSignal),
        },
        signal
      )
      if (controls.context) backends[provider] = true

      const entry: ModelInventoryEntry = { name }
      if (controls.effort) entry.effort = controls.effort
      if (controls.context)
      {
        entry.window = controls.context.contextWindow
        entry.native =
          controls.context.hostedNativeContext ?? controls.context.nativeContext
      }
      if (controls.provenance) entry.provenance = controls.provenance
      if (controls.reason) entry.reason = controls.reason
      return entry
    }
  )

  return {
    ...(preferredModel ? { preferredModel } : {}),
    backends,
    models,
  }
}
