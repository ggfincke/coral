// src/ollama/client.ts
// streaming chat client for the Ollama REST API

import type { Dispatcher } from 'undici'
import type {
  ChatRequest,
  ChatResponse,
  EmbedResponse,
  Model,
  ModelInfo,
  ModelRequestMessage,
  OllamaTool,
  OllamaToolCall,
} from '../types/inference.js'
import {
  InferenceConnectionError,
  MALFORMED_TOOL_ARGUMENTS_KEY,
  PromptOverflowError,
} from '../types/inference.js'
import { DEFAULT_OLLAMA_HOST, normalizeOllamaHost } from './host.js'
import { OllamaApiError, OllamaModelIdentityError } from './errors.js'
import {
  parseOllamaCapabilities,
  parseOllamaThinkingMetadata,
  parseRunningModels,
  type OllamaShowMetadata,
  type OllamaThinkingMetadata,
  type RunningModel,
} from './metadata.js'
import { modelLookupKey, normalizedArtifactDigest } from './model-name.js'
import { ellipsize } from '../utils/ellipsize.js'
import { toErrorMessage } from '../utils/errors.js'
import { isPlainObject } from '../utils/guards.js'

const DEFAULT_KEEP_ALIVE = '10m'
const JSON_HEADERS = { 'Content-Type': 'application/json' } as const
const THINK_FALLBACK_STATUS = new Set([400, 404, 422])

// the per-layer lookup table loads into system RAM on these architectures.
// add one only after Ollama's load log shows it outside the GPU buffer
const CPU_TABLE_ARCHS = new Set(['qwen4exp'])
const CPU_TABLE_TENSOR = 'per_layer_token_embd.weight'

// bytes per element of the GGUF tensor types that table ships in, counting
// each block's scale bytes
const TENSOR_ELEMENT_BYTES: ReadonlyMap<string, number> = new Map([
  ['F16', 2],
  ['BF16', 2],
  ['Q8_0', 34 / 32],
  ['Q6_K', 210 / 256],
  ['Q5_0', 22 / 32],
  ['Q5_K', 176 / 256],
  ['Q4_0', 18 / 32],
  ['Q4_K', 144 / 256],
  ['IQ4_NL', 18 / 32],
])
type ThinkSupport = 'unknown' | 'supported' | 'unsupported'

export type { OllamaShowMetadata, OllamaThinkingMetadata, RunningModel }

export interface OllamaModelArtifact
{
  model: string
  digest: string
}

type ChatMessage = ChatRequest['messages'][number]

interface JsonRequestOptions
{
  body?: unknown
  signal?: AbortSignal
}

// a misbehaving host must not push megabytes of error text into messages
const MAX_ERROR_BODY_CHARS = 4_096

// one NDJSON record past this size means the host is not speaking Ollama's stream
const MAX_STREAM_LINE_CHARS = 16 * 1024 * 1024

const STREAM_ENDED_EARLY = 'Ollama chat stream ended before completion'

