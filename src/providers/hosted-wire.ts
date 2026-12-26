// src/providers/hosted-wire.ts
// sdk-free request and result policy shared by both hosted adapters

import {
  InferenceConnectionError,
  MALFORMED_TOOL_ARGUMENTS_KEY,
  type ChatRequest,
  type HostedEffort,
} from '../types/inference.js'
import { ellipsize } from '../utils/ellipsize.js'
import { toErrorMessage } from '../utils/errors.js'
import {
  htmlErrorSummary,
  isHtmlBody,
  isTlsErrorCode,
  transportCause,
} from '../utils/transport-errors.js'
import { sanitizeUntrustedLine } from '../utils/untrusted-text.js'
import { supportedEffort } from './config.js'

const DEFAULT_MAX_OUTPUT_TOKENS = 16_000
// reasoning cannot be fully disabled and its tokens count against the output
// cap, so tiny utility calls such as session titles run at the lowest effort
// with room left to reason before the visible answer
const SHORT_REQUEST_TOKENS = 1_024
const MIN_MAX_OUTPUT_TOKENS = 2_048
const MAX_HOSTED_ERROR_CHARS = 512
const STREAM_ERROR_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENOTFOUND',
  'EPIPE',
  'ETIMEDOUT',
])

// covers every attempt of one model list or lookup, so a short retry still fits
export const HOSTED_LOOKUP_TIMEOUT_MS = 5_000

export const INTERRUPTED_TOOL_RESULT = 'Error: Tool call interrupted'

// the provider refused the key, so the router must read it again
export class RejectedKeyError extends Error
{}

function logToStderr(...args: unknown[]): void
{
  console.error(...args)
}

// stdout carries ACP messages & exec JSON, and SDK debug logs hold prompts
export const SDK_LOGGER = {
  error: logToStderr,
  warn: logToStderr,
  info: logToStderr,
  debug: logToStderr,
}

export interface HostedOutputBudget
{
  // sent as the provider's output token cap
  maxOutputTokens: number
  // true for tiny utility calls that should run at the lowest effort
  shortRequest: boolean
}

export function hostedOutputBudget(request: ChatRequest): HostedOutputBudget
{
  const requested =
    request.num_predict && request.num_predict > 0
      ? request.num_predict
      : DEFAULT_MAX_OUTPUT_TOKENS
  return {
    maxOutputTokens: Math.max(requested, MIN_MAX_OUTPUT_TOKENS),
    shortRequest: requested < SHORT_REQUEST_TOKENS,
  }
}

// the effort to send for one request, or undefined to send none. --no-think &
// tiny utility calls ask for the least, whatever the session or config says
export function hostedRequestEffort(
  request: ChatRequest,
  configured: HostedEffort,
  levels: readonly HostedEffort[]
): HostedEffort | undefined
{
  const { think, effort } = request
  if (think === false || hostedOutputBudget(request).shortRequest)
  {
    return supportedEffort('low', levels)
  }
  const requested = typeof think === 'string' ? think : (effort ?? configured)
  return supportedEffort(requested, levels)
}

// stable id for a call that history stored without a provider id
export function syntheticCallId(messageIndex: number, callIndex: number)
{
  return `coral_${messageIndex}_${callIndex}`
}

// a tool result with no pending call to pair with travels as plain text
export function orphanToolResultText(
  toolName: string | undefined,
  content: string
): string
{
  return `Tool result (${toolName ?? 'unknown'}):\n${content}`
}

// a 4xx other than a timeout is refused before any tokens are billed
export function isBillingRejectedStatus(status: number | undefined): boolean
{
  return status !== undefined && status >= 400 && status < 500 && status !== 408
}

// a completed call whose arguments are not one JSON object keeps its place
// in the round but carries only the marker, so it gets a tool error unrun
export function malformedArguments(
  provider: string,
  toolName: string
): Record<string, unknown>
{
  return {
    [MALFORMED_TOOL_ARGUMENTS_KEY]: `${provider} sent malformed arguments for ${toolName}; the call was not run`,
  }
}

// clean and bound raw API error messages, replacing HTML proxy pages with title
export function formatHostedApiErrorMessage(
  message: string,
  status?: number
): string
{
  const prefix = status !== undefined ? `${status} ` : ''
  const body =
    prefix && message.startsWith(prefix)
      ? message.slice(prefix.length)
      : message
  if (isHtmlBody(body)) return `${prefix}${htmlErrorSummary(body, status)}`
  return ellipsize(
    sanitizeUntrustedLine(message),
    MAX_HOSTED_ERROR_CHARS,
    '...'
  )
}

