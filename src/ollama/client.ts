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
  ThinkingMode,
} from '../types/inference.js'
import {
  InferenceConnectionError,
  MALFORMED_TOOL_ARGUMENTS_KEY,
  PromptOverflowError,
} from '../types/inference.js'
import {
  DEFAULT_OLLAMA_HOST,
  isLoopbackOllamaHost,
  normalizeOllamaHost,
} from './host.js'
import { OllamaApiError, OllamaModelIdentityError } from './errors.js'
import {
  parseOllamaCapabilities,
  parseOllamaThinkingMetadata,
  parseRunningModels,
  type OllamaShowMetadata,
  type OllamaThinkingMetadata,
  type RunningModel,
} from './metadata.js'
import {
  matchesModelName,
  modelLookupKey,
  normalizedArtifactDigest,
} from './model-name.js'
import { ellipsize } from '../utils/ellipsize.js'
import { toErrorMessage } from '../utils/errors.js'
import { isPlainObject, positiveInteger } from '../utils/guards.js'
import { raceAbort } from '../utils/abort.js'
import {
  htmlErrorSummary,
  htmlTitle,
  isHtmlBody,
  isTlsErrorCode,
  isTransientConnectionError,
  transportCause,
} from '../utils/transport-errors.js'
import { sanitizeUntrustedLine } from '../utils/untrusted-text.js'

const DEFAULT_KEEP_ALIVE = '10m'
const JSON_HEADERS = { 'Content-Type': 'application/json' } as const
const THINK_FALLBACK_STATUS = new Set([400, 404, 422])
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])
const INTERRUPTED_TOOL_RESULT = 'Error: Tool call interrupted'
// pre-connect errors prove the request never reached the model runner
const PRE_CONNECT_ERROR_CODES = new Set([
  'EADDRNOTAVAIL',
  'EAI_AGAIN',
  'ECONNREFUSED',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENOTFOUND',
  'UND_ERR_CONNECT_TIMEOUT',
])
const MAX_LOCATION_CHARS = 256
const ERROR_BODY_TIMEOUT_MS = 1_500
const DONE_DRAIN_TIMEOUT_MS = 100
// bounded retry delays for transient chat connection drops before byte 1
const CHAT_RETRY_DELAYS_MS = [500, 1_500] as const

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
type ThinkRejectionKind = 'field' | 'value'

class ThinkRejection extends Error
{
  constructor(readonly kind: ThinkRejectionKind)
  {
    super('Ollama rejected think')
  }
}

interface ChatAttempt
{
  includeThink: boolean
  retryIndex: number
}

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
  untimed?: boolean
}

interface OpenedChatStream
{
  reader: ReadableStreamDefaultReader<Uint8Array>
  firstChunk: Uint8Array | null
}

// a misbehaving host must not push megabytes of error text into messages
const MAX_ERROR_BODY_CHARS = 4_096

// one NDJSON record past this size means the host is not speaking Ollama's stream
const MAX_STREAM_LINE_CHARS = 16 * 1024 * 1024

const STREAM_ENDED_EARLY = 'Ollama chat stream ended before completion'

