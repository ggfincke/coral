// src/agent/state/compaction.ts
// conversation compaction and summary shaping

import { findUserTurnStarts } from '../../types/undo.js'
import {
  parseStoredToolResult,
  truncationGuidance,
} from '../../types/tool-result.js'
import type { OllamaMessage } from '../../types/inference.js'
import {
  HANDOFF_HEADER,
  syntheticKindOf,
  TURN_SUMMARY_DISPLAY,
  TURN_SUMMARY_HEADER,
} from '../../types/synthetic-messages.js'
import {
  ellipsize,
  trimLeadingLowSurrogate,
  trimTrailingHighSurrogate,
} from '../../utils/ellipsize.js'
import { estimateModelRequestMessageTokens } from '../request/projection.js'

export { FROZEN_SUMMARY_MARKER } from '../../types/synthetic-messages.js'

// use a conservative context window when the live value is unknown
const DEFAULT_CONTEXT_WINDOW = 32_768

// prune old tool results after this fraction of context is used
const PRUNE_THRESHOLD = 0.75

// trigger summarization after this fraction of context is used
const SUMMARIZE_THRESHOLD = 0.9

// keep this many recent tool results during pruning
const PRUNE_PROTECT_COUNT = 6

// prune down to this fraction so the next prune waits for real growth; one
// result per round rewrites mid-history & forfeits the prefix cache every time
const PRUNE_TARGET = 0.5

// an automatic prune must free this share of context, or the next round only
// repeats it & rewrites mid-history for almost nothing
const PRUNE_MIN_FREED = 0.05

// a batch prune never gives up the newest results below this count
const PRUNE_MIN_PROTECT_COUNT = 2

// recognize only the complete bounded marker shape we generate
const PRUNE_MARKER_PREFIX = '[tool result pruned — '
const PRUNE_MARKER_SUFFIX = /, ~\d+ tokens\]$/
const PRUNE_MARKER_FIELD_MAX_CHARS = 60
const PRUNE_MARKER_MAX_CHARS = 256

// shortest a stored result is cut to when a refused prompt has to shrink
const MIN_SHORTENED_RESULT_CHARS = 400

// keep the newest reasoning field for continuity
const PRUNE_PROTECT_THINKING_COUNT = 1

// stop retrying summarization after this many consecutive failures
export const MAX_COMPACT_FAILURES = 2

// keep this many newest rounds of the active turn while the request fits
const MIN_RECENT_ROUNDS = 2

// consolidate frozen summaries after this count to bound prefix growth
export const MAX_FROZEN_SUMMARIES = 4

// require this many messages before pruning
const MIN_MESSAGES_FOR_PRUNING = 10

// require this many messages before summarization
const MIN_MESSAGES_FOR_COMPACTION = 20

// preserve this many recent messages verbatim during summarization
const MIN_RECENT_MESSAGES = 10

// compaction thresholds and retention settings
export interface CompactionConfig
{
  // token ceiling for the prune and summarize thresholds; the coordinator
  // sets it to the request prompt limit
  contextWindow: number
  // minimum recent messages to preserve verbatim
  minRecentMessages: number
  // minimum total messages before summarization triggers
  minMessagesForCompaction: number
}

// default compaction thresholds
export const DEFAULT_COMPACTION_CONFIG: CompactionConfig = {
  contextWindow: DEFAULT_CONTEXT_WINDOW,
  minRecentMessages: MIN_RECENT_MESSAGES,
  minMessagesForCompaction: MIN_MESSAGES_FOR_COMPACTION,
}

// what triggered a committed compaction transition
export type CompactionCause =
  'manual' | 'automatic' | 'hard_fit' | 'in_turn' | 'message_limit'

