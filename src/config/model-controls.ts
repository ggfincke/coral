// src/config/model-controls.ts
// shared model setup helpers for context profiles, thinking options, and selection

import { OllamaClient } from '../ollama/client.js'
import { DEFAULT_OLLAMA_HOST, isLoopbackOllamaHost } from '../ollama/host.js'
import type {
  OllamaShowMetadata,
  OllamaThinkingMetadata,
} from '../ollama/metadata.js'
import {
  modelLookupKey,
  normalizedArtifactDigest,
} from '../ollama/model-name.js'
import { configuredHostedEffort, HOSTED_EFFORTS } from '../providers/config.js'
import {
  parseModelRef,
  type InferenceProvider,
} from '../providers/model-ref.js'
import { createInferenceClient } from '../providers/router.js'
import type { HostedEffort, Model, ModelInfo } from '../types/inference.js'
import { toErrorMessage } from '../utils/errors.js'
import type { ContextProfile } from './calibration.js'
import {
  resolvePinnedContextWindow,
  type ContextProfileOption,
  type ContextWindowProvenance,
  type ResolvedContextWindow,
} from './context.js'
import { resolveMemoryBudget, type MemoryBudget } from './memory-budget.js'
import { resolveStartupModel } from './startup-model.js'

export type { ContextProfile, ContextWindowProvenance }

// match embedding-only models that cannot serve chat turns
const EMBEDDING_ONLY_MODEL =
  /embed|(?:^|[/:])(?:bge-|all-minilm(?:$|[:._-])|paraphrase-multilingual(?:$|[:._-]))/i

export function isEmbeddingOnlyModel(name: string): boolean
{
  return EMBEDDING_ONLY_MODEL.test(name.trim())
}

// treat /api/show capability metadata that advertises only embeddings as non-chat
export function isEmbeddingOnlyCapabilities(
  capabilities: readonly string[] | undefined
): boolean
{
  if (!capabilities || capabilities.length === 0) return false
  return (
    capabilities.includes('embedding') && !capabilities.includes('completion')
  )
}

function modifiedAt(model: Model): number
{
  const timestamp = Date.parse(model.modified_at ?? '')
  return Number.isNaN(timestamp) ? 0 : timestamp
}

// Ollama cloud models run on remote hardware instead of local memory
export function isOllamaCloudModel(model: Pick<Model, 'remote_host'>): boolean
{
  return (
    typeof model.remote_host === 'string' && model.remote_host.trim().length > 0
  )
}

function matchedStartupModel(models: readonly Model[]): string | undefined
{
  const startupModel = resolveStartupModel()
  const exact = models.find((model) => model.name === startupModel)?.name
  if (exact) return exact
  const startupKey = modelLookupKey(startupModel)
  const keyMatches = models.filter(
    (model) => modelLookupKey(model.name) === startupKey
  )
  return keyMatches.length === 1 ? keyMatches[0]!.name : undefined
}

function isRemoteChatModel(model: Model): boolean
{
  return (
    parseModelRef(model.name).provider !== 'ollama' || isOllamaCloudModel(model)
  )
}

// chat models w/ the startup preference first, local before cloud, then newest
export function sortChatModels(
  models: readonly Model[],
  options: { localOnly?: boolean } = {}
): Model[]
{
  const byName = new Map<string, Model>()
  for (const model of models)
  {
    const name = model.name.trim()
    if (!name || byName.has(name)) continue
    if (options.localOnly && parseModelRef(name).provider !== 'ollama') continue
    if (isEmbeddingOnlyModel(name)) continue
    byName.set(name, { ...model, name })
  }

  const chat = [...byName.values()]
  const preferred = matchedStartupModel(chat)

  return chat.sort((left, right) =>
  {
    const leftPreferred = preferred !== undefined && left.name === preferred
    const rightPreferred = preferred !== undefined && right.name === preferred
    if (leftPreferred !== rightPreferred) return leftPreferred ? -1 : 1

    const leftRemote = isRemoteChatModel(left)
    const rightRemote = isRemoteChatModel(right)
    if (leftRemote !== rightRemote) return leftRemote ? 1 : -1

    const dateDiff = modifiedAt(right) - modifiedAt(left)
    if (dateDiff !== 0) return dateDiff
    return left.name.localeCompare(right.name)
  })
}

