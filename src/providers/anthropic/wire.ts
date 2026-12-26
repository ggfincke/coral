// src/providers/anthropic/wire.ts
// map Coral chat requests and responses onto the Anthropic Messages API

import type {
  BetaContentBlock,
  BetaContentBlockParam,
  BetaFallbackMessageIterationUsage,
  BetaMessage,
  BetaMessageIterationUsage,
  BetaMessageParam,
  BetaMessageStreamParams,
  BetaRawContentBlockDelta,
  BetaRawMessageDeltaEvent,
  BetaRawMessageStreamEvent,
  BetaTool,
  BetaToolResultBlockParam,
} from '@anthropic-ai/sdk/resources/beta/messages/messages'
import type { ModelCapabilities } from '@anthropic-ai/sdk/resources/models'
import type {
  ChatRequest,
  ChatResponse,
  HostedEffort,
  ModelRequestMessage,
  OllamaToolCall,
  ProviderState,
} from '../../types/inference.js'
import type { BillingUsage } from '../../types/session-cost.js'
import { parseStoredToolResult } from '../../types/tool-result.js'
import { isPlainObject } from '../../utils/guards.js'
import { tryParseJson } from '../../utils/json.js'
import { HOSTED_EFFORTS } from '../config.js'
import {
  hostedOutputBudget,
  hostedRequestEffort,
  INTERRUPTED_TOOL_RESULT,
  malformedArguments,
  orphanToolResultText,
  syntheticCallId,
} from '../hosted-wire.js'

export const ANTHROPIC_PROVIDER = 'anthropic'

// refusal fallback routes by category on the server; thinking binding lets
// history edits drop stale reasoning instead of failing the request
export const ANTHROPIC_BETAS = [
  'server-side-fallback-2026-07-01',
  'thinking-binding-controls-2026-08-01',
]

// only these stops leave every tool_use block whole
const COMPLETE_STOP_REASONS = new Set<BetaMessage['stop_reason']>([
  'end_turn',
  'tool_use',
  'stop_sequence',
])

type UserBlock = BetaContentBlockParam

export function anthropicEffortLevels(
  capabilities: ModelCapabilities
): HostedEffort[]
{
  const { effort } = capabilities
  return effort?.supported
    ? HOSTED_EFFORTS.filter((level) => effort[level]?.supported)
    : []
}

function reasoningOptions(
  request: ChatRequest,
  configured: HostedEffort,
  capabilities?: ModelCapabilities
): Pick<BetaMessageStreamParams, 'thinking' | 'output_config'>
{
  const thinking = capabilities?.thinking
  const options: Pick<BetaMessageStreamParams, 'thinking' | 'output_config'> =
    {}
  if (request.think === false && thinking?.types?.disabled?.supported)
    options.thinking = { type: 'disabled' }
  else if (
    !capabilities ||
    (thinking?.supported && thinking.types?.adaptive?.supported)
  )
  {
    options.thinking = {
      type: 'adaptive',
      display: 'summarized',
      block_binding: { prefix_mismatch_behavior: 'drop_block' },
    }
  }
  const effort = hostedRequestEffort(
    request,
    configured,
    capabilities ? anthropicEffortLevels(capabilities) : HOSTED_EFFORTS
  )
  if (effort) options.output_config = { effort }
  return options
}

// older sessions can contain blank text or non-object inputs. keep each call
// in place so its result still pairs by position, without changing signed blocks
function replayBlocks(items: readonly unknown[]): BetaContentBlockParam[]
{
  const blocks: BetaContentBlockParam[] = []
  for (const block of items as BetaContentBlockParam[])
  {
    if (!isPlainObject(block)) continue
    if (
      block.type === 'text' &&
      (typeof block.text !== 'string' || !block.text.trim())
    )
      continue
    blocks.push(
      block.type === 'tool_use' && !isPlainObject(block.input)
        ? { ...block, input: {} }
        : block
    )
  }
  return blocks
}