// result of a compaction operation
export interface CompactionResult
{
  type: 'pruned' | 'summarized' | 'trimmed'
  beforeTokens: number
  afterTokens: number
  beforeMessages: number
  afterMessages: number
  // tool results removed by this transition (pruned in place or dropped with history)
  removedToolResults?: number
  // assistant reasoning fields removed by this transition
  removedReasoning?: number
  // what triggered this compaction transition
  cause?: CompactionCause
  // why a trim ran: the stored message cap, a failed summary, or none that fits
  trimReason?: 'message_limit' | 'summary_failed' | 'summary_too_large'
}

// outcome of an explicit manual compaction request
export type ForceCompactOutcome =
  | { status: 'replaced'; result: CompactionResult }
  | { status: 'unchanged' }
  | { status: 'cancelled' }
  | { status: 'stale'; error: string }
  | { status: 'failed'; error: string }

// how one compaction operation ended; completed always means history was
// replaced, and an error is fixed wording that never quotes the conversation
export type CompactionStop =
  { status: 'completed' | 'cancelled' } | { status: 'failed'; error: string }

// estimate the token count for one message
export function estimateMessageTokens(msg: OllamaMessage): number
{
  return estimateModelRequestMessageTokens(msg)
}

// estimate the total token count for a message list
export function estimateTotalTokens(messages: OllamaMessage[]): number
{
  return messages.reduce((sum, msg) => sum + estimateMessageTokens(msg), 0)
}

// check that a fitted request leaves room before the summarize threshold
export function hasFitHeadroom(
  promptTokens: number,
  promptLimit: number
): boolean
{
  return promptTokens <= promptLimit * SUMMARIZE_THRESHOLD
}

// check whether pruning should trigger
export function shouldPrune(
  messageCount: number,
  totalTokens: number,
  config: CompactionConfig = DEFAULT_COMPACTION_CONFIG
): boolean
{
  if (messageCount < MIN_MESSAGES_FOR_PRUNING) return false
  return totalTokens > config.contextWindow * PRUNE_THRESHOLD
}

// check whether summarization should trigger from a cached estimate
export function shouldCompactByTotal(
  messageCount: number,
  totalTokens: number,
  config: CompactionConfig = DEFAULT_COMPACTION_CONFIG
): boolean
{
  if (messageCount < config.minMessagesForCompaction) return false
  return totalTokens > config.contextWindow * SUMMARIZE_THRESHOLD
}

// build a marker for a pruned tool result
function buildPruneMarker(msg: OllamaMessage): string
{
  const toolName = ellipsize(
    msg.tool_name ?? 'tool',
    PRUNE_MARKER_FIELD_MAX_CHARS
  )
  const tokens = estimateMessageTokens(msg)

  // keep a short preview for the replacement marker
  const preview = ellipsize(msg.content, PRUNE_MARKER_FIELD_MAX_CHARS)

  return `[tool result pruned — ${toolName}: ${preview}, ~${tokens} tokens]`
}

// true only for a marker written here, never for a result that starts like one
export function isPruneMarker(content: string): boolean
{
  return (
    content.length <= PRUNE_MARKER_MAX_CHARS &&
    content.startsWith(PRUNE_MARKER_PREFIX) &&
    content.slice(PRUNE_MARKER_PREFIX.length).includes(': ') &&
    PRUNE_MARKER_SUFFIX.test(content)
  )
}

// count unpruned tool results and assistant reasoning fields in removed messages
export function countRemovedContent(messages: readonly OllamaMessage[]): {
  removedToolResults: number
  removedReasoning: number
}
{
  let removedToolResults = 0
  let removedReasoning = 0
  for (const msg of messages)
  {
    if (msg.role === 'tool' && !isPruneMarker(msg.content))
    {
      removedToolResults++
    }
    else if (
      msg.role === 'assistant' &&
      (msg.thinking || msg.providerState?.items.length)
    )
    {
      removedReasoning++
    }
  }
  return { removedToolResults, removedReasoning }
}

