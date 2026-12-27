// src/ollama/metadata.ts
// read and normalize Ollama thinking and running-model metadata

import type { ModelInfo } from '../types/inference.js'
import { isPlainObject } from '../utils/guards.js'
import { normalizeOllamaHost } from './host.js'
import { matchesModelName, normalizedArtifactDigest } from './model-name.js'

const DEFAULT_PS_TIMEOUT_MS = 2_000

// named thinking levels Coral can transmit on ChatRequest.think
export const OLLAMA_THINKING_LEVELS = [
  'low',
  'medium',
  'high',
  'xhigh',
] as const

export type OllamaThinkingLevel = (typeof OLLAMA_THINKING_LEVELS)[number]

// string representation of transmittable Ollama think values
export type OllamaThinkingOption = 'true' | 'false' | OllamaThinkingLevel

export interface OllamaThinkingMetadata
{
  // transmittable values reported by /api/show thinking.values in order
  values: OllamaThinkingOption[]
  // transmittable default from /api/show thinking.default when listed
  default?: OllamaThinkingOption
}

export interface OllamaShowMetadata
{
  info: ModelInfo
  // normalized capability labels from /api/show when reported
  capabilities?: string[]
  // parsed thinking controls; undefined when metadata is absent or unusable
  thinking?: OllamaThinkingMetadata
}

// one model the server has loaded, from /api/ps
export interface RunningModel
{
  name: string
  // null when the server sent no usable digest
  digest: string | null
  // window the runner was loaded with
  contextLength: number
  // memory the runner holds, & how much of it is on the GPU
  sizeBytes: number
  gpuBytes: number
}

const THINKING_LEVEL_SET = new Set<string>(OLLAMA_THINKING_LEVELS)

// parse one boolean or level into the canonical string form Coral can transmit
export function parseThinkingOption(
  value: unknown
): OllamaThinkingOption | undefined
{
  if (value === true) return 'true'
  if (value === false) return 'false'
  if (typeof value !== 'string') return undefined
  const normalized = value.trim().toLowerCase()
  if (normalized === 'off') return 'false'
  if (normalized === 'true' || normalized === 'false') return normalized
  return THINKING_LEVEL_SET.has(normalized)
    ? (normalized as OllamaThinkingLevel)
    : undefined
}

// extract transmittable thinking metadata from Ollama /api/show thinking field
export function parseOllamaThinkingMetadata(
  raw: unknown
): OllamaThinkingMetadata | undefined
{
  if (!isPlainObject(raw) || !Array.isArray(raw.values)) return undefined
  const values: OllamaThinkingOption[] = []
  const seen = new Set<OllamaThinkingOption>()
  for (const entry of raw.values)
  {
    const parsed = parseThinkingOption(entry)
    if (!parsed || seen.has(parsed)) continue
    seen.add(parsed)
    values.push(parsed)
  }
  if (values.length === 0) return undefined

  const defaultValue = parseThinkingOption(raw.default)
  return defaultValue !== undefined && seen.has(defaultValue)
    ? { values, default: defaultValue }
    : { values }
}

// normalize raw /api/show capabilities entries without guessing missing ones
export function parseOllamaCapabilities(raw: unknown): string[] | undefined
{
  if (!Array.isArray(raw)) return undefined
  const seen = new Set<string>()
  const capabilities: string[] = []
  for (const entry of raw)
  {
    if (typeof entry !== 'string') continue
    const normalized = entry.trim().toLowerCase()
    if (!normalized || seen.has(normalized)) continue
    seen.add(normalized)
    capabilities.push(normalized)
  }
  return capabilities.length > 0 ? capabilities : undefined
}

function nonNegativeNumber(value: unknown): number
{
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? value
    : 0
}

// validate and normalize an Ollama /api/ps payload
export function parseRunningModels(data: unknown): RunningModel[]
{
  if (!isPlainObject(data) || !Array.isArray(data.models))
  {
    throw new Error('Ollama /api/ps response did not include a models array')
  }
  const models: RunningModel[] = []
  for (const entry of data.models)
  {
    if (!isPlainObject(entry)) continue
    const name =
      (typeof entry.name === 'string' && entry.name) ||
      (typeof entry.model === 'string' && entry.model) ||
      ''
    models.push({
      name,
      digest: normalizedArtifactDigest(entry.digest),
      contextLength: nonNegativeNumber(entry.context_length),
      sizeBytes: nonNegativeNumber(entry.size),
      gpuBytes: nonNegativeNumber(entry.size_vram),
    })
  }
  return models
}

// match an installed model tag & optional digest against /api/ps entries
export function findRunningModel(
  running: readonly RunningModel[],
  name: string,
  digest?: string
): RunningModel | undefined
{
  return running.find(
    (entry) =>
      matchesModelName(entry, name) &&
      (!digest || !entry.digest || entry.digest === digest)
  )
}

// read Ollama /api/ps with a short timeout; undefined means residency is
// unknown, while caller cancellation still throws. follows redirects unlike
// OllamaClient.listRunning in src/ollama/client.ts
export async function readOllamaRunningModels(
  host: string,
  signal?: AbortSignal,
  timeoutMs = DEFAULT_PS_TIMEOUT_MS
): Promise<RunningModel[] | undefined>
{
  const baseUrl = normalizeOllamaHost(host)
  const timeout = AbortSignal.timeout(timeoutMs)
  try
  {
    const res = await fetch(`${baseUrl}/api/ps`, {
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    })
    if (!res.ok) return undefined
    return parseRunningModels(await res.json())
  }
  catch (err)
  {
    if (signal?.aborted) throw err
    return undefined
  }
}