// replay signed blocks only into the conversation and model that made them
function replayableItems(
  message: ModelRequestMessage,
  model: string
): BetaContentBlockParam[] | undefined
{
  const state = message.providerState
  if (
    !state ||
    state.provider !== ANTHROPIC_PROVIDER ||
    state.model !== model ||
    state.items.length === 0
  )
  {
    return undefined
  }
  const items = replayBlocks(state.items)
  // a turn of reasoning alone is not a valid assistant message to replay
  const visible = items.some(
    (item) => item.type === 'text' || item.type === 'tool_use'
  )
  return visible ? items : undefined
}

function rebuiltAssistantBlocks(
  message: ModelRequestMessage,
  messageIndex: number,
  allowTools = true
): BetaContentBlockParam[]
{
  const blocks: BetaContentBlockParam[] = []
  if (message.content.trim())
  {
    blocks.push({ type: 'text', text: message.content })
  }
  message.tool_calls?.forEach((call, callIndex) =>
  {
    if (!allowTools)
    {
      blocks.push({
        type: 'text',
        text: `[Called tool ${call.function.name} with ${JSON.stringify(call.function.arguments)}]`,
      })
      return
    }
    blocks.push({
      type: 'tool_use',
      id: call.id ?? syntheticCallId(messageIndex, callIndex),
      name: call.function.name,
      input: call.function.arguments,
    })
  })
  return blocks
}

function toolUseIds(blocks: readonly BetaContentBlockParam[]): string[]
{
  return blocks.flatMap((block) =>
    block.type === 'tool_use' ? [block.id] : []
  )
}

// convert Coral's flat role history into alternating Anthropic turns: leading
// system text lifts into `system`, later system text and tool results join the
// adjacent user turn, and tool results pair with calls by position
export function toAnthropicMessages(
  messages: readonly ModelRequestMessage[],
  model: string,
  allowTools = true
): { system: string; messages: BetaMessageParam[] }
{
  const systemParts: string[] = []
  const turns: BetaMessageParam[] = []
  let pendingToolIds: string[] = []
  const deferredSystems: string[] = []

  const userBlocks = (): UserBlock[] =>
  {
    const last = turns.at(-1)
    if (last?.role === 'user' && Array.isArray(last.content))
    {
      return last.content
    }
    const content: UserBlock[] = []
    turns.push({ role: 'user', content })
    return content
  }

  // hold later system notes until the round's tool_result blocks are in
  const flushDeferredSystems = () =>
  {
    if (deferredSystems.length === 0) return
    const blocks = userBlocks()
    for (const text of deferredSystems)
    {
      blocks.push({ type: 'text', text })
    }
    deferredSystems.length = 0
  }

  // every tool_use needs a result before the next assistant turn
  const closePendingTools = () =>
  {
    if (pendingToolIds.length > 0)
    {
      const blocks = userBlocks()
      for (const id of pendingToolIds)
      {
        blocks.push({
          type: 'tool_result',
          tool_use_id: id,
          content: INTERRUPTED_TOOL_RESULT,
          is_error: true,
        })
      }
      pendingToolIds = []
    }
    flushDeferredSystems()
  }

  messages.forEach((message, index) =>
  {
    if (message.role === 'system')
    {
      if (turns.length === 0) systemParts.push(message.content)
      else if (message.content.trim())
      {
        if (pendingToolIds.length > 0) deferredSystems.push(message.content)
        else userBlocks().push({ type: 'text', text: message.content })
      }
      return
    }

    if (message.role === 'tool')
    {
      const id = pendingToolIds.shift()
      const content = message.content || '(no output)'
      if (id === undefined)
      {
        userBlocks().push({
          type: 'text',
          text: orphanToolResultText(message.tool_name, content),
        })
        return
      }
      const result: BetaToolResultBlockParam = {
        type: 'tool_result',
        tool_use_id: id,
        content,
      }
      if (parseStoredToolResult(content).isError) result.is_error = true
      userBlocks().push(result)
      if (pendingToolIds.length === 0) flushDeferredSystems()
      return
    }

    if (message.role === 'user')
    {
      closePendingTools()
      if (message.content.trim())
      {
        userBlocks().push({ type: 'text', text: message.content })
      }
      return
    }

    closePendingTools()
    const blocks = allowTools
      ? (replayableItems(message, model) ??
        rebuiltAssistantBlocks(message, index, true))
      : rebuiltAssistantBlocks(message, index, false)
    if (blocks.length === 0) return
    turns.push({ role: 'assistant', content: blocks })
    pendingToolIds = allowTools ? toolUseIds(blocks) : []
  })
  closePendingTools()

  // the API requires a leading user turn
  if (turns[0]?.role !== 'user')
  {
    turns.unshift({
      role: 'user',
      content: [{ type: 'text', text: '(conversation resumed)' }],
    })
  }

  return { system: systemParts.join('\n\n'), messages: turns }
}