// replace old tool results with compact markers while preserving the frozen prefix
// keep the newest protected results untouched and return a new array
export function pruneToolResults(
  messages: OllamaMessage[],
  protectCount: number = PRUNE_PROTECT_COUNT,
  startIndex = 0,
  protectActiveSkillResultsFrom = messages.length
): {
  prunedMessages: OllamaMessage[]
  prunedCount: number
  prunedThinking: number
}
{
  // find tool results outside the frozen prefix
  const toolIndices: number[] = []
  for (let i = startIndex; i < messages.length; i++)
  {
    const message = messages[i]!
    if (message.role === 'tool' && !isPruneMarker(message.content))
    {
      toolIndices.push(i)
    }
  }

  // protect the newest results by position
  const protectedSet = new Set(
    protectCount > 0 ? toolIndices.slice(-protectCount) : []
  )

  let mostRecentSkillIndex = -1
  for (let index = toolIndices.length - 1; index >= 0; index--)
  {
    const messageIndex = toolIndices[index]!
    if (messages[messageIndex]!.tool_name === 'skill')
    {
      mostRecentSkillIndex = messageIndex
      break
    }
  }

  const thinkingIndices: number[] = []
  for (let i = startIndex; i < messages.length; i++)
  {
    const message = messages[i]!
    if (
      message.role === 'assistant' &&
      (message.thinking || message.providerState?.items.length)
    )
    {
      thinkingIndices.push(i)
    }
  }
  const protectedThinking = new Set(
    thinkingIndices.slice(-PRUNE_PROTECT_THINKING_COUNT)
  )

  const isSmaller = (pruned: OllamaMessage, original: OllamaMessage) =>
    estimateMessageTokens(pruned) < estimateMessageTokens(original)

  let prunedCount = 0
  let prunedThinking = 0
  const prunedMessages: OllamaMessage[] = []

  for (let i = 0; i < messages.length; i++)
  {
    const msg = messages[i]!

    if (
      msg.role === 'tool' &&
      i >= startIndex &&
      !protectedSet.has(i) &&
      !(msg.tool_name === 'skill' && i >= protectActiveSkillResultsFrom) &&
      i !== mostRecentSkillIndex &&
      !isPruneMarker(msg.content)
    )
    {
      const marker = buildPruneMarker(msg)
      const prunedMsg: OllamaMessage = {
        role: 'tool',
        content: marker,
        tool_name: msg.tool_name,
      }

      // skip when the marker would not shrink the stored result
      if (isSmaller(prunedMsg, msg))
      {
        prunedMessages.push(prunedMsg)
        prunedCount++
      }
      else
      {
        prunedMessages.push(msg)
      }
    }
    else
    {
      if (
        msg.role === 'assistant' &&
        (msg.thinking || msg.providerState?.items.length) &&
        i >= startIndex &&
        !protectedThinking.has(i)
      )
      {
        const pruned = { ...msg }
        delete pruned.thinking
        // signed replay data embeds the pruned reasoning, so it goes too
        if (msg.providerState?.phases)
          pruned.providerState = { ...msg.providerState, items: [] }
        else delete pruned.providerState
        if (!pruned.content.trim() && !pruned.tool_calls?.length)
        {
          pruned.content = '[reasoning pruned]'
        }
        // drop opaque providerState when it does not grow the estimate;
        // plain reasoning must strictly shrink
        const keepsSavings =
          isSmaller(pruned, msg) ||
          (msg.providerState !== undefined &&
            estimateMessageTokens(pruned) <= estimateMessageTokens(msg))
        if (keepsSavings)
        {
          prunedMessages.push(pruned)
          prunedThinking++
        }
        else
        {
          prunedMessages.push(msg)
        }
      }
      else
      {
        prunedMessages.push(msg)
      }
    }
  }

  return { prunedMessages, prunedCount, prunedThinking }
}

// estimated context a batch prune aims to get back under
export function pruneTargetTokens(
  config: CompactionConfig = DEFAULT_COMPACTION_CONFIG
): number
{
  return Math.floor(config.contextWindow * PRUNE_TARGET)
}

