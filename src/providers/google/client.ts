// src/providers/google/client.ts
// stream Gemini models through Google's Generative Language API

import type { AgentInferenceClient } from '../../agent/inference-client.js'
import {
  InferenceConnectionError,
  type ChatRequest,
  type ChatResponse,
  type Model,
  type ModelInfo,
} from '../../types/inference.js'
import { raceAbort } from '../../utils/abort.js'
import { isPlainObject, positiveInteger } from '../../utils/guards.js'
import { tryParseJson } from '../../utils/json.js'
import {
  assertValidApiKey,
  hostedEffortLevels,
  type HostedProviderSettings,
} from '../config.js'
import {
  formatHostedApiErrorMessage,
  formatPermissionDeniedError,
  HOSTED_LOOKUP_TIMEOUT_MS,
  hostedConnectionDetail,
  hostedStreamConnectionError,
  isBillingRejectedStatus,
  RejectedKeyError,
} from '../hosted-wire.js'
import {
  billingUsageFrom,
  finalChunkFrom,
  GOOGLE_PROVIDER,
  GoogleMessageCollector,
  isGoogleChatModel,
  toGoogleRequest,
} from './wire.js'

const MODELS_URL = 'https://generativelanguage.googleapis.com/v1beta/models'
const FALLBACK_INPUT_TOKENS = 1_048_576
const FALLBACK_OUTPUT_TOKENS = 32_768
const MAX_MODEL_PAGES = 10
const MAX_ERROR_BYTES = 64 * 1024
const MAX_RETRY_WAIT_MS = 60_000
const MAX_RETRIES = 2
const RETRYABLE_STATUSES = new Set([408, 429, 500, 503, 504])