// the wordings Ollama's runners use for a prompt larger than the window
const PROMPT_OVERFLOW =
  /(?:request|input length) \((\d+) tokens\) exceeds the (?:available context size|(?:model's maximum )?context length) \((\d+)/

// Ollama's own refusal under shift: false, which names no sizes
const UNCOUNTED_PROMPT_OVERFLOW = /the prompt is longer than the context length/

// only a specific field or value error justifies replaying a request. a
// model name containing "think", an unrelated unknown field or an error
// envelope echoing the request must never trigger fallback
function checkThinkRejection(raw: string): void
{
  let message = raw.trim()
  if (message.startsWith('{'))
  {
    try
    {
      const parsed: unknown = JSON.parse(message)
      if (!isPlainObject(parsed) || typeof parsed.error !== 'string') return
      message = parsed.error
    }
    catch
    {
      return
    }
  }
  throwIfPromptOverflow(message)
  const error = message.slice(0, MAX_ERROR_BODY_CHARS).replace(/["']/g, '')
  if (
    /\b(?:invalid|unknown|unsupported|unrecognized) (?:[\w.-]+ )?think(?:ing)? (?:level|value|mode|type|option)\b/i.test(
      error
    ) ||
    /\bthink(?:ing)? (?:level|value|mode|type|option)\b.{0,80}\b(?:invalid|unsupported|not supported|must be|expected|not allowed)\b/i.test(
      error
    ) ||
    /\b(?:invalid|unsupported) (?:value|type)\b.{0,60}\bfor (?:field )?think\b/i.test(
      error
    ) ||
    /\bcannot (?:unmarshal\b.{0,90}\bfield (?:ChatRequest\.)?think\b|validate thinking level\b)/i.test(
      error
    ) ||
    /\bthink(?:ing)? (?:must be|only accepts|only supports|expects)\b/i.test(
      error
    )
  )
    throw new ThinkRejection('value')
  if (
    /\b(?:unknown|unrecognized|unsupported|unexpected) (?:field|parameter|key):? think(?=$|[\s.,:])/i.test(
      error
    ) ||
    /\b(?:does not|doesnt) support thinking(?: mode)?(?:$|[.,!])/i.test(
      error.trim()
    ) ||
    /^(?:think(?:ing)?(?: field| parameter| mode)?) (?:is )?(?:unsupported|not supported)\b/i.test(
      error.trim()
    )
  )
    throw new ThinkRejection('field')
}

function throwIfPromptOverflow(message: string): void
{
  const match = PROMPT_OVERFLOW.exec(message)
  if (match)
  {
    const promptTokens = positiveInteger(Number(match[1]))
    const contextTokens = positiveInteger(Number(match[2]))
    if (promptTokens !== undefined && contextTokens !== undefined)
    {
      throw new PromptOverflowError(promptTokens, contextTokens)
    }
  }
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

function throwApiError(
  status: number,
  body: string,
  contentType?: string | null
): never
{
  throwIfPromptOverflow(body)
  if (isHtmlBody(body, contentType))
    throw new OllamaApiError(status, htmlErrorSummary(body, status))
  throw new OllamaApiError(status, ellipsize(body, MAX_ERROR_BODY_CHARS, '...'))
}

async function throwIfRedirect(baseUrl: string, res: Response): Promise<void>
{
  if (!REDIRECT_STATUSES.has(res.status)) return
  await res.body?.cancel().catch(() =>
  {})
  const rawLocation = res.headers.get('location')
  const location = rawLocation
    ? ellipsize(sanitizeUntrustedLine(rawLocation), MAX_LOCATION_CHARS, '...')
    : ''
  // a host is the part before the API path
  const host =
    rawLocation && URL.canParse(rawLocation, baseUrl)
      ? /^(.+?)\/api\//.exec(new URL(rawLocation, baseUrl).href)?.[1]
      : undefined
  const advice = host ? `set --host to ${host}` : 'check --host'
  const detail = location
    ? `redirected (${res.status}) to ${location}; ${advice}`
    : `redirected (${res.status}) without a Location header; ${advice}`
  throw new InferenceConnectionError(`Ollama at ${baseUrl} ${detail}`)
}

// read error bodies with size and time bounds so a stalled or huge error
// response cannot hang or exhaust memory
async function readErrorBody(
  res: Response,
  signal?: AbortSignal
): Promise<string>
{
  if (!res.body) return ''
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), ERROR_BODY_TIMEOUT_MS)
  const stop = signal
    ? AbortSignal.any([signal, controller.signal])
    : controller.signal
  const chunks: string[] = []
  let chars = 0
  let truncated = false

  try
  {
    while (chars <= MAX_ERROR_BODY_CHARS)
    {
      if (stop.aborted) break
      const read = reader.read()
      read.catch(() => undefined)
      const { done, value } = await raceAbort(read, stop)
      if (done) break
      const maxBytes = (MAX_ERROR_BODY_CHARS + 1 - chars) * 4
      const slice =
        value.byteLength > maxBytes ? value.subarray(0, maxBytes) : value
      const piece = decoder.decode(slice, { stream: true })
      if (chars + piece.length > MAX_ERROR_BODY_CHARS)
      {
        chunks.push(piece.slice(0, MAX_ERROR_BODY_CHARS + 1 - chars))
        chars = MAX_ERROR_BODY_CHARS + 1
        truncated = true
        break
      }
      chunks.push(piece)
      chars += piece.length
    }
    if (signal?.aborted)
    {
      throw signal.reason ?? new DOMException('Aborted', 'AbortError')
    }
    if (!truncated && !stop.aborted)
    {
      const tail = decoder.decode()
      if (tail) chunks.push(tail)
    }
  }
  catch (err)
  {
    if (signal?.aborted) throw signal.reason ?? err
  }
  finally
  {
    clearTimeout(timer)
    await reader.cancel().catch(() =>
    {})
    reader.releaseLock()
  }
  return chunks.join('')
}

function connectionErrorDetail(err: unknown): string
{
  const base = toErrorMessage(err)
  const { detail } = transportCause(err)
  if (!detail || base.includes(detail)) return base
  return `${base} (${detail})`
}

function isPreConnectFailure(err: unknown): boolean
{
  const { code, detail } = transportCause(err)
  if (code && (PRE_CONNECT_ERROR_CODES.has(code) || isTlsErrorCode(code)))
    return true
  return detail === 'bad port'
}

// let a finished HTTP stream reach EOF briefly so undici reuses the socket
async function drainStreamEnd(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  signal?: AbortSignal
): Promise<boolean>
{
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), DONE_DRAIN_TIMEOUT_MS)
  const stop = signal
    ? AbortSignal.any([signal, controller.signal])
    : controller.signal
  try
  {
    const read = reader.read()
    read.catch(() => undefined)
    const { done } = await raceAbort(read, stop)
    return done
  }
  catch
  {
    return false
  }
  finally
  {
    clearTimeout(timer)
  }
}

// tell a chat that its model is not pulled. embedding callers add a hint of
// their own, & a pull run here does not reach a remote host
function withModelHint(error: unknown, model: string, host: string): unknown
{
  if (
    !(error instanceof OllamaApiError) ||
    error.status !== 404 ||
    isMissingShowRoute(error) ||
    !isLoopbackOllamaHost(host)
  )
    return error
  return new OllamaApiError(
    error.status,
    error.body,
    `Pull the model with: ollama pull ${model}`
  )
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

function midStreamConnectionError(
  baseUrl: string,
  err: unknown
): InferenceConnectionError
{
  const { detail } = transportCause(err)
  const base = toErrorMessage(err)
  const cause =
    base === 'terminated' && detail ? detail : connectionErrorDetail(err)
  return new InferenceConnectionError(
    `${formatConnectionError(baseUrl, `connection closed mid-stream (${cause})`)} - the server may be down, or ` +
      `the request may have exceeded the model's context or memory`,
    { cause: err }
  )
}

// sleep for a retry backoff while letting an abort signal end the wait immediately
function waitForRetry(ms: number, signal?: AbortSignal): Promise<void>
{
  if (signal?.aborted)
  {
    return Promise.reject(
      signal.reason ?? new DOMException('Aborted', 'AbortError')
    )
  }

  return new Promise<void>((resolve, reject) =>
  {
    const onAbort = () =>
    {
      clearTimeout(timer)
      reject(signal?.reason ?? new DOMException('Aborted', 'AbortError'))
    }
    const timer = setTimeout(() =>
    {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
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

function orphanToolResultText(
  toolName: string | undefined,
  content: string
): string
{
  return `Tool result (${toolName ?? 'unknown'}):\n${content}`
}

// merge the leading system run to satisfy Ollama's leading-message contract;
// later system text waits until pending tool results land, interrupted rounds
// close cleanly, and orphan tool results travel as user text
function wireMessages(messages: ChatMessage[]): ModelRequestMessage[]
{
  const wired = messages.map(wireMessage)
  const leadingCount = wired.findIndex((message) => message.role !== 'system')
  const leading = leadingCount < 0 ? wired : wired.slice(0, leadingCount)
  const rest = leadingCount < 0 ? [] : wired.slice(leadingCount)

  const out: ModelRequestMessage[] =
    leading.length > 0
      ? [
          {
            role: 'system',
            content: leading.map((message) => message.content).join('\n\n'),
          },
        ]
      : []

  let pendingTools: string[] = []
  const deferredSystems: string[] = []
  const flushDeferred = () =>
  {
    for (const content of deferredSystems) out.push({ role: 'user', content })
    deferredSystems.length = 0
  }
  const closePending = () =>
  {
    for (const toolName of pendingTools)
    {
      out.push({
        role: 'tool',
        tool_name: toolName,
        content: INTERRUPTED_TOOL_RESULT,
      })
    }
    pendingTools = []
    flushDeferred()
  }

  for (const message of rest)
  {
    if (message.role === 'system')
    {
      if (!message.content.trim()) continue
      if (pendingTools.length > 0) deferredSystems.push(message.content)
      else out.push({ role: 'user', content: message.content })
      continue
    }
    if (message.role === 'tool')
    {
      if (pendingTools.shift() === undefined)
      {
        out.push({
          role: 'user',
          content: orphanToolResultText(
            message.tool_name,
            message.content || '(no output)'
          ),
        })
        continue
      }
      out.push(message)
      if (pendingTools.length === 0) flushDeferred()
      continue
    }
    closePending()
    out.push(message)
    if (message.role === 'assistant' && message.tool_calls?.length)
    {
      pendingTools = message.tool_calls.map((call) => call.function.name)
    }
  }
  closePending()
  return out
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
function streamResponse(
  line: string,
  baseUrl: string,
  checkThink: boolean
): ChatResponse
{
  let value: unknown
  try
  {
    value = JSON.parse(line)
  }
  catch (cause)
  {
    if (isHtmlBody(line))
    {
      const title = htmlTitle(line)
      const label = title ? `HTML (${title})` : 'HTML'
      throw new Error(
        `Ollama at ${baseUrl} returned ${label} instead of a chat stream; check --host`,
        { cause }
      )
    }
    throw new Error(`Invalid Ollama chat stream JSON from ${baseUrl}`, {
      cause,
    })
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
    if (checkThink) checkThinkRejection(value.error)
    throw new Error(
      `Ollama stream error: ${
        value.error
          ? ellipsize(value.error, MAX_ERROR_BODY_CHARS, '...')
          : 'unknown error'
      }`
    )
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

// read a positive integer count from an Ollama model_info map
function positiveAt(
  info: Record<string, unknown>,
  key: string
): number | undefined
{
  return positiveInteger(info[key])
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
    if (
      typeof entry !== 'number' ||
      !Number.isFinite(entry) ||
      !Number.isInteger(entry) ||
      entry < 0
    )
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
  const val = info[key]
  return Array.isArray(val)
    ? val.map(positiveInteger).find((entry) => entry !== undefined)
    : positiveInteger(val)
}

// read a positive scalar or the max positive entry of a per-layer GGUF array
function maxPositiveAt(
  info: Record<string, unknown>,
  key: string
): number | undefined
{
  const scalar = positiveAt(info, key)
  if (scalar !== undefined) return scalar

  const val = info[key]
  if (!Array.isArray(val) || val.length === 0) return undefined
  let max = 0
  for (const entry of val)
  {
    if (
      typeof entry !== 'number' ||
      !Number.isFinite(entry) ||
      !Number.isInteger(entry) ||
      entry < 0
    )
    {
      return undefined
    }
    if (entry > max) max = entry
  }
  return max > 0 ? max : undefined
}

// fall back to a context_length key while skipping training-time caps
function scanContextLength(info: Record<string, unknown>): number
{
  for (const [key, val] of Object.entries(info))
  {
    if (key.endsWith('.context_length') && !key.includes('original'))
    {
      const length = positiveInteger(val)
      if (length !== undefined) return length
    }
  }
  return 0
}

// * Ollama REST API client
export class OllamaClient
{
  private baseUrl: string
  private readonly defaultKeepAlive?: string | number
  private lastModel: string | null = null
  private readonly thinkRejectionsByModel = new Map<
    string,
    Set<ThinkingMode> | 'field'
  >()
  private readonly thinkingDigests = new Map<string, string>()

  constructor(baseUrl = DEFAULT_OLLAMA_HOST, keepAlive?: string | number)
  {
    this.baseUrl = normalizeOllamaHost(baseUrl)
    this.defaultKeepAlive = keepAlive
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
      keep_alive:
        request.keep_alive ?? this.defaultKeepAlive ?? DEFAULT_KEEP_ALIVE,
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

  // clear cached think rejections whenever an observed model digest changes
  private observeModelDigest(model: string, rawDigest: unknown): void
  {
    if (typeof rawDigest !== 'string' || !rawDigest.trim()) return
    const digest = normalizedArtifactDigest(rawDigest) ?? rawDigest.trim()
    const key = modelLookupKey(model)
    if (this.thinkingDigests.get(key) !== digest)
    {
      this.thinkRejectionsByModel.delete(key)
    }
    this.thinkingDigests.set(key, digest)
  }

  // post a chat body and translate dropped-socket failures into an actionable error
  private async chatFetch(
    body: Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<Response>
  {
    const dispatcher = await untimedDispatcher()
    let res: Response
    try
    {
      const init = {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify(body),
        signal,
        redirect: 'manual' as const,
        dispatcher,
      }
      res = await fetch(`${this.baseUrl}/api/chat`, init)
    }
    catch (err)
    {
      if (signal?.aborted) throw err
      const detail = connectionErrorDetail(err)
      const message = isPreConnectFailure(err)
        ? formatConnectionError(this.baseUrl, detail)
        : `${formatConnectionError(this.baseUrl, detail)} - the server may be down, or ` +
          `the request may have exceeded the model's context or memory`
      throw new InferenceConnectionError(message, { cause: err })
    }
    await throwIfRedirect(this.baseUrl, res)
    return res
  }

  // fetch a non-streaming JSON endpoint with shared error handling
  private async jsonRequest<T>(
    path: string,
    options: JsonRequestOptions = {}
  ): Promise<T>
  {
    const init: RequestInit & { dispatcher?: Dispatcher } = {
      method: options.body === undefined ? 'GET' : 'POST',
      headers: JSON_HEADERS,
      signal: options.signal,
      redirect: 'manual',
    }

    if (options.body !== undefined)
    {
      init.body = JSON.stringify(options.body)
    }
    if (options.untimed)
    {
      init.dispatcher = await untimedDispatcher()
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
        formatConnectionError(this.baseUrl, connectionErrorDetail(err)),
        { cause: err }
      )
    }

    await throwIfRedirect(this.baseUrl, res)
    if (!res.ok)
    {
      throwApiError(
        res.status,
        await readErrorBody(res, options.signal),
        res.headers.get('content-type')
      )
    }

    let text: string
    try
    {
      text = await res.text()
    }
    catch (err)
    {
      if (options.signal?.aborted) throw err
      throw new InferenceConnectionError(
        formatConnectionError(this.baseUrl, connectionErrorDetail(err)),
        { cause: err }
      )
    }

    try
    {
      return JSON.parse(text) as T
    }
    catch (cause)
    {
      if (isHtmlBody(text, res.headers.get('content-type')))
      {
        const title = htmlTitle(text)
        const label = title ? `HTML (${title})` : 'HTML'
        throw new Error(
          `Ollama at ${this.baseUrl} returned ${label} instead of JSON for ${path}; check --host`,
          { cause }
        )
      }
      throw new Error(
        `Ollama at ${this.baseUrl} returned a non-JSON response for ${path}; check --host`,
        { cause }
      )
    }
  }

  // read until the first non-empty body chunk, clean EOF, abort, or read error
  private async readFirstBodyChunk(
    reader: ReadableStreamDefaultReader<Uint8Array>,
    signal?: AbortSignal
  ): Promise<
    | { kind: 'aborted' }
    | { kind: 'ready'; chunk: Uint8Array | null }
    | { kind: 'error'; error: unknown }
  >
  {
    try
    {
      while (true)
      {
        if (signal?.aborted)
        {
          await reader.cancel().catch(() =>
          {})
          reader.releaseLock()
          return { kind: 'aborted' }
        }
        const { done, value } = await reader.read()
        if (signal?.aborted)
        {
          await reader.cancel().catch(() =>
          {})
          reader.releaseLock()
          return { kind: 'aborted' }
        }
        if (done) return { kind: 'ready', chunk: null }
        if (value && value.byteLength > 0)
        {
          return { kind: 'ready', chunk: value }
        }
      }
    }
    catch (err)
    {
      await reader.cancel().catch(() =>
      {})
      reader.releaseLock()
      if (signal?.aborted) throw err
      return { kind: 'error', error: err }
    }
  }

  // open a chat stream through its first body byte, retrying transient socket
  // failures before byte 1 while preserving independent think fallback
  private async openChatStream(
    request: ChatRequest,
    attempt: ChatAttempt,
    signal?: AbortSignal
  ): Promise<OpenedChatStream | null>
  {
    while (true)
    {
      let res: Response
      try
      {
        res = await this.chatFetch(
          this.buildChatBody(request, attempt.includeThink),
          signal
        )
      }
      catch (err)
      {
        if (
          !signal?.aborted &&
          attempt.retryIndex < CHAT_RETRY_DELAYS_MS.length &&
          isTransientConnectionError(err)
        )
        {
          await waitForRetry(
            CHAT_RETRY_DELAYS_MS[attempt.retryIndex++]!,
            signal
          )
          continue
        }
        throw err
      }

      if (!res.ok)
      {
        const errorBody = await readErrorBody(res, signal)
        const contentType = res.headers.get('content-type')
        if (
          attempt.includeThink &&
          THINK_FALLBACK_STATUS.has(res.status) &&
          !isHtmlBody(errorBody, contentType)
        )
          checkThinkRejection(errorBody)
        throwApiError(res.status, errorBody, contentType)
      }

      if (!res.body) throw new Error('No response body')
      const reader = res.body.getReader()
      const readResult = await this.readFirstBodyChunk(reader, signal)
      if (readResult.kind === 'aborted') return null
      if (readResult.kind === 'error')
      {
        if (
          !signal?.aborted &&
          attempt.retryIndex < CHAT_RETRY_DELAYS_MS.length &&
          isTransientConnectionError(readResult.error)
        )
        {
          await waitForRetry(
            CHAT_RETRY_DELAYS_MS[attempt.retryIndex++]!,
            signal
          )
          continue
        }
        throw midStreamConnectionError(this.baseUrl, readResult.error)
      }

      return { reader, firstChunk: readResult.chunk }
    }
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
    const data = await this.jsonRequest<unknown>('/api/show', {
      body: { model },
      signal,
    })
    if (!isPlainObject(data))
    {
      throw new Error('Ollama /api/show response was not a JSON object')
    }

    const info = isPlainObject(data.model_info) ? data.model_info : {}
    const arch =
      typeof info['general.architecture'] === 'string'
        ? (info['general.architecture'] as string)
        : undefined

    // prefer the architecture-specific value so training-time caps are ignored
    let contextLength =
      (arch && positiveAt(info, `${arch}.context_length`)) || 0
    if (contextLength === 0)
    {
      contextLength = scanContextLength(info)
    }

    // fall back to the parameters string when metadata omits the value
    if (contextLength === 0 && typeof data.parameters === 'string')
    {
      const match = data.parameters.match(/num_ctx\s+(\d+)/)
      if (match)
      {
        contextLength = positiveInteger(Number(match[1])) ?? 0
      }
    }

    const kvHeadCount = arch
      ? positiveAt(info, `${arch}.attention.head_count_kv`)
      : undefined
    const totalKvHeads =
      arch && kvHeadCount === undefined
        ? sumPositiveArray(info, `${arch}.attention.head_count_kv`)
        : undefined
    const rawInterval = arch
      ? info[`${arch}.full_attention_interval`]
      : undefined
    const fullAttentionInterval =
      typeof rawInterval === 'number' &&
      Number.isInteger(rawInterval) &&
      rawInterval > 1
        ? rawInterval
        : undefined

    // derive head dimension from embedding_length / head_count when key/value
    // lengths are omitted in GGUF metadata
    const embeddingLength = arch
      ? positiveAt(info, `${arch}.embedding_length`)
      : undefined
    const headCount = arch
      ? firstPositiveAt(info, `${arch}.attention.head_count`)
      : undefined
    const fallbackHeadDim =
      embeddingLength !== undefined &&
      headCount !== undefined &&
      embeddingLength >= headCount
        ? Math.floor(embeddingLength / headCount)
        : undefined
    const keyLength =
      (arch
        ? maxPositiveAt(info, `${arch}.attention.key_length`)
        : undefined) ?? fallbackHeadDim
    const valueLength =
      (arch
        ? maxPositiveAt(info, `${arch}.attention.value_length`)
        : undefined) ?? fallbackHeadDim

    const capabilities = parseOllamaCapabilities(data.capabilities)
    const thinking = parseOllamaThinkingMetadata(data.thinking)
    const runner =
      isPlainObject(data.details) &&
      typeof data.details.runner === 'string' &&
      data.details.runner
        ? data.details.runner
        : undefined

    return {
      info: {
        contextLength,
        architecture: arch,
        renderer:
          typeof data.renderer === 'string' && data.renderer
            ? data.renderer
            : undefined,
        blockCount: arch ? positiveAt(info, `${arch}.block_count`) : undefined,
        fullAttentionInterval,
        kvHeadCount,
        totalKvHeads,
        keyLength,
        valueLength,
        cpuWeightBytes: await this.cpuTableBytes(model, arch, info, signal),
        runner,
      },
      ...(capabilities ? { capabilities } : {}),
      ...(thinking ? { thinking } : {}),
    }
  }

  // fetch model details such as context window and KV dimensions
  async showModel(model: string, signal?: AbortSignal): Promise<ModelInfo>
  {
    const { info, thinking } = await this.showModelMetadata(
      model,
      signal
    ).catch((error: unknown) =>
    {
      throw withModelHint(error, model, this.baseUrl)
    })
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
    if (!positiveAt(info, `${arch}.embedding_length_per_layer_input`))
      return undefined
    try
    {
      const data = await this.jsonRequest<unknown>('/api/show', {
        body: { model, verbose: true },
        signal,
      })
      const tensors =
        isPlainObject(data) && Array.isArray(data.tensors)
          ? data.tensors
          : undefined
      const table = tensors?.find(
        (tensor): tensor is Record<string, unknown> =>
          isPlainObject(tensor) && tensor.name === CPU_TABLE_TENSOR
      )
      const elementBytes =
        typeof table?.type === 'string'
          ? TENSOR_ELEMENT_BYTES.get(table.type)
          : undefined
      const shape = Array.isArray(table?.shape) ? table.shape : undefined
      if (
        !shape?.length ||
        elementBytes === undefined ||
        shape.some(
          (size) =>
            typeof size !== 'number' || !Number.isFinite(size) || size <= 0
        )
      )
      {
        return undefined
      }
      const bytes =
        (shape as number[]).reduce((total, size) => total * size, 1) *
        elementBytes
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
    const data = await this.jsonRequest<unknown>('/api/tags', {
      signal,
    })
    if (!isPlainObject(data) || !Array.isArray(data.models))
    {
      throw new OllamaModelIdentityError(
        'invalid_response',
        'Ollama /api/tags response did not include a models array'
      )
    }
    const models: Model[] = []
    for (const entry of data.models)
    {
      if (!isPlainObject(entry)) continue
      const name =
        typeof entry.name === 'string' && entry.name.length > 0
          ? entry.name
          : typeof entry.model === 'string' && entry.model.length > 0
            ? entry.model
            : ''
      if (!name) continue
      const model =
        entry.name === name
          ? (entry as unknown as Model)
          : ({ ...entry, name } as unknown as Model)
      if (typeof model.digest === 'string' && model.digest.length > 0)
      {
        this.observeModelDigest(name, model.digest)
      }
      models.push(model)
    }
    return models
  }

  // list what the server has loaded right now
  async listRunning(signal?: AbortSignal): Promise<RunningModel[]>
  {
    const data = await this.jsonRequest<unknown>('/api/ps', { signal })
    const running = parseRunningModels(data)
    for (const model of running)
    {
      if (model.name && model.digest)
      {
        this.observeModelDigest(model.name, model.digest)
      }
    }
    return running
  }

  // resolve a display label to Ollama's immutable local manifest digest
  async resolveModelArtifact(
    model: string,
    signal?: AbortSignal
  ): Promise<OllamaModelArtifact>
  {
    const matches = (await this.listModels(signal)).filter((candidate) =>
      matchesModelName(candidate, model)
    )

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

    const data = await this.jsonRequest<unknown>('/api/embed', {
      body: {
        model,
        input,
        keep_alive: DEFAULT_KEEP_ALIVE,
      },
      signal,
      untimed: true,
    })

    if (!isPlainObject(data) || !Array.isArray(data.embeddings))
    {
      throw new Error('Ollama embed response did not include embeddings')
    }

    const embeddings = data.embeddings as EmbedResponse['embeddings']
    if (embeddings.length !== input.length)
    {
      throw new Error(
        `Ollama embed response count mismatch: expected ${input.length}, got ${embeddings.length}`
      )
    }

    for (const embedding of embeddings)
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

    return embeddings
  }

  // a rejection can arrive as HTTP or in the first NDJSON record. neither a
  // broken fallback nor a response from an old digest should teach the cache
  async *chatStream(
    request: ChatRequest,
    signal?: AbortSignal
  ): AsyncGenerator<ChatResponse>
  {
    const key = modelLookupKey(request.model)
    const digest = this.thinkingDigests.get(key)
    const rejected = this.thinkRejectionsByModel.get(key)
    const { think } = request
    const attempt: ChatAttempt = {
      includeThink:
        think !== undefined && rejected !== 'field' && !rejected?.has(think),
      retryIndex: 0,
    }
    let rejection: ThinkRejectionKind | undefined
    while (!signal?.aborted)
    {
      try
      {
        for await (const chunk of this.chatAttempt(request, attempt, signal))
        {
          if (chunk.done && think !== undefined && !attempt.includeThink)
          {
            if (rejection && digest === this.thinkingDigests.get(key))
            {
              const previous = this.thinkRejectionsByModel.get(key)
              this.thinkRejectionsByModel.set(
                key,
                rejection === 'field' || previous === 'field'
                  ? 'field'
                  : (previous ?? new Set<ThinkingMode>()).add(think)
              )
            }
            yield { ...chunk, thinkingOmitted: true }
          }
          else yield chunk
        }
        return
      }
      catch (error)
      {
        if (!(error instanceof ThinkRejection) || !attempt.includeThink)
          throw error
        rejection = error.kind
        attempt.includeThink = false
      }
    }
  }

  private async *chatAttempt(
    request: ChatRequest,
    attempt: ChatAttempt,
    signal?: AbortSignal
  ): AsyncGenerator<ChatResponse>
  {
    const opened = await this.openChatStream(request, attempt, signal).catch(
      (error: unknown) =>
      {
        throw withModelHint(error, request.model, this.baseUrl)
      }
    )
    if (!opened) return

    const { reader, firstChunk } = opened
    let firstRecord = true
    const decoder = new TextDecoder()
    // pieces of the unfinished line, joined once when its newline arrives
    const pending: string[] = []
    let pendingChars = 0
    let eof = firstChunk === null
    let completed = false
    let hasTrailing = false
    let nextValue: Uint8Array | undefined = firstChunk ?? undefined

    try
    {
      while (!eof)
      {
        if (signal?.aborted)
        {
          break
        }

        let value: Uint8Array
        if (nextValue !== undefined)
        {
          value = nextValue
          nextValue = undefined
        }
        else
        {
          const read = await reader.read().catch((err: unknown) =>
          {
            if (signal?.aborted) throw err
            throw midStreamConnectionError(this.baseUrl, err)
          })
          if (read.done)
          {
            eof = true
            break
          }
          value = read.value
        }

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

        for (let index = 0; index < lines.length; index++)
        {
          if (signal?.aborted) return
          const line = lines[index]!
          if (line.trim())
          {
            if (line.length > MAX_STREAM_LINE_CHARS) throwLineTooLong()
            const chunk = streamResponse(
              line,
              this.baseUrl,
              firstRecord && attempt.includeThink
            )
            firstRecord = false
            if (chunk.done)
            {
              completed = true
              hasTrailing =
                tail.length > 0 ||
                lines.slice(index + 1).some((rest) => rest.length > 0)
            }
            yield chunk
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
          if (final.length > MAX_STREAM_LINE_CHARS) throwLineTooLong()
          const chunk = streamResponse(
            final,
            this.baseUrl,
            firstRecord && attempt.includeThink
          )
          if (chunk.done) completed = true
          yield chunk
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
      let drained = eof
      if (!drained && completed && !hasTrailing && !signal?.aborted)
      {
        drained = await drainStreamEnd(reader, signal)
      }
      // cleanup must not replace the stream's diagnostic or cancellation outcome
      if (!drained)
      {
        await reader.cancel().catch(() =>
        {})
      }
      reader.releaseLock()
    }
  }
}
