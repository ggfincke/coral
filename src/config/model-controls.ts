// src/config/model-controls.ts
// shared model setup helpers for context profiles, thinking options, and selection

import {
  effectiveProfiles,
  effectiveWindow,
  namePromptCap,
  requestBudgetCapacity,
  type RequestBudgetBreakdown,
} from '../agent/request/budget.js'
import { OllamaClient } from '../ollama/client.js'
import { DEFAULT_OLLAMA_HOST } from '../ollama/host.js'
import type {
  OllamaShowMetadata,
  OllamaThinkingMetadata,
} from '../ollama/metadata.js'
import { modelLookupKey } from '../ollama/model-name.js'
import {
  hostedEffortChoices,
  type HostedEffortChoices,
} from '../providers/config.js'
import {
  parseModelRef,
  type InferenceProvider,
} from '../providers/model-ref.js'
import { createInferenceClient } from '../providers/router.js'
import type { Model, ModelInfo } from '../types/inference.js'
import { toErrorMessage } from '../utils/errors.js'
import type { ContextProfile } from './calibration.js'
import {
  contextCapReason,
  describeContextCap,
  findModelManifest,
  resolveContextProfile,
  resolvePinnedContextWindow,
  type ContextCapSummary,
  type ContextProfileOption,
  type ContextWindowProvenance,
  type ResolvedContextWindow,
} from './context.js'
import { resolveMemoryBudget, type MemoryBudget } from './memory-budget.js'
import { resolveStartupModel } from './startup-model.js'

export type { ContextCapSummary, ContextProfile, ContextWindowProvenance }
export { contextCapReason, describeContextCap }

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

export type HostedEffortSummary = HostedEffortChoices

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

export interface ControlOverflowAdviceOptions
{
  budget: Pick<
    RequestBudgetBreakdown,
    'promptTokens' | 'promptLimit' | 'fixedPromptTokens'
  >
  changingModel: boolean
  // false when the client did not negotiate compaction
  canCompact?: boolean
  // false when history is too short to summarize (< 4 messages)
  compactableHistory?: boolean
  cap?: ContextCapSummary
}

export interface ResolvedModelControls
{
  model: string
  provider: InferenceProvider
  context?: ResolvedContextWindow
  effectiveWindow?: number
  contextCap?: ContextCapSummary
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

// compare an unsized session against the same metadata as its proposed settings
export function unsizedPromptLimit(
  resolved: ResolvedContextWindow,
  thinking: boolean,
  scale: number,
  profile = resolveContextProfile()
): number
{
  const profiles = effectiveProfiles(resolved, thinking)
  const current =
    profiles.find((option) => option.profile === profile) ??
    profiles.find((option) => option.profile === 'default')
  return requestBudgetCapacity(
    current?.window ?? effectiveWindow(resolved, thinking),
    resolved.hostedOutputTokens,
    current ? current.maxPromptTokens : resolved.maxPromptTokens,
    thinking,
    scale
  ).promptLimit
}

// build actionable overflow advice for model switches & control changes
export function formatControlOverflowMessage(
  options: ControlOverflowAdviceOptions
): string
{
  const {
    budget,
    changingModel,
    canCompact = true,
    compactableHistory = true,
    cap,
  } = options
  const prefix = `Current conversation needs ~${budget.promptTokens} tokens, but only ${budget.promptLimit} fit.`
  let message: string
  if (budget.fixedPromptTokens > budget.promptLimit)
  {
    message = `${prefix} This window is too small for Coral's prompt here.`
  }
  else if (!canCompact || !compactableHistory)
  {
    message = `${prefix} Start a new session, then retry.`
  }
  else if (changingModel)
  {
    message = `${prefix} Compact now on the current model (more than once if needed) or start a new session, then retry.`
  }
  else
  {
    message = `${prefix} Compact now (more than once if needed) or start a new session, then retry.`
  }
  return namePromptCap(message, cap)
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
    let effort = hostedEffortChoices(
      model,
      deps.models?.find((entry) => entry.name === model)?.effortLevels
    )
    const showModel =
      deps.showModel ??
      ((target: string, requestSignal?: AbortSignal) =>
        createInferenceClient(host).showModel(target, requestSignal))
    let info: ModelInfo
    try
    {
      info = await showModel(model, signal)
      if (info.hosted?.effortLevels)
        effort = hostedEffortChoices(model, info.hosted.effortLevels)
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

    const window = effectiveWindow(context)
    const contextCap = describeContextCap(model, context, window)
    const reason = contextCapReason(contextCap)
    return {
      model,
      provider,
      effort,
      context,
      effectiveWindow: window,
      ...(contextCap ? { contextCap } : {}),
      ...(reason ? { reason } : {}),
      contextProfiles: [],
    }
  }

  const digest = deps.models
    ? findModelManifest(model, deps.models).digest
    : undefined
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

  const window = effectiveWindow(context)
  const contextCap = describeContextCap(model, context, window)
  const reason = contextCapReason(contextCap, context.provenance)
  return {
    model,
    provider,
    context,
    effectiveWindow: window,
    ...(contextCap ? { contextCap } : {}),
    ...(context.provenance ? { provenance: context.provenance } : {}),
    ...(reason ? { reason } : {}),
    contextProfiles: effectiveProfiles(context),
    ...(metadata.thinking ? { thinking: metadata.thinking } : {}),
    ...(digest ? { digest } : {}),
  }
}