// least an automatic prune has to free to be worth the cache it breaks
export function pruneMinimumTokens(
  config: CompactionConfig = DEFAULT_COMPACTION_CONFIG
): number
{
  return Math.max(1, Math.floor(config.contextWindow * PRUNE_MIN_FREED))
}

// drop every stored Git snapshot except the newest outside the frozen prefix;
// a prune already rewrites mid-history, so stale ones cost nothing extra to clear
export function clearStaleGitContexts(
  messages: OllamaMessage[],
  startIndex = 0
): OllamaMessage[]
{
  let newest = -1
  for (let i = messages.length - 1; i >= startIndex; i--)
  {
    if (messages[i]!.gitContext !== undefined)
    {
      newest = i
      break
    }
  }
  return messages.map((message, index) =>
  {
    if (index < startIndex || index >= newest) return message
    if (message.gitContext === undefined) return message
    const cleared = { ...message }
    delete cleared.gitContext
    return cleared
  })
}

// count the results of the round that just ran; the model has not read them
function countUnseenToolResults(
  messages: OllamaMessage[],
  startIndex: number
): number
{
  let unseen = 0
  for (
    let i = messages.length - 1;
    i >= startIndex && messages[i]!.role === 'tool';
    i--
  )
  {
    unseen++
  }
  return unseen
}

// prune once to a stored-token target, giving up protected results oldest
// first only as far as the target needs
export function pruneToolResultsToTarget(
  messages: OllamaMessage[],
  targetTokens: number,
  startIndex = 0,
  protectActiveSkillResultsFrom = messages.length
): ReturnType<typeof pruneToolResults>
{
  const unseen = countUnseenToolResults(messages, startIndex)
  const minProtectCount = Math.max(PRUNE_MIN_PROTECT_COUNT, unseen)
  let protectCount = Math.max(PRUNE_PROTECT_COUNT, unseen)
  let result = pruneToolResults(
    messages,
    protectCount,
    startIndex,
    protectActiveSkillResultsFrom
  )
  while (
    protectCount > minProtectCount &&
    estimateTotalTokens(result.prunedMessages) > targetTokens
  )
  {
    protectCount--
    result = pruneToolResults(
      messages,
      protectCount,
      startIndex,
      protectActiveSkillResultsFrom
    )
  }
  return result
}

// reserve room for the longest notice while the caller searches for a fit
export function prepareToolTruncation(
  content: string,
  maxChars: number,
  toolName?: string,
  priorOmitted = 0
)
{
  const tag = '[redacted]'
  const note = content.includes(tag) ? `\n${tag} marker in omitted output` : ''
  const gap = toolName === 'skill' ? '\n' : '\n\n'
  const marker =
    toolName === 'skill'
      ? '[skill truncated, cannot page remaining text]'
      : `[output truncated from ${content.length + priorOmitted} chars to fit request budget. ${truncationGuidance(toolName)}]`
  const maxRetainedChars = Math.max(
    0,
    Math.min(
      content.length - 1,
      maxChars - marker.length - note.length - 2 * gap.length
    )
  )

  function truncate(retainedChars = maxRetainedChars): string
  {
    const headChars = Math.ceil(retainedChars * 0.75)
    const tailChars = retainedChars - headChars
    const head = trimTrailingHighSurrogate(content.slice(0, headChars))
    const tail = trimLeadingLowSurrogate(
      content.slice(content.length - tailChars)
    )
    // a marker split by either cut also needs a replacement
    const first = note ? content.indexOf(tag, head.length - tag.length + 1) : -1
    const omitted = first >= 0 && first < content.length - tail.length
    return head + gap + marker + (omitted ? note : '') + gap + tail
  }
  return { maxRetainedChars, truncate }
}

