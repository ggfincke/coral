// src/agent/request/budget.ts
// model-request capacity, allocation, and overflow policy

import {
  MAX_REQUEST_PROMPT_TOKENS,
  NUM_CTX_GRANULARITY,
  MIN_NUM_CTX,
  envMaxPromptTokens,
  resolveContextConfig,
  type ContextProfileOption,
  type ResolvedContextWindow,
} from '../../config/context.js'
import { nonNegativeInteger } from '../../utils/guards.js'
import { CHARS_PER_TOKEN, MAX_TOOL_OUTPUT_CHARS } from '../../utils/limits.js'

export const MAX_RESPONSE_RESERVE_TOKENS = 16_384
export const MAX_SUMMARY_RESPONSE_RESERVE_TOKENS = 8_192
export const RESPONSE_RESERVE_FRACTION = 0.125
export const MAX_HOSTED_RESPONSE_RESERVE_TOKENS = 64_000
export const ATTACHMENT_FLEXIBLE_SHARE = 0.5
export const MAX_ATTACHMENT_TOKENS = MAX_TOOL_OUTPUT_CHARS / CHARS_PER_TOKEN
// local thinking windows reserve up to 25%, capping the floor at 4,096
const THINKING_RESERVE_FRACTION = 0.25
const THINKING_RESERVE_FLOOR_TOKENS = 4_096
// long code answers passed 4k tokens on Qwen4 w/ an almost empty prompt
const LOCAL_REPLY_TARGET = 8_192

export interface RequestBudgetCapacity
{
  // hosted windows bound the prompt alone; the response reserve sits on top
  hosted: boolean
  contextWindow: number
  responseReserve: number
  promptLimit: number
  summaryResponseReserve: number
  summaryPromptLimit: number
  // local prompt cap, set when it is what limits the prompt
  promptCap?: number
}

export interface RequestBudgetCategories
{
  systemBase: number
  projectContext: number
  storedHistory: number
  activeTurnBase: number
  activeAttachments: number
  toolDefinitions: number
  gitContext: number
  fileChanges: number
  heldReply: number
  framing: number
}

export type RequestBudgetCategory = keyof RequestBudgetCategories

export interface RequestBudgetBreakdown extends RequestBudgetCapacity
{
  categories: Readonly<RequestBudgetCategories>
  fixedPromptTokens: number
  promptTokens: number
  totalTokens: number
  remainingPromptTokens: number
  remainingContextTokens: number
  overflowTokens: number
  fits: boolean
}

export type RequestBudgetOverflowCode =
  'fixed_cost_overflow' | 'history_overflow' | 'tool_round_overflow'

const OVERFLOW_ACTIONS: Record<RequestBudgetOverflowCode, string> = {
  fixed_cost_overflow:
    'the system prompt, active tools, and current turn cannot fit; shorten the turn, disable optional MCP tools, or raise the context limit',
  history_overflow:
    'protected conversation history cannot fit; start a new session, compact earlier, or raise the context limit',
  tool_round_overflow:
    'the pending tool calls and minimum results cannot fit. No tools ran in this round. Shorten the request or raise the context limit.',
}

const PROMPT_CAP_SETTINGS = [
  'CORAL_MAX_PROMPT_TOKENS',
  'context.maxPromptTokens',
]

function addSentence(message: string, sentence: string): string
{
  return `${message}${message.endsWith('.') ? '' : '.'} ${sentence}`
}

// a window trimmed to its prompt cap grows only w/ that setting, so advice to
// raise the window has to name it
export function namePromptCap(
  message: string,
  cap?: { window: number; source: string }
): string
{
  if (!cap || !PROMPT_CAP_SETTINGS.includes(cap.source)) return message
  return addSentence(
    message,
    `The window is limited to ${cap.window} tokens by ${cap.source}.`
  )
}

// name the setting behind a prompt cap, since a larger window does not lift it
function addPromptCap(
  message: string,
  { promptCap }: RequestBudgetCapacity
): string
{
  if (promptCap === undefined) return message
  const setting =
    envMaxPromptTokens() === promptCap
      ? 'CORAL_MAX_PROMPT_TOKENS'
      : 'context.maxPromptTokens'
  return addSentence(
    message,
    `The prompt is capped at ${promptCap} tokens by ${setting}.`
  )
}

// retain failed accounting so callers can report the exact rejected snapshot
export class RequestBudgetError extends Error
{
  readonly code: RequestBudgetOverflowCode
  readonly breakdown: RequestBudgetBreakdown

  // action replaces the default cause & advice when the caller knows better
  constructor(
    code: RequestBudgetOverflowCode,
    breakdown: RequestBudgetBreakdown,
    action?: string
  )
  {
    const detail = `${breakdown.promptTokens}/${breakdown.promptLimit} prompt tokens`
    action ??= OVERFLOW_ACTIONS[code]
    super(
      addPromptCap(
        `Model request budget exceeded (${detail}): ${action}`,
        breakdown
      )
    )
    this.name = 'RequestBudgetError'
    this.code = code
    this.breakdown = breakdown
  }
}

