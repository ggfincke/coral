// src/providers/openai/client.ts
// stream OpenAI models through the stateless Responses API

import OpenAI from 'openai'
import type { AgentInferenceClient } from '../../agent/inference-client.js'
import {
  InferenceConnectionError,
  type ChatRequest,
  type ChatResponse,
  type Model,
  type ModelInfo,
} from '../../types/inference.js'
import { isPlainObject } from '../../utils/guards.js'
import { assertValidApiKey, type HostedProviderSettings } from '../config.js'
import {
  formatHostedApiErrorMessage,
  formatPermissionDeniedError,
  hostedConnectionDetail,
  hostedStreamConnectionError,
  isBillingRejectedStatus,
  RejectedKeyError,
  SDK_LOGGER,
  StreamTextChannel,
} from '../hosted-wire.js'
import {
  billingUsageFrom,
  finalChunkFrom,
  isOpenAIChatModel,
  openAIModelLimits,
  ResponseCollector,
  StreamTextTracker,
  toOpenAIModel,
  toOpenAIRequest,
} from './wire.js'

// always passed, or OPENAI_BASE_URL would send the key & prompts elsewhere
const OFFICIAL_BASE_URL = 'https://api.openai.com/v1'

function contentChunk(content: string): ChatResponse | undefined
{
  return content
    ? { message: { role: 'assistant', content }, done: false }
    : undefined
}

function thinkingChunk(thinking: string): ChatResponse | undefined
{
  return thinking
    ? { message: { role: 'assistant', content: '', thinking }, done: false }
    : undefined
}

// map one streaming Responses event to a text or thinking chunk across blocks
function streamChunkFrom(
  event: OpenAI.Responses.ResponseStreamEvent,
  textTracker: StreamTextTracker,
  thinkingChannel: StreamTextChannel
): ChatResponse | undefined
{
  if (
    event.type === 'response.output_item.added' ||
    event.type === 'response.output_item.done'
  )
  {
    textTracker.noteItem(event.output_index, event.item)
    return undefined
  }
  if (
    event.type === 'response.content_part.added' &&
    event.part.type === 'output_text'
  )
  {
    return contentChunk(
      textTracker.startPart(
        event.output_index,
        event.content_index,
        event.part.text,
        event.item_id
      )
    )
  }
  if (event.type === 'response.output_text.delta')
  {
    return contentChunk(
      textTracker.pushDelta(
        event.output_index,
        event.content_index,
        event.delta,
        event.item_id
      )
    )
  }
  if (event.type === 'response.output_text.done')
  {
    return contentChunk(
      textTracker.pushDone(
        event.output_index,
        event.content_index,
        event.text,
        event.item_id
      )
    )
  }
  if (event.type === 'response.reasoning_summary_part.added')
  {
    const key = `${event.output_index}:${event.summary_index}`
    thinkingChannel.startBlock(key)
    return thinkingChunk(thinkingChannel.push(key, event.part.text))
  }
  if (event.type === 'response.reasoning_summary_text.delta')
  {
    return thinkingChunk(
      thinkingChannel.push(
        `${event.output_index}:${event.summary_index}`,
        event.delta
      )
    )
  }
  if (
    event.type === 'response.reasoning_summary_text.done' ||
    event.type === 'response.reasoning_summary_part.done'
  )
  {
    const key = `${event.output_index}:${event.summary_index}`
    if (thinkingChannel.hasEmitted(key)) return undefined
    const raw =
      event.type === 'response.reasoning_summary_text.done'
        ? event.text
        : event.part.text
    return thinkingChunk(thinkingChannel.push(key, raw))
  }
  return undefined
}