// preserve the provider's 403 reason cleaned and cut instead of guessing credits
export function formatPermissionDeniedError(
  provider: string,
  rawReason: string | null | undefined,
  fallbackMessage: string,
  status?: number
): Error
{
  const prefix = status !== undefined ? `${status} ` : '403 '
  const stripped = fallbackMessage.startsWith(prefix)
    ? fallbackMessage.slice(prefix.length)
    : fallbackMessage
  const candidate =
    typeof rawReason === 'string' && rawReason.trim()
      ? rawReason
      : stripped.startsWith('status code (no body)')
        ? ''
        : stripped
  if (!candidate.trim())
  {
    return new Error(
      `${provider} denied access (403); check API credits and model access`
    )
  }
  const reason = isHtmlBody(candidate)
    ? htmlErrorSummary(candidate, status ?? 403)
    : ellipsize(sanitizeUntrustedLine(candidate), MAX_HOSTED_ERROR_CHARS, '...')
  return new Error(`${provider} denied access (403): ${reason}`)
}

export function hostedConnectionDetail(err: unknown): string
{
  const base = sanitizeUntrustedLine(toErrorMessage(err))
  const { detail } = transportCause(err)
  if (!detail || base.includes(detail))
  {
    return ellipsize(base, MAX_HOSTED_ERROR_CHARS, '...')
  }
  return ellipsize(`${base} (${detail})`, MAX_HOSTED_ERROR_CHARS, '...')
}

// wrap raw mid-stream socket drops that bypass SDK APIConnectionError
export function hostedStreamConnectionError(
  provider: string,
  err: unknown
): InferenceConnectionError | undefined
{
  const { code, detail } = transportCause(err)
  const isTerminated = err instanceof TypeError && err.message === 'terminated'
  const isFetchFailed =
    err instanceof TypeError && err.message === 'fetch failed'
  const hasNetCode =
    code !== undefined &&
    (code.startsWith('UND_ERR_') ||
      isTlsErrorCode(code) ||
      STREAM_ERROR_CODES.has(code))
  if (!isTerminated && !isFetchFailed && !hasNetCode) return undefined
  if (isTerminated)
  {
    const suffix = detail ? ` (${detail})` : ''
    return new InferenceConnectionError(
      `Cannot reach the ${provider} API: connection closed mid-stream${suffix}`,
      { cause: err }
    )
  }
  return new InferenceConnectionError(
    `Cannot reach the ${provider} API: ${hostedConnectionDetail(err)}`,
    { cause: err }
  )
}

/**
 * Tracks streamed text or thinking across provider content blocks so each new
 * non-empty block starts after a paragraph break without adding extra blank lines.
 */
export class StreamTextChannel
{
  private activeKey: string | undefined
  private pendingSeparator = false
  private trailingNewlines = 0
  private readonly emittedKeys = new Set<string>()

  get emitted(): boolean
  {
    return this.emittedKeys.size > 0
  }

  hasEmitted(key: string): boolean
  {
    return this.emittedKeys.has(key)
  }

  // defer the separator until non-empty text arrives so empty blocks add nothing
  startBlock(key: string): void
  {
    if (this.emitted) this.pendingSeparator = true
    this.activeKey = key
  }

  // return text to yield, prefixed with a paragraph break when starting a new block
  push(key: string, text: string): string
  {
    if (!text) return ''
    if (
      this.emitted &&
      this.activeKey !== undefined &&
      this.activeKey !== key
    )
    {
      this.pendingSeparator = true
    }
    this.activeKey = key
    this.emittedKeys.add(key)

    let prefix = ''
    if (this.pendingSeparator)
    {
      this.pendingSeparator = false
      const leading = text.startsWith('\n\n')
        ? 2
        : text.startsWith('\n')
          ? 1
          : 0
      prefix = '\n'.repeat(Math.max(0, 2 - this.trailingNewlines - leading))
    }

    const combined = prefix + text
    if (combined.endsWith('\n\n')) this.trailingNewlines = 2
    else if (combined.endsWith('\n'))
    {
      this.trailingNewlines =
        combined.length === 1 ? Math.min(2, this.trailingNewlines + 1) : 1
    }
    else this.trailingNewlines = 0
    return combined
  }
}
