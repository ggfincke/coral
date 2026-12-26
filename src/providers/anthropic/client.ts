// src/providers/anthropic/client.ts
// stream Claude models through the Anthropic Messages API

import Anthropic from '@anthropic-ai/sdk'
import type { ModelCapabilities } from '@anthropic-ai/sdk/resources/models'
import type { AgentInferenceClient } from '../../agent/inference-client.js'
import {
  InferenceConnectionError,
  type ChatRequest,
  type ChatResponse,
  type Model,
  type ModelInfo,
} from '../../types/inference.js'
import { assertValidApiKey, type HostedProviderSettings } from '../config.js'
import {
  formatHostedApiErrorMessage,
  formatPermissionDeniedError,
  HOSTED_LOOKUP_TIMEOUT_MS,
  hostedConnectionDetail,
  hostedStreamConnectionError,
  isBillingRejectedStatus,
  RejectedKeyError,
  SDK_LOGGER,
  StreamTextChannel,
} from '../hosted-wire.js'
import {
  anthropicEffortLevels,
  AnthropicMessageCollector,
  billingUsageFrom,
  finalChunkFrom,
  toAnthropicRequest,
} from './wire.js'

// used only when the Models API omits a limit
const FALLBACK_INPUT_TOKENS = 200_000
const FALLBACK_OUTPUT_TOKENS = 64_000
// always passed, or ANTHROPIC_BASE_URL would send the key & prompts elsewhere
const OFFICIAL_BASE_URL = 'https://api.anthropic.com'
// a longer wait is reported instead of slept through
const MAX_RETRY_WAIT_MS = 60_000

// the wait the SDK would obey: the ms header first, then seconds or a date
function retryWaitMs(headers: Headers | undefined): number
{
  const wait = parseFloat(headers?.get('retry-after-ms') ?? '')
  if (wait) return wait
  const value = headers?.get('retry-after')
  if (!value) return 0
  const seconds = parseFloat(value)
  return Number.isNaN(seconds)
    ? Date.parse(value) - Date.now() || 0
    : seconds * 1_000
}

// the SDK sleeps as long as the server asks, so mark long waits as final
async function fetchWithoutLongWaits(
  input: string | URL | Request,
  init?: RequestInit
): Promise<Response>
{
  const response = await fetch(input, init)
  if (response.ok || retryWaitMs(response.headers) <= MAX_RETRY_WAIT_MS)
  {
    return response
  }
  const headers = new Headers(response.headers)
  headers.set('x-should-retry', 'false')
  const { status, statusText } = response
  return new Response(response.body, { status, statusText, headers })
}

function retryAdvice(headers: Headers | undefined): string
{
  const wait = retryWaitMs(headers)
  return wait > MAX_RETRY_WAIT_MS
    ? `retry in ${Math.ceil(wait / 60_000)} minutes`
    : 'retry shortly'
}

// map one streaming Messages event to a text or thinking chunk across blocks
function streamChunkFrom(
  event: Anthropic.Beta.Messages.BetaRawMessageStreamEvent,
  textChannel: StreamTextChannel,
  thinkingChannel: StreamTextChannel
): ChatResponse | undefined
{
  if (event.type === 'content_block_start')
  {
    const key = String(event.index)
    if (event.content_block.type === 'text')
    {
      textChannel.startBlock(key)
      const content = textChannel.push(key, event.content_block.text)
      return content
        ? { message: { role: 'assistant', content }, done: false }
        : undefined
    }
    if (event.content_block.type === 'thinking')
    {
      thinkingChannel.startBlock(key)
      const thinking = thinkingChannel.push(key, event.content_block.thinking)
      return thinking
        ? { message: { role: 'assistant', content: '', thinking }, done: false }
        : undefined
    }
    return undefined
  }
  if (event.type === 'content_block_delta')
  {
    const key = String(event.index)
    if (event.delta.type === 'text_delta')
    {
      const content = textChannel.push(key, event.delta.text)
      return content
        ? { message: { role: 'assistant', content }, done: false }
        : undefined
    }
    if (event.delta.type === 'thinking_delta')
    {
      const thinking = thinkingChannel.push(key, event.delta.thinking)
      return thinking
        ? { message: { role: 'assistant', content: '', thinking }, done: false }
        : undefined
    }
  }
  return undefined
}

// translate SDK failures into short actionable text without request bodies
function describeError(err: unknown, keySource: string, model?: string): Error
{
  if (err instanceof Anthropic.AuthenticationError)
  {
    return new RejectedKeyError(
      `Anthropic rejected the API key from ${keySource} (401)`
    )
  }
  if (err instanceof Anthropic.PermissionDeniedError)
  {
    return formatPermissionDeniedError(
      'Anthropic',
      err.apiMessage,
      err.message,
      err.status
    )
  }
  if (err instanceof Anthropic.NotFoundError)
  {
    return new Error(
      `Anthropic has no model ${model ? `"${model}"` : 'by that name'} (404)`
    )
  }
  if (err instanceof Anthropic.RateLimitError)
  {
    return new Error(
      `Anthropic rate limit hit (429); ${retryAdvice(err.headers)}`
    )
  }
  if (err instanceof Anthropic.APIConnectionError)
  {
    return new InferenceConnectionError(
      `Cannot reach the Anthropic API: ${hostedConnectionDetail(err)}`,
      { cause: err }
    )
  }
  if (err instanceof Anthropic.APIError)
  {
    if (err.status === 529 || err.type === 'overloaded_error')
    {
      const code = err.status === 529 ? ' (529)' : ''
      return new Error(
        `Anthropic is overloaded${code}; ${retryAdvice(err.headers)}`
      )
    }
    return new Error(
      `Anthropic API error: ${formatHostedApiErrorMessage(err.message, err.status)}`
    )
  }
  const connectionError = hostedStreamConnectionError('Anthropic', err)
  if (connectionError) return connectionError
  return err instanceof Error ? err : new Error(String(err))
}

