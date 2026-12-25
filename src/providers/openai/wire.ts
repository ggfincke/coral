// src/providers/openai/wire.ts
// map Coral chat requests and responses onto the OpenAI Responses API

import type {
  FunctionTool,
  Response,
  ResponseInputItem,
  ResponseCreateParamsStreaming,
  ResponseOutputItem,
  ResponseReasoningItem,
  ResponseStreamEvent,
} from 'openai/resources/responses/responses'
import type { ReasoningEffort } from 'openai/resources/shared'
import type {
  ChatRequest,
  ChatResponse,
  HostedEffort,
  Model,
  ModelRequestMessage,
  OllamaToolCall,
  ProviderState,
} from '../../types/inference.js'
import type { BillingUsage } from '../../types/session-cost.js'
import { isPlainObject } from '../../utils/guards.js'
import { tryParseJson } from '../../utils/json.js'
import {
  hostedOutputBudget,
  INTERRUPTED_TOOL_RESULT,
  malformedArguments,
  orphanToolResultText,
  StreamTextChannel,
  syntheticCallId,
} from '../hosted-wire.js'

export const OPENAI_PROVIDER = 'openai'

interface OpenAIModelLimits
{
  contextLength: number
  maxOutputTokens: number
}

// the Models API reports no window, so known families carry their published
// limits and anything else gets a conservative default
const MODEL_LIMITS: readonly [RegExp, OpenAIModelLimits][] = [
  [/^gpt-6/, { contextLength: 1_050_000, maxOutputTokens: 128_000 }],
  [/^gpt-5/, { contextLength: 400_000, maxOutputTokens: 128_000 }],
]
const FALLBACK_LIMITS: OpenAIModelLimits = {
  contextLength: 128_000,
  maxOutputTokens: 32_000,
}

// only these reasoning models accept effort `none`
const NO_REASONING_MODELS = /^(gpt-6\.1-terra|gpt-6-luna)/

// hide audio, image, embedding, and search variants from the chat picker
const CHAT_MODEL = /^gpt-\d/
const NON_CHAT_MODEL = /audio|realtime|transcribe|tts|image|search|embedding/

export function openAIModelLimits(model: string): OpenAIModelLimits
{
  return (
    MODEL_LIMITS.find(([pattern]) => pattern.test(model))?.[1] ??
    FALLBACK_LIMITS
  )
}

export function isOpenAIChatModel(
  id: string,
  shutdownDate?: string | null,
  now = Date.now()
): boolean
{
  if (!CHAT_MODEL.test(id) || NON_CHAT_MODEL.test(id)) return false
  if (!shutdownDate) return true
  const shutdown = Date.parse(shutdownDate)
  return Number.isNaN(shutdown) || shutdown > now
}

export function toOpenAIModel(id: string): Model
{
  return { name: id, model: id }
}

function effortFor(
  think: ChatRequest['think'],
  configured: HostedEffort,
  model: string,
  shortRequest: boolean
): ReasoningEffort
{
  if (think === false || shortRequest)
  {
    return NO_REASONING_MODELS.test(model) ? 'none' : 'low'
  }
  if (think === 'low' || think === 'medium' || think === 'high') return think
  return configured
}

// replay encrypted reasoning only into the model that produced it
function replayableReasoning(
  message: ModelRequestMessage,
  model: string
): ResponseInputItem[]
{
  const state = message.providerState
  if (!state || state.provider !== OPENAI_PROVIDER || state.model !== model)
  {
    return []
  }
  return state.items as ResponseInputItem[]
}

