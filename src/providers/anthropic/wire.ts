// src/providers/anthropic/wire.ts
// map Coral chat requests and responses onto the Anthropic Messages API

import type {
  BetaContentBlock,
  BetaContentBlockParam,
  BetaMessage,
  BetaMessageParam,
  BetaMessageStreamParams,
  BetaTool,
  BetaToolResultBlockParam,
} from '@anthropic-ai/sdk/resources/beta/messages/messages'
import type {
  ChatRequest,
  ChatResponse,
  HostedEffort,
  ModelRequestMessage,
  OllamaToolCall,
  ProviderState,
} from '../../types/inference.js'
import type { BillingUsage } from '../../types/session-cost.js'
import { isPlainObject } from '../../utils/guards.js'
import {
  hostedOutputBudget,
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

// these stops cut generation at a token limit, so the turn is truncated
const TRUNCATED_STOP_REASONS = new Set<BetaMessage['stop_reason']>([
  'max_tokens',
  'model_context_window_exceeded',
])

// only these stops leave every tool_use block whole
const COMPLETE_STOP_REASONS = new Set<BetaMessage['stop_reason']>([
  'end_turn',
  'tool_use',
  'stop_sequence',
])

type UserBlock = BetaContentBlockParam

function effortFor(
  think: ChatRequest['think'],
  configured: HostedEffort,
  shortRequest: boolean
): HostedEffort
{
  // thinking cannot be disabled on current Claude models, so off means low
  if (think === false || shortRequest) return 'low'
  if (think === 'low' || think === 'medium' || think === 'high') return think
  return configured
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
  const items = state.items as BetaContentBlockParam[]
  // a turn of reasoning alone is not a valid assistant message to replay
  const visible = items.some(
    (item) => item.type === 'text' || item.type === 'tool_use'
  )
  return visible ? items : undefined
}

function rebuiltAssistantBlocks(
  message: ModelRequestMessage,
  messageIndex: number
): BetaContentBlockParam[]
{
  const blocks: BetaContentBlockParam[] = []
  if (message.content.trim())
  {
    blocks.push({ type: 'text', text: message.content })
  }
  message.tool_calls?.forEach((call, callIndex) =>
  {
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
  model: string
): { system: string; messages: BetaMessageParam[] }
{
  const systemParts: string[] = []
  const turns: BetaMessageParam[] = []
  let pendingToolIds: string[] = []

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

  // every tool_use needs a result before the next assistant turn
  const closePendingTools = () =>
  {
    if (pendingToolIds.length === 0) return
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

  messages.forEach((message, index) =>
  {
    if (message.role === 'system')
    {
      if (turns.length === 0) systemParts.push(message.content)
      else if (message.content.trim())
      {
        userBlocks().push({ type: 'text', text: message.content })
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
      if (content.startsWith('Error:')) result.is_error = true
      userBlocks().push(result)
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
    const blocks =
      replayableItems(message, model) ?? rebuiltAssistantBlocks(message, index)
    if (blocks.length === 0) return
    turns.push({ role: 'assistant', content: blocks })
    pendingToolIds = toolUseIds(blocks)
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
  effort: HostedEffort
): BetaMessageStreamParams
{
  const { system, messages } = toAnthropicMessages(
    request.messages,
    request.model
  )
  const tools = toAnthropicTools(request.tools)
  const { maxOutputTokens, shortRequest } = hostedOutputBudget(request)
  return {
    model: request.model,
    max_tokens: maxOutputTokens,
    ...(system ? { system } : {}),
    messages,
    ...(tools.length > 0 ? { tools } : {}),
    // summarized display keeps the model's reasoning visible in the TUI
    thinking: {
      type: 'adaptive',
      display: 'summarized',
      block_binding: { prefix_mismatch_behavior: 'drop_block' },
    },
    output_config: {
      effort: effortFor(request.think, request.effort ?? effort, shortRequest),
    },
    cache_control: { type: 'ephemeral' },
    fallbacks: 'default',
    betas: ANTHROPIC_BETAS,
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
    items: structuredClone(content),
  }
}

export function billingUsageFrom(message: BetaMessage): BillingUsage
{
  const usage = message.usage
  const long = usage.cache_creation?.ephemeral_1h_input_tokens ?? 0
  return {
    model: `anthropic/${message.model}`,
    serviceTier:
      usage.speed === 'fast' ? 'fast' : (usage.service_tier ?? 'standard'),
    inputTokens: usage.input_tokens,
    cacheReadTokens: usage.cache_read_input_tokens ?? 0,
    cacheWriteShortTokens: (usage.cache_creation_input_tokens ?? 0) - long,
    cacheWriteLongTokens: long,
    outputTokens: usage.output_tokens,
  }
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
  // a token-limit cut reports `length` and carries no calls, since the SDK
  // partial-parses an unfinished input; other unfinished stops fail outright
  const truncated = TRUNCATED_STOP_REASONS.has(message.stop_reason)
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
    ...(truncated ? { done_reason: 'length' } : {}),
    prompt_eval_count: usage.input_tokens + cacheRead + cacheWrite,
    eval_count: usage.output_tokens,
    cached_prompt_count: cacheRead,
    cache_write_count: usage.cache_creation_input_tokens ?? undefined,
    dropped_thinking_count: dropped,
  }
}