async function* responseBytes(response: Response, signal?: AbortSignal)
{
  if (!response.body) return
  const reader = response.body.getReader()
  try
  {
    while (true)
    {
      const { done, value } = await raceAbort(reader.read(), signal)
      if (done) return
      if (value.byteLength) yield value
    }
  }
  finally
  {
    // an early consumer return or a failed frame leaves unread bytes
    void reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
}

async function readText(bytes: AsyncIterable<Uint8Array>, limit = Infinity)
{
  const decoder = new TextDecoder()
  let text = ''
  for await (const chunk of bytes)
  {
    text += decoder.decode(chunk.subarray(0, limit), { stream: true })
    limit -= chunk.byteLength
    if (limit <= 0) break
  }
  return text + decoder.decode()
}

// retain incomplete UTF-8 sequences and CRLF pairs across network reads
async function* linesFrom(bytes: AsyncIterable<Uint8Array>)
{
  const decoder = new TextDecoder()
  let pending = ''
  for await (const chunk of bytes)
  {
    const lines = (pending + decoder.decode(chunk, { stream: true })).split(
      /\r?\n/
    )
    pending = lines.pop()!
    yield* lines
  }
  pending += decoder.decode()
  if (pending) yield pending
  // EOF dispatches a final event even without a blank separator
  yield ''
}

async function* googleEvents(bytes: AsyncIterable<Uint8Array>)
{
  const data: string[] = []
  for await (const line of linesFrom(bytes))
  {
    if (line === '' && data.length)
    {
      const event = tryParseJson(data.join('\n'))
      if (!isPlainObject(event))
        throw new Error('Invalid JSON in Google SSE frame')
      data.length = 0
      yield event
    }
    else if (line === 'data') data.push('')
    else if (line.startsWith('data:'))
      data.push(line.slice(5).replace(/^ /, ''))
  }
}

function retryWaitMs(headers: Headers, details: Record<string, unknown>[])
{
  const header = headers.get('retry-after')?.trim()
  if (header)
  {
    if (/^\d+(?:\.\d+)?$/.test(header)) return Number(header) * 1_000
    const date = Date.parse(header)
    if (Number.isFinite(date)) return Math.max(0, date - Date.now())
  }
  const retry = details.find(
    (item) =>
      typeof item['@type'] === 'string' &&
      item['@type'].endsWith('google.rpc.RetryInfo')
  )
  const delay = retry?.retryDelay
  if (typeof delay === 'string' && /^\d+(?:\.\d+)?s$/.test(delay))
    return parseFloat(delay) * 1_000
  return undefined
}

async function waitToRetry(
  attempt: number,
  wait?: number,
  signal?: AbortSignal
)
{
  const ms = wait ?? (0.75 + Math.random() * 0.25) * 500 * 2 ** attempt
  let timer: ReturnType<typeof setTimeout> | undefined
  try
  {
    await raceAbort(
      new Promise<void>((resolve) =>
      {
        timer = setTimeout(resolve, ms)
      }),
      signal
    )
  }
  finally
  {
    clearTimeout(timer)
  }
}

// Google sends these as 429s, but waiting does not clear them
function blockedReason(message: string, model?: string)
{
  if (/free_tier\w*, limit: 0(?![.\d])/.test(message))
    return `Google's free tier does not include ${model ? `"${model}"` : 'this model'} (429); turn on billing for the API key's project or choose another model`
  if (/exceeded its monthly spending cap/i.test(message))
    return 'This Google project has reached its monthly spend cap (429); raise it at https://aistudio.google.com/spend'
  return undefined
}

function describeError(
  status: number,
  message: string,
  invalidKey: boolean,
  keySource: string,
  model?: string
): Error
{
  if (status === 401 || (status === 400 && invalidKey))
    return new RejectedKeyError(
      `Google rejected the API key from ${keySource} (${status})`
    )
  if (status === 403)
    return new RejectedKeyError(
      formatPermissionDeniedError('Google', message, '', status).message
    )
  if (status === 402)
    return new Error('Google says this account has used up its credits (402)')
  if (status === 404)
    return new Error(
      `Google has no model ${model ? `"${model}"` : 'by that name'} (404)`
    )
  const detail = formatHostedApiErrorMessage(message, status)
  if (status === 429)
    return new Error(
      `Google rate limit hit (429): ${detail || 'check quota and model access'}`
    )
  return new Error(`Google API error (${status}): ${detail || 'no details'}`)
}

// even bare JSON errors can arrive labeled as SSE or wrapped in an array
async function readFailure(
  response: Response,
  settings: HostedProviderSettings,
  model?: string,
  signal?: AbortSignal
)
{
  const raw = await readText(
    responseBytes(response, signal),
    MAX_ERROR_BYTES
  ).catch(() => '')
  signal?.throwIfAborted()
  const parsed = tryParseJson(raw)
  const envelope = Array.isArray(parsed) ? parsed.find(isPlainObject) : parsed
  const object = isPlainObject(envelope) ? envelope : {}
  const info = isPlainObject(object.error) ? object.error : object
  const details = Array.isArray(info.details)
    ? info.details.filter(isPlainObject)
    : []
  const message = typeof info.message === 'string' ? info.message : raw
  const invalidKey =
    details.some((item) => item.reason === 'API_KEY_INVALID') ||
    /API key not valid/i.test(message)
  const { status } = response
  const blocked = status === 429 ? blockedReason(message, model) : undefined
  if (blocked)
    return {
      error: Object.assign(new Error(blocked), { status }),
      retryable: false,
    }
  const error = describeError(
    status,
    message.replaceAll(settings.apiKey, '[redacted]'),
    invalidKey,
    settings.apiKeySource,
    model
  )
  const wait = retryWaitMs(response.headers, details)
  if (wait !== undefined && wait > MAX_RETRY_WAIT_MS)
    error.message += `; retry in ${Math.ceil(wait / 60_000)} minutes`
  return {
    error: Object.assign(error, { status }),
    wait,
    retryable: RETRYABLE_STATUSES.has(status),
  }
}

function connectionError(err: unknown, key: string)
{
  const streamError = hostedStreamConnectionError('Google', err)
  const message =
    streamError?.message ??
    `Cannot reach the Google API: ${hostedConnectionDetail(err)}`
  return new InferenceConnectionError(message.replaceAll(key, '[redacted]'))
}

/**
 * Streams Gemini replies and owns the retry boundary for all Google requests.
 * The router supplies native model ids and prefixes names after discovery.
 */
export class GoogleClient implements AgentInferenceClient
{
  private readonly settings: HostedProviderSettings

  constructor(settings: HostedProviderSettings)
  {
    assertValidApiKey(settings.apiKey, settings.apiKeySource)
    this.settings = settings
  }

  startKeepAlive(): void
  {}

  private async *request(
    path: string,
    signal?: AbortSignal,
    model?: string,
    body?: string
  ): AsyncGenerator<Uint8Array>
  {
    const { apiKey } = this.settings
    for (let attempt = 0; ; attempt++)
    {
      signal?.throwIfAborted()
      let received = false
      let response: Response
      try
      {
        response = await fetch(MODELS_URL + path, {
          method: body ? 'POST' : 'GET',
          headers: {
            'x-goog-api-key': apiKey,
            ...(body && { 'content-type': 'application/json' }),
          },
          redirect: 'error',
          signal,
          body,
        })
        if (response.ok)
        {
          for await (const bytes of responseBytes(response, signal))
          {
            // even a partial frame or a comment rules out a second generation
            received = true
            yield bytes
          }
          return
        }
      }
      catch (err)
      {
        signal?.throwIfAborted()
        if (received || attempt >= MAX_RETRIES)
          throw connectionError(err, apiKey)
        await waitToRetry(attempt, undefined, signal)
        continue
      }
      const { error, wait, retryable } = await readFailure(
        response,
        this.settings,
        model,
        signal
      )
      if (
        attempt >= MAX_RETRIES ||
        !retryable ||
        (wait !== undefined && wait > MAX_RETRY_WAIT_MS)
      )
        throw error
      await waitToRetry(attempt, wait, signal)
    }
  }

  async showModel(model: string, signal?: AbortSignal): Promise<ModelInfo>
  {
    const timeout = AbortSignal.timeout(HOSTED_LOOKUP_TIMEOUT_MS)
    const limited = signal ? AbortSignal.any([signal, timeout]) : timeout
    let nativeInput = FALLBACK_INPUT_TOKENS
    let maxOutputTokens = FALLBACK_OUTPUT_TOKENS
    try
    {
      const response = this.request(
        `/${encodeURIComponent(model)}`,
        limited,
        model
      )
      const info = tryParseJson(await readText(response))
      if (isPlainObject(info))
      {
        nativeInput = positiveInteger(info.inputTokenLimit) ?? nativeInput
        maxOutputTokens =
          positiveInteger(info.outputTokenLimit) ?? maxOutputTokens
      }
    }
    catch
    {
      // pin a hosted window even if lookup failed, then surface errors in chat
      signal?.throwIfAborted()
    }
    // the advertised Carbon cap only applies to non-streaming requests
    if (model === 'gemini-4-carbon') maxOutputTokens = 65_536
    return {
      contextLength: Math.min(nativeInput, this.settings.maxContextTokens),
      hosted: { maxOutputTokens, nativeContextTokens: nativeInput },
    }
  }

  async listModels(signal?: AbortSignal): Promise<Model[]>
  {
    const models: Model[] = []
    let path = '?pageSize=1000'
    for (let page = 0; page < MAX_MODEL_PAGES; page++)
    {
      const result = tryParseJson(await readText(this.request(path, signal)))
      if (!isPlainObject(result) || !Array.isArray(result.models))
        throw new Error('Invalid Google model list')
      for (const info of result.models)
      {
        if (!isPlainObject(info) || typeof info.name !== 'string') continue
        const id = info.name.replace(/^models\//, '')
        const methods = info.supportedGenerationMethods
        if (methods !== undefined && !Array.isArray(methods)) continue
        if (isGoogleChatModel(id, methods))
          models.push({
            name: id,
            model: id,
            effortLevels: hostedEffortLevels(GOOGLE_PROVIDER, id),
          })
      }
      const token = result.nextPageToken
      if (typeof token !== 'string' || !token) break
      path = `?pageSize=1000&pageToken=${encodeURIComponent(token)}`
    }
    return models
  }

  async *chatStream(
    request: ChatRequest,
    signal?: AbortSignal
  ): AsyncGenerator<ChatResponse>
  {
    if (signal?.aborted) return
    const { model } = request
    const path = `/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`
    const body = JSON.stringify(toGoogleRequest(request, this.settings.effort))
    const collector = new GoogleMessageCollector(request.messages.length)
    let failure: Error | undefined
    try
    {
      for await (const event of googleEvents(
        this.request(path, signal, model, body)
      ))
      {
        for (const chunk of collector.add(event))
        {
          if (signal?.aborted) return
          yield chunk
        }
      }
    }
    catch (err)
    {
      if (signal?.aborted) return
      if (
        isPlainObject(err) &&
        typeof err.status === 'number' &&
        isBillingRejectedStatus(err.status)
      )
      {
        yield {
          message: { role: 'assistant', content: '' },
          done: false,
          billingRejected: true,
        }
      }
      failure = err instanceof Error ? err : new Error(String(err))
    }
    if (signal?.aborted) return
    const final = collector.finish()
    const billingUsage = billingUsageFrom(final, model)
    if (billingUsage)
    {
      yield {
        message: { role: 'assistant', content: '' },
        done: false,
        billingUsage,
      }
    }
    if (signal?.aborted) return
    try
    {
      if (failure) throw failure
      yield finalChunkFrom(final, model)
    }
    catch (err)
    {
      if (err instanceof Error)
        err.message = err.message.replaceAll(this.settings.apiKey, '[redacted]')
      throw err
    }
  }
}