// flatten Coral history into Responses input items: leading system text
// becomes `instructions`, later system text becomes developer messages, and
// tool results pair with function calls by position
export function toOpenAIInput(
  messages: readonly ModelRequestMessage[],
  model: string
): { instructions: string; input: ResponseInputItem[] }
{
  const instructions: string[] = []
  const input: ResponseInputItem[] = []
  let pendingCallIds: string[] = []
  const deferredSystems: string[] = []
  let seenConversation = false

  // hold later system notes until the round's function_call_output items are in
  const flushDeferredSystems = () =>
  {
    for (const content of deferredSystems)
    {
      input.push({ role: 'developer', content })
    }
    deferredSystems.length = 0
  }

  // every function call needs an output before the next model turn
  const closePendingCalls = () =>
  {
    for (const callId of pendingCallIds)
    {
      input.push({
        type: 'function_call_output',
        call_id: callId,
        output: INTERRUPTED_TOOL_RESULT,
      })
    }
    pendingCallIds = []
    flushDeferredSystems()
  }

  messages.forEach((message, index) =>
  {
    if (message.role === 'system')
    {
      if (!seenConversation) instructions.push(message.content)
      else if (message.content.trim())
      {
        if (pendingCallIds.length > 0) deferredSystems.push(message.content)
        else input.push({ role: 'developer', content: message.content })
      }
      return
    }
    seenConversation = true

    if (message.role === 'tool')
    {
      const callId = pendingCallIds.shift()
      const output = message.content || '(no output)'
      if (callId === undefined)
      {
        input.push({
          role: 'user',
          content: orphanToolResultText(message.tool_name, output),
        })
        return
      }
      input.push({ type: 'function_call_output', call_id: callId, output })
      if (pendingCallIds.length === 0) flushDeferredSystems()
      return
    }

    closePendingCalls()
    if (message.role === 'user')
    {
      if (message.content.trim())
      {
        input.push({ role: 'user', content: message.content })
      }
      return
    }

    input.push(...replayableReasoning(message, model))
    if (message.content.trim())
    {
      input.push({ role: 'assistant', content: message.content })
    }
    message.tool_calls?.forEach((call, callIndex) =>
    {
      const callId = call.id ?? syntheticCallId(index, callIndex)
      input.push({
        type: 'function_call',
        call_id: callId,
        name: call.function.name,
        arguments: JSON.stringify(call.function.arguments),
      })
      pendingCallIds.push(callId)
    })
  })
  closePendingCalls()

  return { instructions: instructions.join('\n\n'), input }
}

function toOpenAITools(tools: ChatRequest['tools']): FunctionTool[]
{
  return (tools ?? []).map((tool) => ({
    type: 'function',
    name: tool.function.name,
    description: tool.function.description,
    parameters: tool.function.parameters,
    strict: false,
  }))
}

export function toOpenAIRequest(
  request: ChatRequest,
  effort: HostedEffort
): Omit<ResponseCreateParamsStreaming, 'stream'>
{
  const { instructions, input } = toOpenAIInput(request.messages, request.model)
  const tools = toOpenAITools(request.tools)
  const { maxOutputTokens, shortRequest } = hostedOutputBudget(request)
  return {
    model: request.model,
    ...(instructions ? { instructions } : {}),
    input,
    ...(tools.length > 0 ? { tools } : {}),
    max_output_tokens: maxOutputTokens,
    reasoning: {
      effort: effortFor(
        request.think,
        request.effort ?? effort,
        request.model,
        shortRequest
      ),
      summary: 'auto',
    },
    // stateless: OpenAI keeps nothing, so reasoning returns encrypted for replay
    store: false,
    include: ['reasoning.encrypted_content'],
  }
}

/**
 * Keeps the latest response while raw stream events pass by. Event types it
 * does not know are skipped, so a new one from OpenAI cannot fail a turn.
 */
export class ResponseCollector
{
  private latest: Response | undefined
  private readonly started = new Set<number>()
  private readonly finished = new Map<number, ResponseOutputItem>()

  add(event: ResponseStreamEvent): void
  {
    switch (event.type)
    {
      case 'response.output_item.added':
        this.started.add(event.output_index)
        break
      case 'response.output_item.done':
        this.finished.set(event.output_index, event.item)
        break
      case 'response.created':
      case 'response.queued':
      case 'response.in_progress':
      case 'response.completed':
      case 'response.failed':
      case 'response.incomplete':
        this.latest = event.response
        break
      case 'error':
        throw new Error(`OpenAI stream failed: ${event.message}`)
    }
  }

  // the last event may leave out the output that its item events already gave
  finish(): Response
  {
    const response = this.latest
    if (!response) throw new Error('OpenAI ended the stream without a response')
    if (response.output as unknown) return response
    const lost = [...this.started].some((index) => !this.finished.has(index))
    if (lost && response.status === 'completed')
    {
      throw new Error('OpenAI completed a response with unfinished output')
    }
    const output = [...this.finished]
      .sort(([left], [right]) => left - right)
      .map(([, item]) => item)
    return { ...response, output }
  }
}