function shortenResult(
  message: OllamaMessage,
  maxChars: number
): OllamaMessage
{
  const { content } = message
  if (content.length <= maxChars) return message
  const { truncate } = prepareToolTruncation(
    content,
    maxChars,
    message.tool_name
  )
  return { ...message, content: truncate() }
}

// cut the largest results of the newest round to one shared length that frees
// enough; null when even short stubs would not
export function shortenNewestResults(
  messages: OllamaMessage[],
  freeTokens: number,
  startIndex: number
): OllamaMessage[] | null
{
  const from = messages.length - countUnseenToolResults(messages, startIndex)
  const round = messages.slice(from)
  const before = estimateTotalTokens(round)
  const cut = (maxChars: number) =>
    round.map((message) => shortenResult(message, maxChars))
  const freesEnough = (maxChars: number) =>
    before - estimateTotalTokens(cut(maxChars)) >= freeTokens

  let low = MIN_SHORTENED_RESULT_CHARS
  let high = Math.max(...round.map((message) => message.content.length), 0)
  if (high <= low || !freesEnough(low)) return null
  while (low < high)
  {
    const middle = Math.ceil((low + high) / 2)
    if (freesEnough(middle)) low = middle
    else high = middle - 1
  }
  return [...messages.slice(0, from), ...cut(low)]
}

// mark reasoning in summaries & drop notes without changing stored messages.
// the transcript formatter reads neither thinking nor provider state
export function stripThinkingForCompaction(
  messages: OllamaMessage[]
): OllamaMessage[]
{
  return messages.map((msg) =>
  {
    if (!msg.thinking) return msg

    const marked = {
      ...msg,
      content: msg.content
        ? `[reasoning was used]\n${msg.content}`
        : '[reasoning was used]',
    }
    delete marked.thinking
    return marked
  })
}

// format messages into the summarizer transcript
// indent continuation lines so quoted text cannot start its own turn line
function indentContinuation(text: string): string
{
  return text.replace(/\r\n|[\r\n\u0085\u2028\u2029]/g, '\n  ')
}

export function formatMessagesForSummary(messages: OllamaMessage[]): string
{
  const lines: string[] = []

  for (const msg of messages)
  {
    switch (msg.role)
    {
      case 'user':
        lines.push(`User: ${indentContinuation(msg.content)}`)
        break
      case 'assistant':
        if (msg.content)
        {
          lines.push(`Assistant: ${indentContinuation(msg.content)}`)
        }
        if (msg.tool_calls?.length)
        {
          for (const call of msg.tool_calls)
          {
            lines.push(
              `  [called ${call.function.name}(${JSON.stringify(call.function.arguments)})]`
            )
          }
        }
        break
      case 'tool':
      {
        // cap long tool results before summarization; one line, so tool
        // output cannot forge a `User:` turn in the transcript
        const content = ellipsize(
          msg.content.replace(/[\s\u0085]+/g, ' ').trim(),
          300
        )
        lines.push(`  [${msg.tool_name ?? 'tool'} result] ${content}`)
        break
      }
    }
  }

  return lines.join('\n')
}

// opens every summary request; the transcript follows it
export const COMPACTION_INSTRUCTIONS = `Summarize this conversation into a structured handoff document. Another instance of you will continue the work using only this summary as context.

Use this exact format:

## Goal
What the user is trying to accomplish (1-2 sentences)

## Key Decisions & Constraints
- Important decisions made during the conversation
- Constraints or preferences the user specified

## Work Completed
- Files read, created, or modified (w/ paths)
- Commands run & their outcomes
- Problems solved

## Work In Progress / Remaining
- What still needs to be done
- Any known blockers or open questions

## Relevant Files
- List file paths that are central to the current task

Be concise but complete. Omit pleasantries. Focus on facts & state.

Conversation to summarize:

`

// build the structured handoff for the summarizer
export function buildCompactionPrompt(
  messagesToSummarize: OllamaMessage[]
): string
{
  return `${COMPACTION_INSTRUCTIONS}${formatMessagesForSummary(messagesToSummarize)}`
}