function toAnthropicTools(tools: ChatRequest['tools']): BetaTool[]
{
  return (tools ?? []).map((tool) => ({
    name: tool.function.name,
    description: tool.function.description,
    input_schema: tool.function.parameters as BetaTool['input_schema'],
  }))
}

export function toAnthropicRequest(
  request: ChatRequest,
  effort: HostedEffort,
  capabilities?: ModelCapabilities
): BetaMessageStreamParams
{
  const tools = toAnthropicTools(request.tools)
  const { system, messages } = toAnthropicMessages(
    request.messages,
    request.model,
    tools.length > 0
  )
  const { maxOutputTokens } = hostedOutputBudget(request)
  const hasSystem = system.trim().length > 0
  // pin tools & system so prunes past the 20-block lookback keep them cached
  const cachedTools =
    !hasSystem && tools.length > 0
      ? tools.map((tool, index) =>
          index === tools.length - 1
            ? { ...tool, cache_control: { type: 'ephemeral' as const } }
            : tool
        )
      : tools
  return {
    model: request.model,
    max_tokens: maxOutputTokens,
    ...(hasSystem
      ? {
          system: [
            {
              type: 'text' as const,
              text: system,
              cache_control: { type: 'ephemeral' as const },
            },
          ],
        }
      : {}),
    messages,
    ...(cachedTools.length > 0 ? { tools: cachedTools } : {}),
    ...reasoningOptions(request, effort, capabilities),
    cache_control: { type: 'ephemeral' },
    fallbacks: 'default',
    betas: ANTHROPIC_BETAS,
  }
}

// citations & server-side compaction are never asked for, so not kept
function applyBlockDelta(
  block: BetaContentBlock,
  delta: BetaRawContentBlockDelta,
  toolJson: string[] | undefined
): void
{
  if (delta.type === 'text_delta' && block.type === 'text')
    block.text += delta.text
  else if (delta.type === 'thinking_delta' && block.type === 'thinking')
    block.thinking += delta.thinking
  else if (delta.type === 'signature_delta' && block.type === 'thinking')
    block.signature = delta.signature
  else if (delta.type === 'input_json_delta') toolJson?.push(delta.partial_json)
}

// token counts here are totals that replace the ones from the message start
function applyMessageDelta(
  message: BetaMessage,
  event: BetaRawMessageDeltaEvent
): void
{
  message.stop_reason = event.delta.stop_reason
  message.stop_details = event.delta.stop_details
  message.input_transformations =
    event.input_transformations ?? message.input_transformations
  const { usage } = message
  usage.iterations = event.usage.iterations ?? usage.iterations
  usage.output_tokens = event.usage.output_tokens
  usage.input_tokens = event.usage.input_tokens ?? usage.input_tokens
  usage.cache_creation_input_tokens =
    event.usage.cache_creation_input_tokens ?? usage.cache_creation_input_tokens
  usage.cache_read_input_tokens =
    event.usage.cache_read_input_tokens ?? usage.cache_read_input_tokens
}

/**
 * Reassembles a Claude message from raw SSE events without eagerly parsing
 * tool arguments, so broken JSON becomes a per-call error and usage is kept.
 */
export class AnthropicMessageCollector
{
  private message: BetaMessage | undefined
  private stopped = false
  private readonly blocks = new Map<number, BetaContentBlock>()
  private readonly toolJson = new Map<number, string[]>()