// a call still streaming when the response ended is never whole, so only
// finished items become calls
function toolCallsFrom(response: Response): OllamaToolCall[]
{
  return response.output.flatMap((item) =>
  {
    if (item.type !== 'function_call') return []
    if (item.status !== undefined && item.status !== 'completed') return []
    const parsed = tryParseJson(item.arguments)
    const args = isPlainObject(parsed)
      ? parsed
      : malformedArguments('OpenAI model', item.name)
    return [
      {
        id: item.call_id,
        type: 'function' as const,
        function: { name: item.name, arguments: args },
      },
    ]
  })
}

function refusalFrom(response: Response): string | undefined
{
  for (const item of response.output)
  {
    if (item.type !== 'message') continue
    for (const part of item.content)
    {
      if (part.type === 'refusal') return part.refusal
    }
  }
  return undefined
}

// keep encrypted reasoning items; text and calls rebuild from Coral history
function providerStateFrom(
  response: Response,
  model: string
): ProviderState | undefined
{
  const reasoning = response.output.filter(
    (item): item is ResponseReasoningItem =>
      item.type === 'reasoning' && Boolean(item.encrypted_content)
  )
  if (reasoning.length === 0) return undefined
  return {
    provider: OPENAI_PROVIDER,
    model,
    items: structuredClone(reasoning),
  }
}

// input totals include reads and writes; reasoning is already part of output
export function billingUsageFrom(response: Response): BillingUsage | undefined
{
  const usage = response.usage
  if (!usage) return undefined
  const details = usage.input_tokens_details
  const reads = details?.cached_tokens ?? 0
  const writes = details?.cache_write_tokens ?? 0
  const rawDetails: unknown = details
  const split = isPlainObject(rawDetails)
    ? rawDetails.cache_write_tokens_details
    : undefined
  const long =
    isPlainObject(split) && typeof split.ttl_12h_tokens === 'number'
      ? split.ttl_12h_tokens
      : 0
  return {
    model: `openai/${response.model}`,
    serviceTier: response.service_tier ?? 'default',
    inputTokens: usage.input_tokens - reads - writes,
    cacheReadTokens: reads,
    // use the default 30m lifetime when no split is returned
    cacheWriteShortTokens: writes - long,
    cacheWriteLongTokens: long,
    outputTokens: usage.output_tokens,
  }
}

// the stream resolves on any clean end, so every status other than completed
// or an output-limit cut is a failed turn; returns true for that cut
function checkTerminalStatus(response: Response): boolean
{
  if (response.status === 'completed') return false
  if (response.status === 'failed')
  {
    const detail = response.error?.message
    throw new Error(`OpenAI response failed${detail ? `: ${detail}` : ''}`)
  }
  if (response.status === 'incomplete')
  {
    const reason = response.incomplete_details?.reason
    if (reason === 'max_output_tokens') return true
    if (reason === 'content_filter')
    {
      throw new Error('OpenAI content filter stopped this response')
    }
    throw new Error(
      `OpenAI response is incomplete (${reason ?? 'no reason given'})`
    )
  }
  throw new Error(
    `OpenAI response ended unfinished (${response.status ?? 'no status'})`
  )
}

// recover visible text when a response finished without streaming text deltas
export function outputTextFrom(response: Response): string
{
  const channel = new StreamTextChannel()
  const parts: string[] = []
  response.output.forEach((item, outputIndex) =>
  {
    if (item.type !== 'message') return
    item.content.forEach((part, contentIndex) =>
    {
      if (part.type === 'output_text' && part.text)
      {
        parts.push(channel.push(`${outputIndex}:${contentIndex}`, part.text))
      }
    })
  })
  return parts.join('')
}

// translate a finished response into Coral's single terminal stream chunk
export function finalChunkFrom(
  response: Response,
  model: string
): ChatResponse
{
  const refusal = refusalFrom(response)
  if (refusal) throw new Error(`OpenAI model refused this request: ${refusal}`)

  // a token-limit cut reports `length` and carries no calls
  const truncated = checkTerminalStatus(response)
  const toolCalls = truncated ? [] : toolCallsFrom(response)
  const usage = response.usage
  const providerState = providerStateFrom(response, model)
  return {
    message: {
      role: 'assistant',
      content: '',
      ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
      ...(providerState ? { providerState } : {}),
    },
    done: true,
    ...(truncated ? { done_reason: 'length' } : {}),
    prompt_eval_count: usage?.input_tokens,
    eval_count: usage?.output_tokens,
    cached_prompt_count: usage?.input_tokens_details?.cached_tokens,
    cache_write_count: usage?.input_tokens_details?.cache_write_tokens,
  }
}
