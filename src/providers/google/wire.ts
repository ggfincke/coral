// src/providers/google/wire.ts
// map Coral history and streamed replies onto Gemini content parts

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
import { hostedEffortLevels } from '../config.js'
import {
  formatHostedApiErrorMessage,
  hostedOutputBudget,
  hostedRequestEffort,
  INTERRUPTED_TOOL_RESULT,
  malformedArguments,
  orphanToolResultText,
  StreamTextChannel,
  syntheticCallId,
} from '../hosted-wire.js'

export const GOOGLE_PROVIDER = 'google'

const NON_CHAT_MODEL =
  /(?:^|-)(?:image|tts|audio|live|transcribe|translate|embedding|robotics|omni|decision|computer-use|nano-banana|deep-research|streaming)(?:-|$)/
const HIDDEN_MODELS = new Set([
  'gemini-4-argon',
  'gemini-3.7-flash',
  'gemini-3.5-flash',
  'gemini-3.1-flash-lite-preview',
  'gemini-4-helium',
])

export function isGoogleChatModel(
  id: string,
  supportedGenerationMethods?: readonly string[]
): boolean
{
  return (
    id.startsWith('gemini-') &&
    !id.startsWith('gemini-2.') &&
    !id.endsWith('-latest') &&
    !HIDDEN_MODELS.has(id) &&
    !NON_CHAT_MODEL.test(id) &&
    (supportedGenerationMethods?.includes('generateContent') ?? true)
  )
}

interface FunctionCall
{
  id: string
  name: string
  args: Record<string, unknown>
}

interface TextPart
{
  text: string
  thought?: boolean
  thoughtSignature?: string
}

interface CallPart
{
  functionCall: FunctionCall
  thoughtSignature?: string
}

type ModelPart = TextPart | CallPart

interface ResponsePart
{
  functionResponse: {
    id: string
    name: string
    response: { output: string } | { error: string }
  }
}

interface Content
{
  role: 'user' | 'model'
  parts: (ModelPart | ResponsePart)[]
}

function isModelPart(part: unknown): part is ModelPart
{
  if (!isPlainObject(part)) return false
  if ('thoughtSignature' in part && typeof part.thoughtSignature !== 'string')
    return false
  if ('text' in part)
  {
    return (
      typeof part.text === 'string' &&
      (part.thought === undefined || typeof part.thought === 'boolean')
    )
  }
  const call = part.functionCall
  return (
    isPlainObject(call) &&
    typeof call.id === 'string' &&
    !!call.id &&
    typeof call.name === 'string' &&
    !!call.name &&
    isPlainObject(call.args)
  )
}

// one bad part invalidates the whole replay, since losing a call shifts results
function replayableItems(
  message: ModelRequestMessage,
  model: string
): ModelPart[] | undefined
{
  const state = message.providerState
  if (
    state?.provider !== GOOGLE_PROVIDER ||
    state.model !== model ||
    !Array.isArray(state.items) ||
    !state.items.every(isModelPart) ||
    !state.items.some(
      (part) =>
        'functionCall' in part ||
        part.thoughtSignature !== undefined ||
        (!part.thought && part.text.trim())
    )
  )
    return undefined
  return state.items
}

function assistantParts(
  message: ModelRequestMessage,
  model: string,
  index: number,
  allowTools: boolean
): ModelPart[]
{
  const replay = allowTools && replayableItems(message, model)
  if (replay) return replay
  const parts: ModelPart[] = []
  if (message.content.trim()) parts.push({ text: message.content })
  message.tool_calls?.forEach((call, callIndex) =>
  {
    const { name, arguments: args } = call.function
    if (!allowTools)
    {
      parts.push({ text: `[Called tool ${name} with ${JSON.stringify(args)}]` })
      return
    }
    parts.push({
      functionCall: {
        id: call.id || syntheticCallId(index, callIndex),
        name,
        args,
      },
      ...(callIndex === 0 && {
        thoughtSignature: 'skip_thought_signature_validator',
      }),
    })
  })
  return parts
}

function responsePart(
  { id, name }: FunctionCall,
  content = INTERRUPTED_TOOL_RESULT
): ResponsePart
{
  const response = parseStoredToolResult(content).isError
    ? { error: content }
    : { output: content }
  return { functionResponse: { id, name, response } }
}