// translate SDK failures into short actionable text without request bodies
function describeError(err: unknown, keySource: string, model?: string): Error
{
  if (err instanceof OpenAI.AuthenticationError)
  {
    return new RejectedKeyError(
      `OpenAI rejected the API key from ${keySource} (401)`
    )
  }
  if (err instanceof OpenAI.PermissionDeniedError)
  {
    const rawReason =
      isPlainObject(err.error) && typeof err.error.message === 'string'
        ? err.error.message
        : undefined
    return formatPermissionDeniedError(
      'OpenAI',
      rawReason,
      err.message,
      err.status
    )
  }
  if (err instanceof OpenAI.NotFoundError)
  {
    return new Error(
      `OpenAI has no model ${model ? `"${model}"` : 'by that name'} (404)`
    )
  }
  if (err instanceof OpenAI.RateLimitError)
  {
    return new Error(
      err.code === 'insufficient_quota'
        ? 'OpenAI says this account has no quota left (429); check its billing'
        : 'OpenAI rate limit hit (429); retry shortly'
    )
  }
  if (err instanceof OpenAI.APIConnectionError)
  {
    return new InferenceConnectionError(
      `Cannot reach the OpenAI API: ${hostedConnectionDetail(err)}`,
      { cause: err }
    )
  }
  if (err instanceof OpenAI.APIError)
  {
    return new Error(
      `OpenAI API error: ${formatHostedApiErrorMessage(err.message, err.status)}`
    )
  }
  const connectionError = hostedStreamConnectionError('OpenAI', err)
  if (connectionError) return connectionError
  return err instanceof Error ? err : new Error(String(err))
}

/**
 * Hosted inference client for OpenAI models. Runs every request with
 * `store: false` and carries encrypted reasoning items through Coral history
 * so reasoning survives across tool rounds without server-side state.
 */
export class OpenAIClient implements AgentInferenceClient
{
  private readonly sdk: OpenAI
  private readonly settings: HostedProviderSettings

  constructor(settings: HostedProviderSettings)
  {
    assertValidApiKey(settings.apiKey, settings.apiKeySource)
    this.settings = settings
    this.sdk = new OpenAI({
      apiKey: settings.apiKey,
      baseURL: OFFICIAL_BASE_URL,
      logger: SDK_LOGGER,
    })
  }

  // hosted models have no runner residency to manage
  startKeepAlive(): void
  {}

  // the Models API has no limits, so they come from the published table
  async showModel(model: string): Promise<ModelInfo>
  {
    const limits = openAIModelLimits(model)
    return {
      contextLength: Math.min(
        limits.contextLength,
        this.settings.maxContextTokens
      ),
      hosted: {
        maxOutputTokens: limits.maxOutputTokens,
        nativeContextTokens: limits.contextLength,
      },
    }
  }

  async listModels(signal?: AbortSignal): Promise<Model[]>
  {
    try
    {
      const models: Model[] = []
      for await (const info of this.sdk.models.list({ signal }))
      {
        if (isOpenAIChatModel(info.id, info.shutdown_date))
        {
          models.push(toOpenAIModel(info.id))
        }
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
      // the SDK's own accumulator fails the turn on an event type it does not
      // know, so read the raw events; leaving the loop aborts the request
      const stream = await this.sdk.responses.create(
        { ...toOpenAIRequest(request, this.settings.effort), stream: true },
        { signal }
      )
      const collector = new ResponseCollector()
      const textTracker = new StreamTextTracker()
      const thinkingChannel = new StreamTextChannel()
      for await (const event of stream)
      {
        if (signal?.aborted) return
        collector.add(event)
        const chunk = streamChunkFrom(event, textTracker, thinkingChannel)
        if (chunk) yield chunk
      }
      const final = collector.finish()
      const billingUsage = billingUsageFrom(final)
      if (billingUsage)
      {
        yield {
          message: { role: 'assistant', content: '' },
          done: false,
          billingUsage,
        }
      }
      if (signal?.aborted) return
      const missing = textTracker.recoverMissing(final)
      const terminal = finalChunkFrom(
        final,
        request.model,
        textTracker.finish(final)
      )
      if (missing)
        yield { message: { role: 'assistant', content: missing }, done: false }
      yield terminal
    }
    catch (err)
    {
      if (
        err instanceof OpenAI.APIError &&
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