// order local Ollama chat models w/ startup preference first, then newest
export function sortLocalChatModels(models: readonly Model[]): Model[]
{
  return sortChatModels(models, { localOnly: true })
}

// pick the preferred Ollama chat model: an explicit startup model wins,
// otherwise only local models (never hosted or Ollama cloud models)
export function resolvePreferredLocalModel(
  models: readonly Model[]
): string | undefined
{
  const sorted = sortLocalChatModels(models)
  const preferred = matchedStartupModel(sorted)
  if (preferred) return preferred
  return sorted.find((model) => !isOllamaCloudModel(model))?.name
}

export interface HostedEffortSummary
{
  default: HostedEffort
  levels: readonly HostedEffort[]
}

export interface ModelControlsDependencies
{
  model: string
  cwd: string
  host?: string
  // optional pre-resolved memory budget (defaults to resolveMemoryBudget())
  memory?: MemoryBudget | Promise<MemoryBudget>
  // optional pre-fetched /api/tags list to avoid repeated list calls
  models?: readonly Model[]
  // optional pre-fetched /api/show metadata to avoid a second show call
  ollamaMetadata?: OllamaShowMetadata
  // optional showModel seam for hosted models; Ollama models use ollamaMetadata
  showModel?: (model: string, signal?: AbortSignal) => Promise<ModelInfo>
}

export interface ResolvedModelControls
{
  model: string
  provider: InferenceProvider
  context?: ResolvedContextWindow
  provenance?: ContextWindowProvenance
  reason?: string
  // distinct effective profile choices from a usable local calibration
  contextProfiles: ContextProfileOption[]
  // Ollama /api/show thinking metadata; undefined when hosted or unknown
  thinking?: OllamaThinkingMetadata
  // normalized 64-hex Ollama manifest digest when available
  digest?: string
  // hosted effort defaults and levels for hosted models only
  effort?: HostedEffortSummary
}

function findManifestDigest(
  model: string,
  models: readonly Model[] | undefined
): string | undefined
{
  if (!models) return undefined
  const exact = models.find((candidate) => candidate.name === model)
  if (exact) return normalizedArtifactDigest(exact.digest) ?? undefined

  const key = modelLookupKey(model)
  const matches = models.filter((candidate) =>
    [candidate.name, candidate.model].some(
      (name) => typeof name === 'string' && modelLookupKey(name) === key
    )
  )
  return matches.length === 1
    ? (normalizedArtifactDigest(matches[0]!.digest) ?? undefined)
    : undefined
}

function localContextReason(
  resolved: ResolvedContextWindow,
  host: string
): string | undefined
{
  if (resolved.provenance === 'stale')
  {
    return resolved.staleMeasurement ?? resolved.capSource
  }
  if (resolved.provenance === 'ignored')
  {
    return resolved.ignoredMeasurement ?? resolved.capSource
  }
  if (resolved.provenance === 'measured')
  {
    return resolved.capSource && !resolved.capSource.startsWith('measured, ')
      ? resolved.capSource
      : undefined
  }
  return (
    resolved.capSource ??
    (isLoopbackOllamaHost(host)
      ? undefined
      : 'memory estimate from this machine')
  )
}

function hostedContextReason(
  resolved: ResolvedContextWindow
): string | undefined
{
  if (
    resolved.maxNumCtx !== undefined &&
    resolved.contextWindow < resolved.nativeContext
  )
  {
    return 'CORAL_NUM_CTX'
  }
  if (
    resolved.hostedNativeContext !== undefined &&
    resolved.contextWindow < resolved.hostedNativeContext
  )
  {
    return 'provider maxContextTokens'
  }
  return undefined
}