  add(event: BetaRawMessageStreamEvent): void
  {
    switch (event.type)
    {
      case 'message_start':
        if (this.message && !this.stopped)
        {
          throw new Error('Anthropic sent message_start before message_stop')
        }
        this.message = {
          ...event.message,
          usage: { ...event.message.usage },
        }
        this.blocks.clear()
        this.toolJson.clear()
        this.stopped = false
        break
      case 'content_block_start':
      {
        if (!this.message) break
        const block = structuredClone(event.content_block)
        this.blocks.set(event.index, block)
        if (block.type === 'fallback')
        {
          this.message.model = block.to.model
          // message_delta updates cache totals but never the first hop's TTLs
          this.message.usage.cache_creation = null
        }
        if (block.type === 'tool_use') this.toolJson.set(event.index, [])
        break
      }
      case 'content_block_delta':
      {
        if (!this.message) break
        const block = this.blocks.get(event.index)
        if (block)
          applyBlockDelta(block, event.delta, this.toolJson.get(event.index))
        break
      }
      case 'message_delta':
        if (this.message) applyMessageDelta(this.message, event)
        break
      case 'message_stop':
        if (this.message) this.stopped = true
        break
    }
  }

  finish(): BetaMessage
  {
    if (!this.message)
    {
      throw new Error('Anthropic ended the stream without a message')
    }
    if (!this.stopped)
    {
      throw new Error('Anthropic ended the stream before message_stop')
    }
    const content = [...this.blocks]
      .sort(([left], [right]) => left - right)
      .map(([index, block]) =>
      {
        const json = this.toolJson.get(index)?.join('')
        return block.type === 'tool_use' && json
          ? { ...block, input: tryParseJson(json) ?? null }
          : block
      })
    return { ...this.message, content }
  }
}

// a model that declined mid-turn leaves calls & signed thinking that must be
// neither run nor sent back; its text stays because the user already saw it
function acceptedContent(message: BetaMessage): BetaContentBlock[]
{
  const lastFallback = message.content.findLastIndex(
    (block) => block.type === 'fallback'
  )
  return message.content.filter(
    (block, index) =>
      index >= lastFallback ||
      block.type === 'text' ||
      block.type === 'fallback'
  )
}

function toolCallsFrom(content: readonly BetaContentBlock[]): OllamaToolCall[]
{
  return content.flatMap((block) =>
  {
    if (block.type !== 'tool_use') return []
    const input: unknown = block.input
    const args = isPlainObject(input)
      ? input
      : malformedArguments('Claude', block.name)
    return [
      {
        id: block.id,
        type: 'function' as const,
        function: { name: block.name, arguments: args },
      },
    ]
  })
}

// keep the exact response blocks only when they carry signed reasoning that
// a rebuilt turn could not reproduce
function providerStateFrom(
  message: BetaMessage,
  model: string
): ProviderState | undefined
{
  const content = acceptedContent(message)
  const signed = content.some(
    (block) => block.type === 'thinking' || block.type === 'redacted_thinking'
  )
  if (!signed) return undefined
  return {
    provider: ANTHROPIC_PROVIDER,
    model,
    items: structuredClone(replayBlocks(content)),
  }
}

type AttemptUsage =
  | BetaMessage['usage']
  | BetaMessageIterationUsage
  | BetaFallbackMessageIterationUsage

// before output, only these categories are billed. missing metadata leaves
// the subtotal open, while an explicit null means no named category
function billedRefusal(output: number, category: string | null | undefined)
{
  if (output > 0) return true
  if (output !== 0 || category === undefined) return undefined
  return (
    category === 'bio' ||
    category === 'frontier_llm' ||
    category === 'reasoning_extraction'
  )
}

function attemptUsage(
  model: string,
  serviceTier: string,
  usage: AttemptUsage
): BillingUsage
{
  const long = usage.cache_creation?.ephemeral_1h_input_tokens ?? 0
  return {
    model: `anthropic/${model}`,
    serviceTier,
    inputTokens: usage.input_tokens,
    cacheReadTokens: usage.cache_read_input_tokens ?? 0,
    cacheWriteShortTokens:
      usage.cache_creation?.ephemeral_5m_input_tokens ??
      (usage.cache_creation_input_tokens ?? 0) - long,
    cacheWriteLongTokens: long,
    outputTokens: usage.output_tokens,
  }
}