// both wordings Ollama's runners use for a prompt larger than the window
const PROMPT_OVERFLOW =
  /(?:request|input length) \((\d+) tokens\) exceeds the (?:available context size|context length) \((\d+)/

// Ollama's own refusal under shift: false, which names no sizes
const UNCOUNTED_PROMPT_OVERFLOW = /the prompt is longer than the context length/

function throwIfPromptOverflow(message: string): void
{
  const match = PROMPT_OVERFLOW.exec(message)
  if (match) throw new PromptOverflowError(Number(match[1]), Number(match[2]))
  if (UNCOUNTED_PROMPT_OVERFLOW.test(message)) throw new PromptOverflowError()
}

// a server w/o /api/show can still chat. any other failed lookup, incl. a 404
// naming the model, says nothing about the window, so none may be guessed
export function isMissingShowRoute(error: unknown): boolean
{
  return (
    error instanceof OllamaApiError &&
    error.status === 404 &&
    !/model/i.test(error.body)
  )
}

function throwApiError(status: number, body: string): never
{
  throwIfPromptOverflow(body)
  throw new OllamaApiError(status, ellipsize(body, MAX_ERROR_BODY_CHARS, '...'))
}

function throwLineTooLong(): never
{
  throw new Error(
    `Ollama chat stream sent a line longer than ${MAX_STREAM_LINE_CHARS} characters`
  )
}

function formatConnectionError(baseUrl: string, detail: string): string
{
  return `Cannot reach Ollama at ${baseUrl}: ${detail}`
}

// a full local prompt can take over 15 minutes before the first byte, so chat
// drops fetch's five-minute idle limits. aborts & TCP keepalive still end it.
// undici is pinned because fetch hands this dispatcher to Node's own copy
async function untimedDispatcher(): Promise<Dispatcher>
{
  const { getGlobalDispatcher } = await import('undici')
  // compose on the global one to keep its connection pool & proxy settings
  return getGlobalDispatcher().compose(
    (dispatch) => (options, handler) =>
      dispatch({ ...options, headersTimeout: 0, bodyTimeout: 0 }, handler)
  )
}

function wireToolCall(call: OllamaToolCall): OllamaToolCall
{
  const projected: OllamaToolCall = {
    function: {
      name: call.function.name,
      arguments: { ...call.function.arguments },
    },
  }

  if (call.type !== undefined) projected.type = call.type
  if (call.function.index !== undefined)
  {
    projected.function.index = call.function.index
  }
  return projected
}

// reconstruct the transport shape so persisted and UI-only fields cannot cross
// the final fetch boundary through a structural cast
function wireMessage(message: ChatMessage): ModelRequestMessage
{
  const projected: ModelRequestMessage = {
    role: message.role,
    content: message.content,
  }

  if (message.thinking !== undefined) projected.thinking = message.thinking
  if (message.tool_name !== undefined) projected.tool_name = message.tool_name
  if (message.tool_calls !== undefined)
  {
    projected.tool_calls = message.tool_calls.map(wireToolCall)
  }
  return projected
}

// merge the leading system run to satisfy Ollama's leading-message contract;
// later system text (undo warnings) stays in place as user text so it never
// rewrites the cached prompt prefix
function wireMessages(messages: ChatMessage[]): ModelRequestMessage[]
{
  const wired = messages.map(wireMessage)
  const leadingCount = wired.findIndex((message) => message.role !== 'system')
  const leading = leadingCount < 0 ? wired : wired.slice(0, leadingCount)
  const rest = leadingCount < 0 ? [] : wired.slice(leadingCount)

  const later = rest.flatMap((message): ModelRequestMessage[] =>
  {
    if (message.role !== 'system') return [message]
    return message.content.trim()
      ? [{ role: 'user', content: message.content }]
      : []
  })
  if (leading.length === 0) return later

  const systemContent = leading.map((message) => message.content).join('\n\n')
  return [{ role: 'system', content: systemContent }, ...later]
}

function wireTool(tool: OllamaTool): OllamaTool
{
  return {
    type: 'function',
    function: {
      name: tool.function.name,
      description: tool.function.description,
      parameters: tool.function.parameters,
    },
  }
}

// validate the wire container; malformed arguments become a tool error instead
// of aborting the turn
function streamToolCall(value: unknown): OllamaToolCall
{
  if (
    !isPlainObject(value) ||
    (value.type !== undefined && value.type !== 'function') ||
    !isPlainObject(value.function) ||
    typeof value.function.name !== 'string' ||
    (value.function.index !== undefined &&
      (typeof value.function.index !== 'number' ||
        !Number.isInteger(value.function.index) ||
        value.function.index < 0))
  )
  {
    throw new Error('Invalid Ollama chat stream tool call')
  }

  const rawArgs = value.function.arguments
  const args: Record<string, unknown> =
    rawArgs == null
      ? {}
      : isPlainObject(rawArgs)
        ? rawArgs
        : {
            [MALFORMED_TOOL_ARGUMENTS_KEY]: `Ollama sent malformed arguments for ${value.function.name}; the call was not run`,
          }

  return {
    type: 'function',
    function: {
      name: value.function.name,
      arguments: args,
      ...(value.function.index !== undefined
        ? { index: value.function.index }
        : {}),
    },
  }
}

// reject protocol failures before Agent consumes partial text or tool calls
function streamResponse(line: string): ChatResponse
{
  let value: unknown
  try
  {
    value = JSON.parse(line)
  }
  catch (cause)
  {
    throw new Error('Invalid Ollama chat stream JSON', { cause })
  }
  if (!isPlainObject(value))
  {
    throw new Error('Invalid Ollama chat stream response')
  }
  if (value.error !== undefined)
  {
    if (typeof value.error !== 'string')
    {
      throw new Error('Invalid Ollama chat stream error response')
    }
    throwIfPromptOverflow(value.error)
    throw new Error(`Ollama stream error: ${value.error || 'unknown error'}`)
  }
  if (typeof value.done !== 'boolean')
  {
    throw new Error('Invalid Ollama chat stream completion flag')
  }

  const message =
    value.message === undefined && value.done
      ? { role: 'assistant', content: '' }
      : value.message
  if (
    !isPlainObject(message) ||
    message.role !== 'assistant' ||
    (message.content !== undefined && typeof message.content !== 'string') ||
    (message.thinking !== undefined && typeof message.thinking !== 'string') ||
    (message.tool_calls !== undefined && !Array.isArray(message.tool_calls))
  )
  {
    throw new Error('Invalid Ollama chat stream message')
  }

  const response: ChatResponse = {
    message: {
      role: 'assistant',
      content: message.content ?? '',
      ...(message.thinking !== undefined ? { thinking: message.thinking } : {}),
      ...(message.tool_calls !== undefined
        ? { tool_calls: message.tool_calls.map(streamToolCall) }
        : {}),
    },
    done: value.done,
  }
  if (value.done_reason !== undefined)
  {
    if (typeof value.done_reason !== 'string')
    {
      throw new Error('Invalid Ollama chat stream done_reason')
    }
    response.done_reason = value.done_reason
  }
  for (const field of [
    'prompt_eval_count',
    'prompt_eval_duration',
    'eval_count',
    'eval_duration',
    'load_duration',
    'prompt_eval_cached_count',
  ] as const)
  {
    const metric = value[field]
    if (metric === undefined) continue
    if (typeof metric !== 'number' || !Number.isFinite(metric) || metric < 0)
    {
      throw new Error(`Invalid Ollama chat stream ${field}`)
    }
    // hosted clients already report cache hits under this name
    response[
      field === 'prompt_eval_cached_count' ? 'cached_prompt_count' : field
    ] = metric
  }
  return response
}

// read an exact numeric key from an Ollama model_info map
function numAt(info: Record<string, unknown>, key: string): number | undefined
{
  const val = info[key]
  return typeof val === 'number' ? val : undefined
}

// sum non-negative per-layer counts when a GGUF array has at least one active layer
function sumPositiveArray(
  info: Record<string, unknown>,
  key: string
): number | undefined
{
  const val = info[key]
  if (!Array.isArray(val) || val.length === 0) return undefined

  let sum = 0
  for (const entry of val)
  {
    if (typeof entry !== 'number' || !Number.isFinite(entry) || entry < 0)
    {
      return undefined
    }
    sum += entry
  }
  return Number.isFinite(sum) && sum > 0 ? sum : undefined
}

// read a positive scalar or the first positive entry of a per-layer GGUF array
function firstPositiveAt(
  info: Record<string, unknown>,
  key: string
): number | undefined
{
  const scalar = numAt(info, key)
  if (scalar !== undefined)
  {
    return Number.isFinite(scalar) && scalar > 0 ? scalar : undefined
  }

  const val = info[key]
  if (!Array.isArray(val)) return undefined
  for (const entry of val)
  {
    if (typeof entry === 'number' && Number.isFinite(entry) && entry > 0)
    {
      return entry
    }
  }
  return undefined
}

// fall back to a context_length key while skipping training-time caps
function scanContextLength(info: Record<string, unknown>): number
{
  for (const [key, val] of Object.entries(info))
  {
    if (
      key.endsWith('.context_length') &&
      !key.includes('original') &&
      typeof val === 'number'
    )
    {
      return val
    }
  }
  return 0
}

// * Ollama REST API client
export class OllamaClient
{
  private baseUrl: string
  private lastModel: string | null = null
  private thinkSupportByModel = new Map<string, ThinkSupport>()
  private readonly thinkingDigests = new Map<string, string>()

  constructor(baseUrl = DEFAULT_OLLAMA_HOST)
  {
    this.baseUrl = normalizeOllamaHost(baseUrl)
  }

  // identify whether the server rejected the think field specifically
  private shouldRetryWithoutThink(status: number, errorText: string): boolean
  {
    if (!THINK_FALLBACK_STATUS.has(status)) return false

    const normalized = errorText.toLowerCase()
    // retry only when the error clearly references the think field
    return normalized.includes('think') || normalized.includes('unknown field')
  }

  // build a /api/chat payload and optionally omit think
  private buildChatBody(
    request: ChatRequest,
    includeThink: boolean
  ): Record<string, unknown>
  {
    // ! never add `format` to tool-bearing requests because Ollama drops tool_calls
    // place num_ctx under options because the top-level field is only a convenience
    const body: Record<string, unknown> = {
      model: request.model,
      messages: wireMessages(request.messages),
      keep_alive: request.keep_alive ?? DEFAULT_KEEP_ALIVE,
      stream: true,
    }

    if (request.tools !== undefined)
    {
      body.tools = request.tools.map(wireTool)
    }
    // otherwise Ollama cuts the prompt, or shifts the system prompt & tools out
    // mid-reply, and reports the shortened prompt as its size
    if (request.strictContext)
    {
      body.truncate = false
      body.shift = false
    }
    if (includeThink && request.think !== undefined)
    {
      body.think = request.think
    }

    const options: Record<string, number> = {}
    if (typeof request.num_ctx === 'number' && request.num_ctx > 0)
    {
      options.num_ctx = request.num_ctx
    }
    if (typeof request.num_predict === 'number' && request.num_predict > 0)
    {
      options.num_predict = request.num_predict
    }
    if (typeof request.seed === 'number' && Number.isInteger(request.seed))
    {
      options.seed = request.seed
    }
    if (typeof request.temperature === 'number' && request.temperature >= 0)
    {
      options.temperature = request.temperature
    }
    if (Object.keys(options).length > 0) body.options = options

    return body
  }

  // read cached think capability for one model
  private getThinkSupport(model: string): ThinkSupport
  {
    return this.thinkSupportByModel.get(model) ?? 'unknown'
  }

  // cache think capability for one model
  private setThinkSupport(model: string, support: ThinkSupport): void
  {
    this.thinkSupportByModel.set(model, support)
  }

  // post a chat body and translate dropped-socket failures into an actionable error
  private async chatFetch(
    body: Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<Response>
  {
    const dispatcher = await untimedDispatcher()
    try
    {
      const init = {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify(body),
        signal,
        dispatcher,
      }
      return await fetch(`${this.baseUrl}/api/chat`, init)
    }
    catch (err)
    {
      if (signal?.aborted) throw err
      const detail = toErrorMessage(err)
      throw new InferenceConnectionError(
        `${formatConnectionError(this.baseUrl, detail)} - the server may be down, or ` +
          `the request may have exceeded the model's context or memory`,
        { cause: err }
      )
    }
  }

  // fetch a non-streaming JSON endpoint with shared error handling
  private async jsonRequest<T>(
    path: string,
    options: JsonRequestOptions = {}
  ): Promise<T>
  {
    const init: RequestInit = {
      method: options.body === undefined ? 'GET' : 'POST',
      headers: JSON_HEADERS,
      signal: options.signal,
    }

    if (options.body !== undefined)
    {
      init.body = JSON.stringify(options.body)
    }

    let res: Response
    try
    {
      res = await fetch(`${this.baseUrl}${path}`, init)
    }
    catch (err)
    {
      if (options.signal?.aborted) throw err
      throw new InferenceConnectionError(
        formatConnectionError(this.baseUrl, toErrorMessage(err)),
        { cause: err }
      )
    }

    if (!res.ok) throwApiError(res.status, await res.text())
    return (await res.json()) as T
  }

  // open a chat stream and fall back when think is unsupported
  private async postChat(
    request: ChatRequest,
    signal?: AbortSignal
  ): Promise<Response>
  {
    const thinkSupport = this.getThinkSupport(request.model)
    const includeThink =
      request.think !== undefined && thinkSupport !== 'unsupported'
    const initial = await this.chatFetch(
      this.buildChatBody(request, includeThink),
      signal
    )

    if (initial.ok)
    {
      if (includeThink)
      {
        this.setThinkSupport(request.model, 'supported')
      }
      return initial
    }

    if (!includeThink)
    {
      throwApiError(initial.status, await initial.text())
    }

    const initialError = await initial.text()
    if (!this.shouldRetryWithoutThink(initial.status, initialError))
    {
      throwApiError(initial.status, initialError)
    }

    this.setThinkSupport(request.model, 'unsupported')

    const retry = await this.chatFetch(
      this.buildChatBody(request, false),
      signal
    )

    if (!retry.ok)
    {
      throwApiError(retry.status, await retry.text())
    }

    return retry
  }

  // remember the active model for explicit eviction callers
  startKeepAlive(model: string): void
  {
    this.lastModel = model
  }

  // explicitly evict a model from the shared Ollama host
  async evictModel(model = this.lastModel): Promise<void>
  {
    if (!model) return

    try
    {
      await fetch(`${this.baseUrl}/api/chat`, {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({
          model,
          messages: [],
          keep_alive: 0,
          stream: false,
          options: { num_predict: 0 },
        }),
      })
    }
    catch
    {
      // ignore best-effort eviction failures
    }
    finally
    {
      if (this.lastModel === model)
      {
        this.lastModel = null
      }
    }
  }

  // fetch model details plus /api/show capabilities and thinking metadata
  async showModelMetadata(
    model: string,
    signal?: AbortSignal
  ): Promise<OllamaShowMetadata>
  {
    const data = await this.jsonRequest<{
      model_info?: Record<string, unknown>
      parameters?: string
      details?: { runner?: unknown }
      renderer?: string
      capabilities?: unknown
      thinking?: unknown
    }>('/api/show', { body: { model }, signal })

    const info = data.model_info ?? {}
    const arch =
      typeof info['general.architecture'] === 'string'
        ? (info['general.architecture'] as string)
        : undefined

    // prefer the architecture-specific value so training-time caps are ignored
    let contextLength = (arch && numAt(info, `${arch}.context_length`)) || 0
    if (contextLength === 0)
    {
      contextLength = scanContextLength(info)
    }

    // fall back to the parameters string when metadata omits the value
    if (contextLength === 0 && data.parameters)
    {
      const match = data.parameters.match(/num_ctx\s+(\d+)/)
      if (match)
      {
        contextLength = parseInt(match[1]!, 10)
      }
    }

    const kvHeadCount = arch
      ? numAt(info, `${arch}.attention.head_count_kv`)
      : undefined
    const totalKvHeads =
      arch && kvHeadCount === undefined
        ? sumPositiveArray(info, `${arch}.attention.head_count_kv`)
        : undefined
    const rawInterval = arch
      ? numAt(info, `${arch}.full_attention_interval`)
      : undefined
    const fullAttentionInterval =
      rawInterval !== undefined &&
      Number.isInteger(rawInterval) &&
      rawInterval > 1
        ? rawInterval
        : undefined

    // derive head dimension from embedding_length / head_count when key/value
    // lengths are omitted in GGUF metadata
    const embeddingLength = arch
      ? numAt(info, `${arch}.embedding_length`)
      : undefined
    const headCount = arch
      ? firstPositiveAt(info, `${arch}.attention.head_count`)
      : undefined
    const fallbackHeadDim =
      embeddingLength !== undefined &&
      Number.isFinite(embeddingLength) &&
      headCount !== undefined &&
      embeddingLength >= headCount
        ? Math.floor(embeddingLength / headCount)
        : undefined
    const keyLength =
      (arch
        ? firstPositiveAt(info, `${arch}.attention.key_length`)
        : undefined) ?? fallbackHeadDim
    const valueLength =
      (arch
        ? firstPositiveAt(info, `${arch}.attention.value_length`)
        : undefined) ?? fallbackHeadDim

    const capabilities = parseOllamaCapabilities(data.capabilities)
    const thinking = parseOllamaThinkingMetadata(data.thinking)

    return {
      info: {
        contextLength,
        architecture: arch,
        renderer: data.renderer,
        blockCount: arch ? numAt(info, `${arch}.block_count`) : undefined,
        fullAttentionInterval,
        kvHeadCount,
        totalKvHeads,
        keyLength,
        valueLength,
        cpuWeightBytes: await this.cpuTableBytes(model, arch, info, signal),
        runner:
          typeof data.details?.runner === 'string' && data.details.runner
            ? data.details.runner
            : undefined,
      },
      ...(capabilities ? { capabilities } : {}),
      ...(thinking ? { thinking } : {}),
    }
  }

  // fetch model details such as context window and KV dimensions
  async showModel(model: string, signal?: AbortSignal): Promise<ModelInfo>
  {
    const { info, thinking } = await this.showModelMetadata(model, signal)
    return thinking ? { ...info, thinkingValues: thinking.values } : info
  }

  // size the lookup table llama.cpp leaves in system RAM. tensor sizes need the
  // verbose listing (about 8 MB), so ask only for a model known to have one
  private async cpuTableBytes(
    model: string,
    arch: string | undefined,
    info: Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<number | undefined>
  {
    if (!arch || !CPU_TABLE_ARCHS.has(arch)) return undefined
    if (!numAt(info, `${arch}.embedding_length_per_layer_input`))
      return undefined
    try
    {
      const { tensors } = await this.jsonRequest<{
        tensors?: { name?: string; type?: string; shape?: number[] }[]
      }>('/api/show', { body: { model, verbose: true }, signal })
      const table = tensors?.find((tensor) => tensor.name === CPU_TABLE_TENSOR)
      const elementBytes = TENSOR_ELEMENT_BYTES.get(table?.type ?? '')
      if (!table?.shape?.length || elementBytes === undefined) return undefined
      const bytes =
        table.shape.reduce((total, size) => total * size, 1) * elementBytes
      return Number.isFinite(bytes) && bytes > 0 ? bytes : undefined
    }
    catch (err)
    {
      if (signal?.aborted) throw err
      // the plain download size is a safe estimate without this detail
      return undefined
    }
  }

  // fetch available models from the Ollama instance
  async listModels(signal?: AbortSignal): Promise<Model[]>
  {
    const data = await this.jsonRequest<{ models: Model[] }>('/api/tags', {
      signal,
    })
    if (!data || !Array.isArray(data.models))
    {
      throw new OllamaModelIdentityError(
        'invalid_response',
        'Ollama /api/tags response did not include a models array'
      )
    }
    for (const model of data.models)
    {
      if (!model.digest) continue
      if (this.thinkingDigests.get(model.name) !== model.digest)
        this.thinkSupportByModel.delete(model.name)
      this.thinkingDigests.set(model.name, model.digest)
    }
    return data.models
  }

  // list what the server has loaded right now
  async listRunning(signal?: AbortSignal): Promise<RunningModel[]>
  {
    const data = await this.jsonRequest<unknown>('/api/ps', { signal })
    return parseRunningModels(data)
  }

  // resolve a display label to Ollama's immutable local manifest digest
  async resolveModelArtifact(
    model: string,
    signal?: AbortSignal
  ): Promise<OllamaModelArtifact>
  {
    const requestedKey = modelLookupKey(model)
    const matches = (await this.listModels(signal)).filter((candidate) =>
    {
      if (!candidate || typeof candidate !== 'object') return false
      const names = [candidate.name, candidate.model].filter(
        (name): name is string => typeof name === 'string' && name.length > 0
      )
      return names.some((name) => modelLookupKey(name) === requestedKey)
    })

    if (matches.length === 0)
    {
      throw new OllamaModelIdentityError(
        'missing',
        `Embedding model "${model}" is not listed by Ollama at ${this.baseUrl}; pull it or configure an installed embedding model`
      )
    }

    if (matches.length > 1)
    {
      throw new OllamaModelIdentityError(
        'ambiguous',
        `Embedding model "${model}" matches multiple Ollama /api/tags entries; configure one exact listed model name`
      )
    }

    const match = matches[0]!
    const digest = normalizedArtifactDigest(match.digest)
    if (!digest)
    {
      throw new OllamaModelIdentityError(
        'invalid_digest',
        `Embedding model "${model}" has no valid immutable SHA-256 digest in Ollama /api/tags; upgrade Ollama before using persistent semantic retrieval`
      )
    }

    const canonicalModel =
      (typeof match.model === 'string' && match.model.trim()) ||
      (typeof match.name === 'string' && match.name.trim())
    if (!canonicalModel)
    {
      throw new OllamaModelIdentityError(
        'invalid_response',
        `Embedding model "${model}" has no valid name in Ollama /api/tags`
      )
    }

    return {
      model: canonicalModel,
      digest,
    }
  }

  // generate embeddings through Ollama's /api/embed endpoint
  async embed(
    model: string,
    input: string[],
    signal?: AbortSignal
  ): Promise<number[][]>
  {
    if (input.length === 0) return []

    const data = await this.jsonRequest<EmbedResponse>('/api/embed', {
      body: {
        model,
        input,
        keep_alive: DEFAULT_KEEP_ALIVE,
      },
      signal,
    })

    if (!Array.isArray(data.embeddings))
    {
      throw new Error('Ollama embed response did not include embeddings')
    }

    if (data.embeddings.length !== input.length)
    {
      throw new Error(
        `Ollama embed response count mismatch: expected ${input.length}, got ${data.embeddings.length}`
      )
    }

    for (const embedding of data.embeddings)
    {
      if (
        !Array.isArray(embedding) ||
        embedding.length === 0 ||
        embedding.some(
          (value) => typeof value !== 'number' || !Number.isFinite(value)
        )
      )
      {
        throw new Error('Ollama embed response included an invalid embedding')
      }
    }

    return data.embeddings
  }

  // stream chat completions via NDJSON
  async *chatStream(
    request: ChatRequest,
    signal?: AbortSignal
  ): AsyncGenerator<ChatResponse>
  {
    const res = await this.postChat(request, signal)
    const omitted =
      request.think !== undefined &&
      this.getThinkSupport(request.model) === 'unsupported'
    if (!res.body) throw new Error('No response body')

    const reader = res.body.getReader()
    const decoder = new TextDecoder()
    // pieces of the unfinished line, joined once when its newline arrives
    const pending: string[] = []
    let pendingChars = 0

    try
    {
      while (true)
      {
        if (signal?.aborted)
        {
          break
        }

        const { done, value } = await reader.read().catch((err: unknown) =>
        {
          if (signal?.aborted) throw err
          throw new InferenceConnectionError(
            `${STREAM_ENDED_EARLY}: ${toErrorMessage(err)}`,
            { cause: err }
          )
        })
        if (done) break

        const lines = decoder.decode(value, { stream: true }).split('\n')
        const tail = lines.pop() ?? ''
        if (lines.length > 0 && pending.length > 0)
        {
          if (pendingChars + lines[0].length > MAX_STREAM_LINE_CHARS)
          {
            throwLineTooLong()
          }
          lines[0] = pending.join('') + lines[0]
          pending.length = 0
          pendingChars = 0
        }
        if (tail)
        {
          pending.push(tail)
          pendingChars += tail.length
        }

        for (const line of lines)
        {
          if (signal?.aborted) return
          if (line.trim())
          {
            const chunk = streamResponse(line)
            yield omitted && chunk.done
              ? { ...chunk, thinkingOmitted: true }
              : chunk
            if (chunk.done) return
          }
        }

        if (pendingChars > MAX_STREAM_LINE_CHARS) throwLineTooLong()
      }

      if (!signal?.aborted)
      {
        const final = pending.join('') + decoder.decode()
        if (final.trim())
        {
          const chunk = streamResponse(final)
          yield omitted && chunk.done
            ? { ...chunk, thinkingOmitted: true }
            : chunk
          if (chunk.done) return
        }
        if (!signal?.aborted)
        {
          throw new InferenceConnectionError(STREAM_ENDED_EARLY)
        }
      }
    }
    finally
    {
      // cleanup must not replace the stream's diagnostic or cancellation outcome
      await reader.cancel().catch(() =>
      {})
      reader.releaseLock()
    }
  }
}