// count the system prompt and contiguous frozen summaries on restore
export function countFrozenPrefix(messages: OllamaMessage[]): number
{
  if (messages.length === 0) return 0

  let count = 1
  for (let i = 1; i < messages.length; i++)
  {
    if (syntheticKindOf(messages[i]!) === 'handoff')
    {
      count++
    }
    else
    {
      break
    }
  }

  return count
}

// move a retained result cutoff back to its assistant and all sibling results
export function alignToolRoundStart(
  messages: readonly OllamaMessage[],
  start: number,
  lowerBound = 0
): number
{
  if (messages[start]?.role !== 'tool') return start
  let firstResult = start
  while (
    firstResult > lowerBound &&
    messages[firstResult - 1]?.role === 'tool'
  )
  {
    firstResult--
  }
  const owner = messages[firstResult - 1]
  return firstResult > lowerBound &&
    owner?.role === 'assistant' &&
    owner.tool_calls?.length
    ? firstResult - 1
    : start
}

// split the live region into messages to summarize and messages to retain
// without changing the frozen prefix
export function splitForCompaction(
  messages: OllamaMessage[],
  config: CompactionConfig = DEFAULT_COMPACTION_CONFIG,
  frozenPrefixLength = 1
): { toSummarize: OllamaMessage[]; toKeep: OllamaMessage[] }
{
  const live = messages.slice(frozenPrefixLength)

  if (live.length <= config.minRecentMessages)
  {
    return { toSummarize: [], toKeep: live }
  }

  // prefer a user-message boundary so turns stay intact
  const splitTarget = live.length - config.minRecentMessages

  const starts = findUserTurnStarts(messages)
    .filter((index) => index >= frozenPrefixLength)
    .map((index) => index - frozenPrefixLength)
  let splitIndex =
    starts.find((index) => index >= splitTarget) ??
    alignToolRoundStart(live, splitTarget)
  // keep a retry or in-turn summary with the request that led to it
  if (
    live.slice(splitIndex).some((message) => message.role === 'user') &&
    !starts.includes(splitIndex)
  )
  {
    splitIndex = starts.findLast((index) => index < splitIndex) ?? 0
  }

  return {
    toSummarize: live.slice(0, splitIndex),
    toKeep: live.slice(splitIndex),
  }
}

export interface ActiveTurnSplitLimits
{
  // stored tokens the turn must give up for the request to fit
  requiredTokens: number
  // stored tokens to give up so the next compaction waits for real growth
  targetTokens: number
  // allowance for the message that replaces the dropped rounds
  replacementTokens: number
  // the newest stored round holds results the model has not read yet; when
  // false, a pending reply that is not stored yet is the newest round
  keepNewestRound: boolean
}

// pick where the kept rounds of the active turn start. cuts land only on
// assistant messages, so a call never loses its results; null saves nothing
export function splitActiveTurn(
  messages: readonly OllamaMessage[],
  activeIndex: number,
  limits: ActiveTurnSplitLimits
): { keepFrom: number; savedTokens: number } | null
{
  const cuts: number[] = []
  for (let i = activeIndex + 1; i < messages.length; i++)
  {
    if (messages[i]!.role === 'assistant') cuts.push(i)
  }
  const rounds = cuts.length + (limits.keepNewestRound ? 0 : 1)
  if (!limits.keepNewestRound) cuts.push(messages.length)

  let best: { keepFrom: number; savedTokens: number } | null = null
  let savedTokens = -limits.replacementTokens
  let next = activeIndex + 1
  for (const [index, keepFrom] of cuts.entries())
  {
    // past the recent rounds, cut only as deep as the request needs
    const fits =
      limits.requiredTokens <= 0 ||
      (best !== null && best.savedTokens >= limits.requiredTokens)
    if (fits && rounds - index < MIN_RECENT_ROUNDS) break
    for (; next < keepFrom; next++)
    {
      savedTokens += estimateMessageTokens(messages[next]!)
    }
    if (savedTokens <= 0) continue
    best = { keepFrom, savedTokens }
    if (savedTokens >= limits.targetTokens) break
  }
  return best
}