export function billingUsageFrom(message: BetaMessage): BillingUsage
{
  const { usage } = message
  const tier =
    usage.speed === 'fast' ? 'fast' : (usage.service_tier ?? 'standard')
  const iterations = usage.iterations ?? []
  const hops = message.content.filter((block) => block.type === 'fallback')
  // the terminal iteration identifies a fallback even without a boundary
  // block. top-level totals describe the same attempt, never an extra one
  const serving = iterations.findLast(
    (item) => item.type === 'fallback_message'
  )
  const servingModel = serving?.model ?? hops.at(-1)?.to.model ?? message.model
  const result = attemptUsage(servingModel, tier, serving ?? usage)
  if (message.stop_reason === 'refusal')
  {
    const billed = billedRefusal(
      result.outputTokens,
      message.stop_details?.category
    )
    if (billed === undefined) result.incomplete = true
    if (!billed)
    {
      result.inputTokens = 0
      result.cacheReadTokens = 0
      result.cacheWriteShortTokens = 0
      result.cacheWriteLongTokens = 0
    }
  }
  if (!serving && !hops.length) return result

  // Coral sends no server tools, so each declined hop has one message entry
  const attempts = iterations.filter((item) => item.type === 'message')
  const aligned = attempts.length === hops.length
  if (!serving?.model || !aligned) result.incomplete = true
  for (const [index, attempt] of attempts.entries())
  {
    // a missing entry must not shift the next refusal's category onto this one
    const hop = aligned
      ? hops[index]
      : hops.find((block) => block.from.model === attempt.model)
    if (!serving && (!hop || attempt.model === servingModel)) continue
    const billed = billedRefusal(attempt.output_tokens, hop?.trigger?.category)
    if (billed === false) continue
    const model = attempt.model ?? hop?.from.model
    if (!model || billed === undefined)
    {
      result.incomplete = true
      continue
    }
    result.additionalAttempts ??= []
    result.additionalAttempts.push(attemptUsage(model, tier, attempt))
  }
  return result
}

// translate a finished message into Coral's single terminal stream chunk
export function finalChunkFrom(
  message: BetaMessage,
  model: string
): ChatResponse
{
  if (message.stop_reason === 'refusal')
  {
    const category = message.stop_details?.category
    throw new Error(
      `Claude declined this request${category ? ` (${category})` : ''}`
    )
  }
  // neither limit leaves calls safe to execute
  const contextCut = message.stop_reason === 'model_context_window_exceeded'
  const truncated = contextCut || message.stop_reason === 'max_tokens'
  const toolCalls = truncated ? [] : toolCallsFrom(acceptedContent(message))
  if (!truncated && !COMPLETE_STOP_REASONS.has(message.stop_reason))
  {
    const reason = message.stop_reason ?? 'no stop reason'
    throw new Error(
      toolCalls.length > 0
        ? `Claude stopped mid tool call (${reason}); the call was not run`
        : `Claude ended unfinished (${reason})`
    )
  }

  const usage = message.usage
  const cacheRead = usage.cache_read_input_tokens ?? 0
  const cacheWrite = usage.cache_creation_input_tokens ?? 0
  const dropped = (message.input_transformations ?? []).filter(
    (entry) => entry.type === 'thinking_dropped'
  ).length
  const providerState = providerStateFrom(message, model)

  return {
    message: {
      role: 'assistant',
      content: '',
      ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
      ...(providerState ? { providerState } : {}),
    },
    done: true,
    ...(truncated
      ? { done_reason: contextCut ? 'context_length' : 'length' }
      : {}),
    prompt_eval_count: usage.input_tokens + cacheRead + cacheWrite,
    eval_count: usage.output_tokens,
    cached_prompt_count: cacheRead,
    cache_write_count: usage.cache_creation_input_tokens ?? undefined,
    dropped_thinking_count: dropped,
  }
}