const REQUEST_BUDGET_CATEGORIES: readonly RequestBudgetCategory[] = [
  'systemBase',
  'projectContext',
  'storedHistory',
  'activeTurnBase',
  'activeAttachments',
  'toolDefinitions',
  'gitContext',
  'fileChanges',
  'heldReply',
  'framing',
]

function normalizedWindow(contextWindow: number): number
{
  if (!Number.isFinite(contextWindow) || contextWindow <= 0) return 0
  return Math.floor(contextWindow)
}

// hosted APIs bill per token instead of stalling on local prefill, so their
// prompt is bounded by the pinned window alone and output by the model cap.
// promptScale shrinks local prompt limits into estimated-token units
export function requestBudgetCapacity(
  contextWindow: number,
  hostedOutputTokens?: number,
  maxPromptTokens = MAX_REQUEST_PROMPT_TOKENS,
  thinking = true,
  promptScale = 1
): RequestBudgetCapacity
{
  const window = normalizedWindow(contextWindow)
  if (hostedOutputTokens !== undefined)
  {
    const responseReserve = Math.max(
      1,
      Math.min(MAX_HOSTED_RESPONSE_RESERVE_TOKENS, hostedOutputTokens)
    )
    return {
      hosted: true,
      contextWindow: window,
      responseReserve,
      promptLimit: window,
      summaryResponseReserve: Math.min(
        MAX_SUMMARY_RESPONSE_RESERVE_TOKENS,
        responseReserve
      ),
      summaryPromptLimit: window,
    }
  }

  const fractionalReserve = Math.floor(window * RESPONSE_RESERVE_FRACTION)
  const thinkingReserve = thinking
    ? Math.min(
        THINKING_RESERVE_FLOOR_TOKENS,
        Math.floor(window * THINKING_RESERVE_FRACTION)
      )
    : 0
  const responseReserve = Math.max(
    1,
    Math.min(
      MAX_RESPONSE_RESERVE_TOKENS,
      Math.max(fractionalReserve, thinkingReserve)
    )
  )
  const localPromptCap =
    Number.isFinite(maxPromptTokens) && maxPromptTokens >= 1
      ? Math.floor(maxPromptTokens)
      : MAX_REQUEST_PROMPT_TOKENS
  const estimatedLimit = (tokens: number) =>
    Math.max(0, Math.floor(tokens / Math.max(promptScale, 1)))
  const promptLimit = estimatedLimit(
    Math.min(localPromptCap, window - responseReserve)
  )
  const summaryResponseReserve = Math.min(
    MAX_SUMMARY_RESPONSE_RESERVE_TOKENS,
    Math.max(1, fractionalReserve)
  )
  const summaryPromptLimit = estimatedLimit(
    Math.min(localPromptCap, window - summaryResponseReserve)
  )

  return {
    hosted: false,
    contextWindow: window,
    responseReserve,
    promptLimit,
    summaryResponseReserve,
    summaryPromptLimit,
    ...(localPromptCap <= window - responseReserve
      ? { promptCap: localPromptCap }
      : {}),
  }
}

// inventory and live sessions pin only the window their prompt cap can fill
export function effectiveWindow(
  resolved: ResolvedContextWindow,
  thinking = true
): number
{
  if (resolved.hostedOutputTokens !== undefined) return resolved.contextWindow
  const useful = usefulLocalContextWindow(resolved.maxPromptTokens, thinking)
  return Math.min(resolved.contextWindow, Math.max(MIN_NUM_CTX, useful))
}

// apply each measured tier's own prompt ceiling before comparing the windows
export function effectiveProfiles(
  cwd: string,
  resolved: ResolvedContextWindow,
  thinking = true
): ContextProfileOption[]
{
  const options = (resolved.profileOptions ?? []).map((option) =>
  {
    const window = effectiveWindow(
      {
        ...resolved,
        contextWindow: option.window,
        maxPromptTokens: resolveContextConfig(cwd, option.measuredWindow)
          .maxPromptTokens,
      },
      thinking
    )
    return { ...option, window, capped: window !== option.measuredWindow }
  })
  const middle = options.find((option) => option.profile === 'default')
  return options.filter(
    (option) => option === middle || option.window !== middle?.window
  )
}

// smallest 1,024-aligned local window whose prompt limit still reaches the
// prompt cap; any larger pinned num_ctx only allocates KV the planner never fills
export function usefulLocalContextWindow(
  maxPromptTokens = MAX_REQUEST_PROMPT_TOKENS,
  thinking = true
): number
{
  const cap =
    Number.isFinite(maxPromptTokens) && maxPromptTokens >= 1
      ? Math.floor(maxPromptTokens)
      : MAX_REQUEST_PROMPT_TOKENS
  const baseWindow = Math.min(
    Math.ceil(cap / (1 - RESPONSE_RESERVE_FRACTION)),
    cap + MAX_RESPONSE_RESERVE_TOKENS
  )
  const thinkingWindow = thinking
    ? Math.min(
        Math.ceil(cap / (1 - THINKING_RESERVE_FRACTION)),
        cap + THINKING_RESERVE_FLOOR_TOKENS
      )
    : 0
  const window = Math.max(baseWindow, thinkingWindow)
  return Math.ceil(window / NUM_CTX_GRANULARITY) * NUM_CTX_GRANULARITY
}