/**
 * Hosted inference client for Claude models. Receives unprefixed model ids
 * from the router and emits Coral's stream contract: text and thinking deltas,
 * then one terminal chunk with whole tool calls, usage, and replay state.
 */
export class AnthropicClient implements AgentInferenceClient
{
  private readonly sdk: Anthropic
  private readonly settings: HostedProviderSettings
  private static readonly capabilities = new Map<string, ModelCapabilities>()

  constructor(settings: HostedProviderSettings)
  {
    assertValidApiKey(settings.apiKey, settings.apiKeySource)
    this.settings = settings
    this.sdk = new Anthropic({
      apiKey: settings.apiKey,
      baseURL: OFFICIAL_BASE_URL,
      fetch: fetchWithoutLongWaits,
      logger: SDK_LOGGER,
    })
  }

  // hosted models have no runner residency to manage
  startKeepAlive(): void
  {}

  // the window is pinned once per session, so a failed lookup still reports a
  // hosted profile; the chat request then surfaces the real error
  async showModel(model: string, signal?: AbortSignal): Promise<ModelInfo>
  {
    let nativeInput = FALLBACK_INPUT_TOKENS
    let maxOutputTokens = FALLBACK_OUTPUT_TOKENS
    const timeout = AbortSignal.timeout(HOSTED_LOOKUP_TIMEOUT_MS)
    try
    {
      const info = await this.sdk.models.retrieve(
        model,
        {},
        { signal: signal ? AbortSignal.any([signal, timeout]) : timeout }
      )
      nativeInput = info.max_input_tokens ?? nativeInput
      maxOutputTokens = info.max_tokens ?? maxOutputTokens
      // a lookup by alias returns the canonical id
      if (info.capabilities)
      {
        AnthropicClient.capabilities.set(model, info.capabilities)
        AnthropicClient.capabilities.set(info.id, info.capabilities)
      }
    }
    catch (err)
    {
      if (signal?.aborted) throw err
    }
    const capabilities = AnthropicClient.capabilities.get(model)
    return {
      contextLength: Math.min(nativeInput, this.settings.maxContextTokens),
      hosted: {
        ...(capabilities && {
          effortLevels: anthropicEffortLevels(capabilities),
        }),
        maxOutputTokens,
        nativeContextTokens: nativeInput,
      },
    }
  }

  async listModels(signal?: AbortSignal): Promise<Model[]>
  {
    try
    {
      const models: Model[] = []
      for await (const info of this.sdk.models.list({}, { signal }))
      {
        if (info.lifecycle === 'retired' || info.lifecycle === 'deprecated')
        {
          continue
        }
        if (info.capabilities)
          AnthropicClient.capabilities.set(info.id, info.capabilities)
        models.push({
          name: info.id,
          model: info.id,
          ...(info.capabilities && {
            effortLevels: anthropicEffortLevels(info.capabilities),
          }),
        })
      }
      return models
    }
    catch (err)
    {
      if (signal?.aborted) throw err
      throw describeError(err, this.settings.apiKeySource)
    }
  }

  async *chatStream(
    request: ChatRequest,
    signal?: AbortSignal
  ): AsyncGenerator<ChatResponse>
  {
    try
    {
      // read raw events so broken tool JSON becomes a per-call error instead
      // of aborting the stream before usage and stop_reason arrive
      const stream = await this.sdk.beta.messages.create(
        {
          ...toAnthropicRequest(
            request,
            this.settings.effort,
            AnthropicClient.capabilities.get(request.model)
          ),
          stream: true,
        },
        { signal }
      )
      const collector = new AnthropicMessageCollector()
      const textChannel = new StreamTextChannel()
      const thinkingChannel = new StreamTextChannel()
      for await (const event of stream)
      {
        if (signal?.aborted) return
        collector.add(event)
        const chunk = streamChunkFrom(event, textChannel, thinkingChannel)
        if (chunk) yield chunk
      }
      const final = collector.finish()
      yield {
        message: { role: 'assistant', content: '' },
        done: false,
        billingUsage: billingUsageFrom(final),
      }
      if (signal?.aborted) return
      yield finalChunkFrom(final, request.model)
    }
    catch (err)
    {
      if (
        err instanceof Anthropic.APIError &&
        isBillingRejectedStatus(err.status)
      )
      {
        yield {
          message: { role: 'assistant', content: '' },
          done: false,
          billingRejected: true,
        }
      }
      if (signal?.aborted) return
      throw describeError(err, this.settings.apiKeySource, request.model)
    }
  }
}
