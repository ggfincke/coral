// src/tui/run/status-line.ts
// run stage labels & two-sided status rows

import wrapAnsi from 'wrap-ansi'
import type { TokenUsage } from '../../agent/contracts.js'
import type { RunStage } from './run-stage.js'
import { sanitizeUntrustedText } from '../transcript/sanitize.js'
import { visibleWidth } from '../wrap.js'

// truncate an ANSI-styled string to a visible column budget, preserving codes
function truncateToWidth(text: string, width: number): string
{
  if (width <= 0) return ''
  if (visibleWidth(text) <= width) return text
  return (
    wrapAnsi(text, width, { hard: true, trim: false, wordWrap: false }).split(
      '\n'
    )[0] ?? ''
  )
}

// fixed-label stages; 'idle' and unmapped values fall through to 'ready'
const STAGE_LABELS: Partial<Record<RunStage, string>> = {
  waiting: 'waiting for model',
  thinking: 'thinking',
  responding: 'responding',
  compacting: 'compacting context',
}

export function describeRunStage(stage: RunStage): string
{
  const label = STAGE_LABELS[stage]
  if (label) return label
  if (stage.startsWith('tool:'))
  {
    return `running ${sanitizeUntrustedText(stage.slice(5))}`
  }
  return 'ready'
}

export interface ContextGauge
{
  context: number
  // drawn as ~: Coral's own count instead of the server's
  contextEstimated: boolean
}

// what one request filled, from the server's count when it sent a usable one
export function requestContext(usage: TokenUsage): ContextGauge
{
  const measured = !usage.missingPromptTokens && usage.promptTokens > 0
  return {
    context: measured ? usage.promptTokens : usage.contextTokens,
    contextEstimated: !measured,
  }
}

// what the next request starts from. only an accepted answer w/ both counts
// covers the history; pass none after a cancel, failure or config change
export function idleContext(
  estimatedTokens: number,
  answer?: TokenUsage
): ContextGauge
{
  const measured =
    answer !== undefined &&
    !requestContext(answer).contextEstimated &&
    !answer.missingCompletionTokens &&
    answer.completionTokens > 0
  return {
    context: measured
      ? answer.promptTokens + answer.completionTokens
      : estimatedTokens,
    contextEstimated: !measured,
  }
}

export function buildStatusLine(
  left: string,
  right: string,
  width: number
): string
{
  // nothing to keep clear of, so the left may use every column
  if (!right) return truncateToWidth(left, width)
  const rightVisible = visibleWidth(right)

  // reserve room for the right segment + a single-space gap, then fit the left
  const leftBudget = Math.max(width - rightVisible - 1, 0)
  const leftFitted = truncateToWidth(left, leftBudget)
  const leftVisible = visibleWidth(leftFitted)

  const gap = Math.max(width - leftVisible - rightVisible, 1)
  const line = leftFitted + ' '.repeat(gap) + right

  // final guard for very narrow widths where the right segment alone overflows
  return truncateToWidth(line, width)
}