// keep the entire round's results ahead of any notes interleaved with them
export function toGoogleContents(
  messages: readonly ModelRequestMessage[],
  model: string,
  allowTools = true
)
{
  const system: TextPart[] = []
  const contents: Content[] = []
  const pending: FunctionCall[] = []
  const notes: TextPart[] = []

  const append = (role: Content['role'], ...parts: Content['parts']) =>
  {
    if (!parts.length) return
    const last = contents.at(-1)
    if (last?.role === role) last.parts.push(...parts)
    else contents.push({ role, parts })
  }

  const closeRound = () =>
  {
    for (const call of pending) append('user', responsePart(call))
    pending.length = 0
    append('user', ...notes)
    notes.length = 0
  }

  messages.forEach((message, index) =>
  {
    const { role, content } = message
    if (role === 'system')
    {
      if (content.trim())
        (contents.length ? notes : system).push({ text: content })
      return
    }
    if (role === 'tool')
    {
      const call = pending.shift()
      const output = content || '(no output)'
      if (call) append('user', responsePart(call, output))
      else
      {
        closeRound()
        append('user', {
          text: orphanToolResultText(message.tool_name, output),
        })
      }
      return
    }
    if (role === 'user')
    {
      if (!content.trim()) return
      closeRound()
      append('user', { text: content })
      return
    }
    const parts = assistantParts(message, model, index, allowTools)
    if (!parts.length) return
    closeRound()
    append('model', ...parts)
    // a repaired Coral tool name can differ from the original signed call
    for (const part of parts)
      if ('functionCall' in part) pending.push(part.functionCall)
  })
  closeRound()
  if (contents[0]?.role !== 'user')
    contents.unshift({
      role: 'user',
      parts: [{ text: '(conversation resumed)' }],
    })
  return {
    contents,
    ...(system.length && { systemInstruction: { parts: system } }),
  }
}

export function toGoogleRequest(
  request: ChatRequest,
  configured: HostedEffort
)
{
  const functionDeclarations = (request.tools ?? []).map(
    ({ function: tool }) => ({
      name: tool.name,
      description: tool.description,
      parametersJsonSchema: tool.parameters,
    })
  )
  const allowTools = functionDeclarations.length > 0
  const effort = hostedRequestEffort(
    request,
    configured,
    hostedEffortLevels(GOOGLE_PROVIDER, request.model)
  )
  return {
    ...toGoogleContents(request.messages, request.model, allowTools),
    store: false,
    ...(allowTools && { tools: [{ functionDeclarations }] }),
    generationConfig: {
      // the cap includes thinking, even when no summary is returned
      maxOutputTokens: Math.max(
        32_768,
        hostedOutputBudget(request).maxOutputTokens
      ),
      ...(effort && {
        thinkingConfig: {
          includeThoughts: true,
          thinkingLevel: effort.toUpperCase(),
        },
      }),
    },
  }
}

interface UsageMetadata
{
  promptTokenCount?: number
  cachedContentTokenCount?: number
  candidatesTokenCount?: number
  thoughtsTokenCount?: number
  serviceTier?: string
}

interface GoogleMessage
{
  parts: ModelPart[]
  calls: OllamaToolCall[]
  modelVersion?: string
  usageMetadata?: UsageMetadata
  finishReason?: string
  blockReason?: string
}

function isUsageMetadata(value: unknown): value is UsageMetadata
{
  if (!isPlainObject(value)) return false
  return (
    (value.serviceTier === undefined ||
      typeof value.serviceTier === 'string') &&
    [
      value.promptTokenCount,
      value.cachedContentTokenCount,
      value.candidatesTokenCount,
      value.thoughtsTokenCount,
    ].every(
      (count) =>
        count === undefined ||
        (typeof count === 'number' && Number.isSafeInteger(count) && count >= 0)
    )
  )
}

// keep only the fields Coral replays, so a field or part kind Google adds later
// cannot fail a reply that is already billed. a signature can come w/o text
function textPartFrom(part: Record<string, unknown>): TextPart
{
  const { text, thought, thoughtSignature } = part
  return {
    text: typeof text === 'string' ? text : '',
    ...(thought === true && { thought }),
    ...(typeof thoughtSignature === 'string' && { thoughtSignature }),
  }
}

// unsigned text arrives as deltas, but signatures bind to exact part boundaries
function storeText(parts: ModelPart[], part: TextPart): void
{
  if (part.thoughtSignature !== undefined)
  {
    parts.push(part)
    return
  }
  if (part.thought || !part.text) return
  const last = parts.at(-1)
  if (last && 'text' in last && last.thoughtSignature === undefined)
    last.text += part.text
  else parts.push({ text: part.text })
}

/**
 * Collects one Gemini candidate while streaming its visible and thinking text.
 * The caller settles billing before checking whether any calls can run.
 */
export class GoogleMessageCollector
{
  private readonly message: GoogleMessage = { parts: [], calls: [] }
  private readonly text = new StreamTextChannel()
  private readonly thinking = new StreamTextChannel()

  constructor(private readonly messageIndex = 0)
  {}

