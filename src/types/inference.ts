// src/types/inference.ts
// shared inference message, tool, and model metadata types

import type { AttachmentReport } from './attachments.js'
import type { BillingUsage } from './session-cost.js'

export type JsonSchemaType =
  'array' | 'boolean' | 'integer' | 'null' | 'number' | 'object' | 'string'

export type JsonSchemaNode = boolean | JsonSchemaObject

export interface JsonSchemaObject
{
  type?: JsonSchemaType | JsonSchemaType[]
  description?: string
  enum?: unknown[]
  const?: unknown
  default?: unknown
  items?: JsonSchemaNode
  properties?: Record<string, JsonSchemaNode>
  required?: string[]
  additionalProperties?: JsonSchemaNode
  anyOf?: JsonSchemaNode[]
  oneOf?: JsonSchemaNode[]
  allOf?: JsonSchemaNode[]
  not?: JsonSchemaNode
  $ref?: string
  $defs?: Record<string, JsonSchemaNode>
  [keyword: string]: unknown
}

export interface JsonSchema extends JsonSchemaObject
{
  type: 'object'
  properties?: Record<string, JsonSchemaNode>
}

interface JsonSchemaParamEntry
{
  name: string
  schema: JsonSchemaNode
  required: boolean
}

// pair schema properties with the required set for validators
export function paramEntries(schema: JsonSchema): JsonSchemaParamEntry[]
{
  const requiredSet = new Set(schema.required ?? [])
  return Object.entries(schema.properties ?? {}).map(([name, propSchema]) => ({
    name,
    schema: propSchema,
    required: requiredSet.has(name),
  }))
}

// opaque provider replay data (signed thinking blocks, encrypted reasoning
// items) that a hosted API needs back verbatim on later requests
export interface ProviderState
{
  provider: string
  model: string
  items: unknown[]
  phases?: { end: number; phase?: 'commentary' | 'final_answer' }[]
}

// spans count UTF-16 units in the exact assistant text saved on disk
export function validReplyPhases(message: ModelRequestMessage): boolean
{
  const state = message.providerState
  if (
    message.role !== 'assistant' ||
    state?.provider !== 'openai' ||
    !Array.isArray(state.phases)
  )
    return false
  let previous = 0
  let phased = false
  for (const span of state.phases)
  {
    if (
      !span ||
      typeof span !== 'object' ||
      !Number.isSafeInteger(span.end) ||
      span.end <= previous ||
      span.end > message.content.length
    )
      return false
    if (span.phase !== undefined)
    {
      if (span.phase !== 'commentary' && span.phase !== 'final_answer')
        return false
      phased = true
    }
    if ((message.content.codePointAt(span.end - 1) ?? 0) > 0xffff) return false
    previous = span.end
  }
  return phased && previous === message.content.length
}

// exact semantic message shape allowed in a model request
export interface ModelRequestMessage
{
  role: 'system' | 'user' | 'assistant' | 'tool'
  content: string
  thinking?: string
  tool_name?: string
  tool_calls?: OllamaToolCall[]
  providerState?: ProviderState
}

// stored conversation message; display metadata belongs to persistence/ui only
export interface OllamaMessage extends ModelRequestMessage
{
  syntheticKind?: 'handoff' | 'summary' | 'retry'
  displayContent?: string
  attachmentReport?: AttachmentReport
  // exact Git snapshot sent w/ this user turn; projection re-appends it on
  // every later request so earlier turns stay byte-identical for prefix caches
  gitContext?: string
}

// argument key an inference client sets when a finished call's arguments were
// not one JSON object; the tool round answers that call with its text unrun
export const MALFORMED_TOOL_ARGUMENTS_KEY = '_coral_malformed_arguments'

export interface OllamaToolCall
{
  // provider call id; Ollama omits it and adapters pair results by position
  id?: string
  type?: 'function'
  function: {
    index?: number
    name: string
    arguments: Record<string, unknown>
  }
}

export interface OllamaTool
{
  type: 'function'
  function: {
    name: string
    description: string
    parameters: JsonSchema
  }
}

export type ThinkingMode = boolean | 'low' | 'medium' | 'high' | 'xhigh'

// reasoning depth accepted by hosted providers
export type HostedEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max'

export interface ChatRequest
{
  model: string
  messages: ModelRequestMessage[]
  tools?: OllamaTool[]
  think?: ThinkingMode
  // session override for the configured hosted effort; local transports ignore it
  effort?: HostedEffort
  keep_alive?: string | number
  // pin the context window sent as options.num_ctx so Ollama does not reload the
  // runner and wipe the KV cache between turns
  num_ctx?: number
  // cap generated tokens, including thinking, through options.num_predict
  num_predict?: number
  // reject a prompt or reply that outgrows the window instead of letting Ollama
  // drop earlier context; local-only, hosted transports ignore it
  strictContext?: boolean
  // pin sampling for repeatable runs; local-only, hosted transports ignore both
  seed?: number
  temperature?: number
}