export function createRequestBudgetBreakdown(
  contextWindow: number,
  input: Partial<RequestBudgetCategories>,
  hostedOutputTokens?: number,
  maxPromptTokens?: number,
  thinking = true,
  promptScale = 1
): RequestBudgetBreakdown
{
  const capacity = requestBudgetCapacity(
    contextWindow,
    hostedOutputTokens,
    maxPromptTokens,
    thinking,
    promptScale
  )
  const categories = {} as RequestBudgetCategories

  for (const category of REQUEST_BUDGET_CATEGORIES)
  {
    categories[category] = nonNegativeInteger(input[category] ?? 0, category)
  }

  const promptTokens = REQUEST_BUDGET_CATEGORIES.reduce(
    (total, category) => total + categories[category],
    0
  )
  const fixedPromptTokens =
    categories.systemBase +
    categories.projectContext +
    categories.activeTurnBase +
    categories.toolDefinitions +
    categories.framing
  const totalTokens = promptTokens + capacity.responseReserve
  const contextLimit = capacity.hosted
    ? capacity.contextWindow + capacity.responseReserve
    : capacity.contextWindow
  const promptOverflow = Math.max(promptTokens - capacity.promptLimit, 0)
  const contextOverflow = Math.max(totalTokens - contextLimit, 0)
  const overflowTokens = Math.max(promptOverflow, contextOverflow)

  return {
    ...capacity,
    categories: Object.freeze(categories),
    fixedPromptTokens,
    promptTokens,
    totalTokens,
    remainingPromptTokens: Math.max(capacity.promptLimit - promptTokens, 0),
    remainingContextTokens: Math.max(contextLimit - totalTokens, 0),
    overflowTokens,
    fits: overflowTokens === 0,
  }
}

// the share of estimated tokens the server counted; undefined w/o a count.
// Ollama counts the whole prompt even when part of it was cached
export function observedPromptScale(
  breakdown: RequestBudgetBreakdown,
  observedPromptTokens: number
): number | undefined
{
  if (breakdown.promptTokens <= 0) return undefined
  if (!Number.isFinite(observedPromptTokens)) return undefined
  if (observedPromptTokens <= 0) return undefined
  // a count above the window is not a prompt the server could have evaluated
  const observed = Math.min(observedPromptTokens, breakdown.contextWindow)
  return Math.max(1, observed / breakdown.promptTokens)
}

// lend a local reply the window space its prompt leaves unused. admission &
// compaction still plan around the guaranteed reserve
export function replyTokenLimit(
  budget: RequestBudgetBreakdown,
  promptScale: number
): number
{
  if (budget.hosted) return budget.responseReserve
  const prompt = Math.ceil(budget.promptTokens * Math.max(1, promptScale))
  return Math.max(
    budget.responseReserve,
    Math.min(LOCAL_REPLY_TARGET, budget.contextWindow - prompt)
  )
}

// a reply the window cut short rather than the output cap
export function cutByContextWindow(
  breakdown: RequestBudgetBreakdown,
  promptTokens: number,
  completionTokens: number,
  replyLimit: number
): boolean
{
  // the runner stops a token or two before the window is full
  return (
    completionTokens < replyLimit &&
    promptTokens + completionTokens >= breakdown.contextWindow - 16
  )
}

// the prompt outgrew its estimate & took space reserved for the reply, so a
// replan has something to fix
export function promptAteReserve(
  breakdown: RequestBudgetBreakdown,
  promptTokens: number
): boolean
{
  return promptTokens > breakdown.contextWindow - breakdown.responseReserve
}

// tighten at once on a dense prompt, then ease back as later counts allow
export function calibratePromptScale(scale: number, observed: number): number
{
  return observed >= scale ? observed : (scale + observed) / 2
}

export function requestBudgetOverflowCode(
  breakdown: RequestBudgetBreakdown
): RequestBudgetOverflowCode
{
  return breakdown.fixedPromptTokens > breakdown.promptLimit
    ? 'fixed_cost_overflow'
    : 'history_overflow'
}

export function assertRequestBudget(
  breakdown: RequestBudgetBreakdown,
  action?: string
): void
{
  if (breakdown.fits) return
  throw new RequestBudgetError(
    requestBudgetOverflowCode(breakdown),
    breakdown,
    action
  )
}

export function attachmentAllowanceTokens(
  flexibleRemainingTokens: number
): number
{
  const remaining = Math.max(0, Math.floor(flexibleRemainingTokens))
  return Math.min(
    MAX_ATTACHMENT_TOKENS,
    Math.floor(remaining * ATTACHMENT_FLEXIBLE_SHARE)
  )
}

export function attachmentAllowanceForFixedCost(
  promptLimit: number,
  fixedPromptTokens: number
): number
{
  return attachmentAllowanceTokens(promptLimit - fixedPromptTokens)
}