// resolve sizing, calibrated profile choices, and thinking metadata for one
// model without triggering inference
export async function resolveModelControls(
  deps: ModelControlsDependencies,
  signal?: AbortSignal
): Promise<ResolvedModelControls>
{
  const model = deps.model.trim()
  const host = deps.host ?? DEFAULT_OLLAMA_HOST
  const { provider } = parseModelRef(model)

  if (provider !== 'ollama')
  {
    const effort: HostedEffortSummary = {
      default: configuredHostedEffort(provider),
      levels: HOSTED_EFFORTS,
    }
    const showModel =
      deps.showModel ??
      ((target: string, requestSignal?: AbortSignal) =>
        createInferenceClient(host).showModel(target, requestSignal))
    let info: ModelInfo
    try
    {
      info = await showModel(model, signal)
    }
    catch (err)
    {
      if (signal?.aborted) throw err
      return {
        model,
        provider,
        effort,
        provenance: 'unavailable',
        reason: toErrorMessage(err),
        contextProfiles: [],
      }
    }

    const context = await resolvePinnedContextWindow(
      {
        model,
        cwd: deps.cwd,
        host,
        memory: deps.memory ?? { kind: 'unified', totalBytes: 0 },
        showModel: async () => info,
        listModels: async () => [],
      },
      signal
    )
    if (!context)
    {
      return {
        model,
        provider,
        effort,
        provenance: 'unavailable',
        reason: 'Model reported no context window',
        contextProfiles: [],
      }
    }

    const reason = hostedContextReason(context)
    return {
      model,
      provider,
      effort,
      context,
      ...(reason ? { reason } : {}),
      contextProfiles: [],
    }
  }

  const digest = findManifestDigest(model, deps.models)
  if (isEmbeddingOnlyModel(model))
  {
    return {
      model,
      provider,
      ...(digest ? { digest } : {}),
      provenance: 'unavailable',
      reason: 'Embedding models cannot be used for chat',
      contextProfiles: [],
    }
  }

  let metadata: OllamaShowMetadata
  try
  {
    metadata =
      deps.ollamaMetadata ??
      (await new OllamaClient(host).showModelMetadata(model, signal))
  }
  catch (err)
  {
    if (signal?.aborted) throw err
    return {
      model,
      provider,
      ...(digest ? { digest } : {}),
      provenance: 'unavailable',
      reason: toErrorMessage(err),
      contextProfiles: [],
    }
  }

  if (isEmbeddingOnlyCapabilities(metadata.capabilities))
  {
    return {
      model,
      provider,
      ...(digest ? { digest } : {}),
      provenance: 'unavailable',
      reason: 'Embedding models cannot be used for chat',
      contextProfiles: [],
    }
  }

  const listModels = deps.models
    ? async () => [...deps.models!]
    : (requestSignal?: AbortSignal) =>
        new OllamaClient(host).listModels(requestSignal)
  const context = await resolvePinnedContextWindow(
    {
      model,
      cwd: deps.cwd,
      host,
      memory: deps.memory ?? resolveMemoryBudget(),
      showModel: async () => metadata.info,
      listModels,
    },
    signal
  )
  if (!context)
  {
    return {
      model,
      provider,
      ...(digest ? { digest } : {}),
      ...(metadata.thinking ? { thinking: metadata.thinking } : {}),
      provenance: 'unavailable',
      reason: 'Model reported no context window',
      contextProfiles: [],
    }
  }

  const reason = localContextReason(context, host)
  return {
    model,
    provider,
    context,
    ...(context.provenance ? { provenance: context.provenance } : {}),
    ...(reason ? { reason } : {}),
    contextProfiles: context.profileOptions ?? [],
    ...(metadata.thinking ? { thinking: metadata.thinking } : {}),
    ...(digest ? { digest } : {}),
  }
}
