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
import type { HostedProviderSettings } from '../config.js'
import {
  isBillingRejectedStatus,
  RejectedKeyError,
  SDK_LOGGER,
} from '../hosted-wire.js'
import {
  billingUsageFrom,
  finalChunkFrom,
  isOpenAIChatModel,
  openAIModelLimits,
  ResponseCollector,
  toOpenAIModel,
  toOpenAIRequest,
} from './wire.js'

// always passed, or OPENAI_BASE_URL would send the key & prompts elsewhere
const OFFICIAL_BASE_URL = 'https://api.openai.com/v1'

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
    return new Error(
      'OpenAI denied access (403); check the key has API credits'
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
      `Cannot reach the OpenAI API: ${err.message}`
    )
  }
  if (err instanceof OpenAI.APIError)
  {
    return new Error(`OpenAI API error ${err.status ?? ''}: ${err.message}`)
  }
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
      for await (const event of stream)
      {
        if (signal?.aborted) return
        collector.add(event)
        if (event.type === 'response.output_text.delta' && event.delta)
        {
          yield {
            message: { role: 'assistant', content: event.delta },
            done: false,
          }
        }
        else if (
          event.type === 'response.reasoning_summary_text.delta' &&
          event.delta
        )
        {
          yield {
            message: { role: 'assistant', content: '', thinking: event.delta },
            done: false,
          }
        }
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
      yield finalChunkFrom(final, request.model)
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