// a prompt the server refused, w/ the counts it measured; Ollama's own check
// refuses w/o naming any
export class PromptOverflowError extends Error
{
  constructor(
    readonly promptTokens?: number,
    readonly contextTokens?: number
  )
  {
    const cause =
      promptTokens === undefined || contextTokens === undefined
        ? "The prompt is larger than the model's context window"
        : `The prompt needs ${promptTokens} tokens but the model's context window is ${contextTokens}`
    super(`${cause}; start a new session, compact, or raise the context limit`)
    this.name = 'PromptOverflowError'
  }
}

// the server could not be reached or hung up mid-reply, so the failure says
// nothing about the request itself
export class InferenceConnectionError extends Error
{
  override name = 'InferenceConnectionError'
}

export interface ChatResponse
{
  // set locally when Ollama rejects the think field
  thinkingOmitted?: true
  message: OllamaMessage
  done: boolean
  done_reason?: string
  // emitted independently of semantic response validation and token counters
  billingUsage?: BillingUsage
  billingRejected?: boolean
  requestCostUsd?: number
  prompt_eval_count?: number
  prompt_eval_duration?: number
  eval_count?: number
  eval_duration?: number
  // time Ollama spent loading the model, 0 or close to it when already loaded
  load_duration?: number
  // prompt tokens served from the server's or provider's prompt cache
  cached_prompt_count?: number
  // hosted prompt tokens written to the provider's prompt cache
  cache_write_count?: number
  // replayed thinking blocks the provider dropped as no longer valid
  dropped_thinking_count?: number
}

export interface EmbedResponse
{
  embeddings: number[][]
}

// hosted models have no local weights or modification time
export interface Model
{
  effortLevels?: readonly HostedEffort[]
  name: string
  model?: string
  size?: number
  modified_at?: string
  digest?: string
  // set on Ollama cloud models, which run on someone else's hardware
  remote_host?: string
}

export interface ModelInfo
{
  thinkingValues?: readonly string[]
  // native max context (max position embeddings) reported by the model
  contextLength: number
  // architecture id from general.architecture (e.g. 'gemma4', 'mistral3')
  architecture?: string
  // Ollama's built-in chat renderer, absent for plain templates
  renderer?: string
  // transformer block count
  blockCount?: number
  // stride between full-attention layers in hybrid SSM/DeltaNet architectures
  fullAttentionInterval?: number
  // KV head count (GQA), absent for some architectures in Ollama metadata
  kvHeadCount?: number
  // sum of positive per-layer KV heads when head_count_kv is an array
  totalKvHeads?: number
  // per-head key and value dimensions
  keyLength?: number
  valueLength?: number
  // weights the llama.cpp runner keeps in system RAM beside a discrete GPU;
  // set only for architectures whose placement was confirmed
  cpuWeightBytes?: number
  // runner Ollama loads the model with ('llamacpp' or 'mlx'); servers before
  // 0.40.24 do not report it
  runner?: string
  // present for hosted APIs, which skip local memory sizing; contextLength there
  // is already capped, so nativeContextTokens keeps the model's own limit
  hosted?: {
    effortLevels?: readonly HostedEffort[]
    maxOutputTokens: number
    nativeContextTokens?: number
  }
}

// reliability counters for model tool-call recovery, surfaced in /status,
// /telemetry, and evaluation reports
export interface ReliabilityStats
{
  repairedToolCalls: number
  nameRepairs: number
  stallNudges: number
  validationFailures: number
  // edits that landed via the whitespace-tolerant fallback
  editRepairs: number
  // times the agent paused on a detected doom loop
  doomLoopTrips: number
  // corrective reprompts when a call-shaped turn wouldn't parse
  reprompts: number
  // edits a self-check flagged as wrong or inconclusive
  verifyFlags: number
  // failed self-checks fed back to the model for a fix attempt
  verifyReprompts: number
}

export function makeReliabilityStats(
  overrides: Partial<ReliabilityStats> = {}
): ReliabilityStats
{
  return {
    repairedToolCalls: 0,
    nameRepairs: 0,
    stallNudges: 0,
    validationFailures: 0,
    editRepairs: 0,
    doomLoopTrips: 0,
    reprompts: 0,
    verifyFlags: 0,
    verifyReprompts: 0,
    ...overrides,
  }
}