  add(event: unknown): ChatResponse[]
  {
    if (!isPlainObject(event)) throw new Error('Invalid Google stream event')
    const { usageMetadata, modelVersion, promptFeedback, error } = event
    if (usageMetadata !== undefined)
      this.message.usageMetadata = isUsageMetadata(usageMetadata)
        ? usageMetadata
        : undefined
    // the last frame from Carbon can name an unpriced model, so keep the first
    if (typeof modelVersion === 'string')
      this.message.modelVersion ??= modelVersion
    if (isPlainObject(error))
    {
      const detail =
        error.message ?? error.status ?? error.code ?? 'unknown error'
      throw new Error(
        `Google stream error: ${formatHostedApiErrorMessage(String(detail))}`
      )
    }
    if (isPlainObject(promptFeedback) && promptFeedback.blockReason)
      this.message.blockReason = String(promptFeedback.blockReason)
    const candidate = Array.isArray(event.candidates) && event.candidates[0]
    if (!isPlainObject(candidate)) return []
    const { finishReason, content } = candidate
    if (typeof finishReason === 'string')
    {
      const previous = this.message.finishReason
      if (previous && previous !== finishReason)
        throw new Error(
          `Conflicting Google finish reasons: ${formatHostedApiErrorMessage(previous + ', ' + finishReason)}`
        )
      this.message.finishReason = finishReason
    }
    if (!isPlainObject(content) || content.parts === undefined) return []
    if (!Array.isArray(content.parts))
      throw new Error('Invalid Google content parts')
    const chunks: ChatResponse[] = []
    for (const raw of content.parts)
    {
      if (!isPlainObject(raw)) continue
      if (isPlainObject(raw.functionCall))
      {
        this.addCall(raw.functionCall, raw.thoughtSignature)
        continue
      }
      const part = textPartFrom(raw)
      storeText(this.message.parts, part)
      if (!part.text) continue
      const key = String(this.message.calls.length)
      const delta = part.thought
        ? { content: '', thinking: this.thinking.push(key, part.text) }
        : { content: this.text.push(key, part.text) }
      chunks.push({ message: { role: 'assistant', ...delta }, done: false })
    }
    return chunks
  }

  private addCall(call: Record<string, unknown>, signature: unknown): void
  {
    // a tool without parameters can be called w/o args
    const { name, args = {} } = call
    if (typeof name !== 'string' || !name)
      throw new Error('Google sent a function call without a name')
    const { calls, parts } = this.message
    const id =
      typeof call.id === 'string' && call.id
        ? call.id
        : syntheticCallId(this.messageIndex, calls.length)
    calls.push({
      id,
      type: 'function',
      function: {
        name,
        arguments: isPlainObject(args)
          ? args
          : malformedArguments('Google', name),
      },
    })
    parts.push({
      functionCall: {
        id,
        name,
        args: isPlainObject(args) ? args : {},
      },
      ...(typeof signature === 'string' && { thoughtSignature: signature }),
    })
  }

  finish(): GoogleMessage
  {
    return this.message
  }
}

function outputTokens(usage?: UsageMetadata): number
{
  return (usage?.candidatesTokenCount ?? 0) + (usage?.thoughtsTokenCount ?? 0)
}

export function billingUsageFrom(
  message: GoogleMessage,
  model: string
): BillingUsage | undefined
{
  const usage = message.usageMetadata
  if (!usage) return undefined
  const cached = usage.cachedContentTokenCount ?? 0
  const tier = usage.serviceTier?.toLowerCase()
  const served = message.modelVersion?.replace(/^models\//, '')
  return {
    model: `google/${served?.startsWith('gemini-') ? served : model}`,
    serviceTier: !tier || tier === 'unspecified' ? 'standard' : tier,
    inputTokens: (usage.promptTokenCount ?? 0) - cached,
    cacheReadTokens: cached,
    cacheWriteShortTokens: 0,
    cacheWriteLongTokens: 0,
    outputTokens: outputTokens(usage),
    // counts are running totals, so a reply cut before its end has only a floor
    ...(!message.finishReason && !message.blockReason && { incomplete: true }),
  }
}

function providerStateFrom(
  parts: ModelPart[],
  model: string
): ProviderState | undefined
{
  if (!parts.some((part) => part.thoughtSignature !== undefined))
    return undefined
  return { provider: GOOGLE_PROVIDER, model, items: structuredClone(parts) }
}

export function finalChunkFrom(
  message: GoogleMessage,
  model: string
): ChatResponse
{
  const { finishReason, blockReason, usageMetadata, calls, parts } = message
  if (blockReason)
    throw new Error(
      `Google blocked the prompt (${formatHostedApiErrorMessage(blockReason)})`
    )
  if (!finishReason)
    throw new Error('Google ended the stream without a finish reason')
  const truncated =
    finishReason === 'MAX_TOKENS' || finishReason === 'CONTINUATION'
  if (!truncated && finishReason !== 'STOP')
    throw new Error(
      `Google ended unfinished (${formatHostedApiErrorMessage(finishReason)})`
    )

  // a cut call must neither run now nor resurface when this turn is replayed
  const state = providerStateFrom(
    truncated ? parts.filter((part) => 'text' in part) : parts,
    model
  )
  return {
    message: {
      role: 'assistant',
      content: '',
      ...(!truncated && calls.length > 0 && { tool_calls: calls }),
      ...(state && { providerState: state }),
    },
    done: true,
    ...(truncated && { done_reason: 'length' }),
    prompt_eval_count: usageMetadata?.promptTokenCount,
    eval_count: outputTokens(usageMetadata),
    cached_prompt_count: usageMetadata?.cachedContentTokenCount ?? 0,
  }
}