// pick where the turns kept by a drop start: the oldest go first, whole, until
// the target is met. the last cut is everything before the active turn
export function splitTurnsForDrop(
  messages: readonly OllamaMessage[],
  from: number,
  activeIndex: number,
  limits: Pick<ActiveTurnSplitLimits, 'targetTokens' | 'replacementTokens'>
): { keepFrom: number; savedTokens: number } | null
{
  const starts = new Set(findUserTurnStarts(messages))
  let savedTokens = -limits.replacementTokens
  for (let i = from; i < activeIndex; i++)
  {
    savedTokens += estimateMessageTokens(messages[i]!)
    const next = i + 1
    if (next < activeIndex && !starts.has(next)) continue
    if (next < activeIndex && savedTokens < limits.targetTokens) continue
    return savedTokens > 0 ? { keepFrom: next, savedTokens } : null
  }
  return null
}

// the reload line below, at the end of a stored turn summary
const SKILL_RELOAD_LINE =
  /\n\nSkills loaded in those steps: (.+)\. Load one again if you still need it\.$/

// split an earlier turn summary into its text & the skills it says to reload
export function readTurnSummary(
  message: OllamaMessage | undefined
): { text: string; skills: string[] } | null
{
  // a tool result or reply can quote one; only a stored summary is a user message
  if (!message || syntheticKindOf(message) !== 'summary') return null
  const separator = message.content.indexOf('\n\n')
  if (separator === -1) return null
  const body = message.content.slice(separator + 2)
  const reload = SKILL_RELOAD_LINE.exec(body)
  return reload
    ? { text: body.slice(0, reload.index), skills: reload[1]!.split(', ') }
    : { text: body, skills: [] }
}

// build the message that stands in for older rounds of the active turn;
// skill instructions leave w/ their round, so it says which ones to reload
export function buildTurnSummaryMessage(
  summary: string,
  dropped: readonly OllamaMessage[] = []
): OllamaMessage
{
  // an earlier summary among them is all that is left of its own skill calls
  const skills = new Set([
    ...dropped.flatMap((message) => readTurnSummary(message)?.skills ?? []),
    ...dropped.flatMap(
      (message, index) =>
        message.tool_calls?.flatMap((call, offset) =>
        {
          const result = dropped[index + offset + 1]
          const name = call.function.arguments?.name
          return call.function.name === 'skill' &&
            typeof name === 'string' &&
            result?.role === 'tool' &&
            result.tool_name === 'skill' &&
            !parseStoredToolResult(result.content).isError
            ? [name]
            : []
        }) ?? []
    ),
  ])
  const reload =
    skills.size > 0
      ? `\n\nSkills loaded in those steps: ${[...skills].join(', ')}. Load one again if you still need it.`
      : ''
  return {
    role: 'user',
    content: `${TURN_SUMMARY_HEADER}${summary}${reload}`,
    displayContent: TURN_SUMMARY_DISPLAY,
    syntheticKind: 'summary',
  }
}

// append a frozen summary while preserving the prefix and retained live tail
export function buildCompactedMessages(
  frozenPrefix: OllamaMessage[],
  summary: string,
  toKeep: OllamaMessage[]
): OllamaMessage[]
{
  const summaryMessage: OllamaMessage = {
    role: 'user',
    content: `${HANDOFF_HEADER}${summary}`,
    syntheticKind: 'handoff',
  }

  // keep the system message only in the frozen prefix
  const recent = toKeep.filter((m) => m.role !== 'system')

  return [...frozenPrefix, summaryMessage, ...recent]
}
