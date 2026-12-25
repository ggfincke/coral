// src/tui/transcript/expansion.ts
// expandable tool-output state & per-kind collapse budgets

import { trimTrailingHighSurrogate } from '../../utils/ellipsize.js'
import { pluralize } from '../../utils/pluralize.js'
import { sanitizeUntrustedText } from '../../utils/untrusted-text.js'
import type { OutputBlock } from './types.js'

// default collapsed view: bash keeps its historical 30 lines, MCP results
// stay tighter since their payloads are rarely line-oriented
const BASH_BUDGET_LINES = 30
const DEFAULT_BUDGET_LINES = 30
const MCP_BUDGET_LINES = 15
// long lines count too: a one-line JSON payload can fill a thousand rows;
// slack avoids adding a whole footer row just to hide a few trailing chars
const BUDGET_CHARS_PER_LINE = 200
const BUDGET_CHAR_SLACK = 200

export function toolResultBudgetLines(toolName: string): number
{
  if (toolName.startsWith('mcp__')) return MCP_BUDGET_LINES
  if (toolName === 'bash') return BASH_BUDGET_LINES
  return DEFAULT_BUDGET_LINES
}

// same answer as split('\n').length > max, but stops scanning at max + 1
// lines; App runs this for every tool result on every render
function hasMoreLinesThan(text: string, max: number): boolean
{
  let lines = 1
  let at = text.indexOf('\n')
  while (at !== -1)
  {
    lines += 1
    if (lines > max) return true
    at = text.indexOf('\n', at + 1)
  }
  return lines > max
}

function exceedsBudget(text: string, lines: number): boolean
{
  return (
    text.length > lines * BUDGET_CHARS_PER_LINE + BUDGET_CHAR_SLACK ||
    hasMoreLinesThan(text, lines)
  )
}

// the newline that ends most output would otherwise count as a hidden line
export const dropFinalNewline = (text: string): string =>
  text.replace(/\n$/, '')

// budgets count sanitized text, so a cut never lands inside an escape sequence
const cleanBody = (content: string): string =>
  dropFinalNewline(sanitizeUntrustedText(content))

const EXPANDABLE = new WeakMap<OutputBlock, boolean>()

export function isExpandableBlock(block: OutputBlock): boolean
{
  if (block.type !== 'tool_result') return false
  const budget = toolResultBudgetLines(block.toolName)
  // sanitizing only shortens, so a result that fits raw needs no closer look
  if (!exceedsBudget(block.content, budget)) return false
  let expandable = EXPANDABLE.get(block)
  if (expandable === undefined)
  {
    expandable = exceedsBudget(cleanBody(block.content), budget)
    EXPANDABLE.set(block, expandable)
  }
  return expandable
}

// expansion lives in a WeakMap keyed by block identity: indices shift on
// every rebuild so identity-keying is the only stable handle; blocks are
// TUI-only values that never persist, and restored sessions start collapsed
const EXPANDED_RESULTS = new WeakMap<OutputBlock, true>()

// bumps on every toggle so a joined-rows cache can key on expansion state
// without walking every block
let expansionRevision = 0

export function toolResultExpansionRevision(): number
{
  return expansionRevision
}

// flip the newest expandable block's expansion state; returns it or null when
// the transcript has no tool results yet
export function toggleNewestToolResult(
  blocks: readonly OutputBlock[]
): OutputBlock | null
{
  for (let i = blocks.length - 1; i >= 0; i--)
  {
    const block = blocks[i]
    if (block && isExpandableBlock(block))
    {
      if (EXPANDED_RESULTS.has(block))
      {
        EXPANDED_RESULTS.delete(block)
      }
      else
      {
        EXPANDED_RESULTS.set(block, true)
      }
      expansionRevision += 1
      return block
    }
  }

  return null
}

export function isNewestToolResultExpanded(
  blocks: readonly OutputBlock[]
): boolean
{
  for (let i = blocks.length - 1; i >= 0; i--)
  {
    const block = blocks[i]
    if (block && isExpandableBlock(block))
    {
      return EXPANDED_RESULTS.has(block)
    }
  }

  return false
}

// internal read used by the formatter; 0 = collapsed/non-tool blocks so the
// line cache key only varies when expansion actually changes rendering
export function toolResultExpansionKey(block: OutputBlock): 0 | 1
{
  return block.type === 'tool_result' && EXPANDED_RESULTS.has(block) ? 1 : 0
}

// a forced (pager) view renders exactly like a manually expanded one, so it
// shares that cache slot instead of growing the per-block key space
export function toolResultCacheKey(
  block: OutputBlock,
  forceExpanded: boolean
): 0 | 1
{
  if (forceExpanded && block.type === 'tool_result') return 1
  return toolResultExpansionKey(block)
}

export interface CollapsedResultView
{
  text: string
  // lines hidden while collapsed; 0 too when only characters were cut
  hiddenLines: number
  expanded: boolean
}

// render-time truncation for one tool result: collapsed views apply the
// per-kind budget w/ a count-carrying suffix; expanded views pass through
export function resolveToolResultView(
  block: OutputBlock,
  forceExpanded = false
): CollapsedResultView
{
  if (block.type !== 'tool_result')
  {
    return { text: '', hiddenLines: 0, expanded: false }
  }

  const expanded = forceExpanded || toolResultExpansionKey(block) === 1
  if (expanded) return { text: block.content, hiddenLines: 0, expanded: true }

  if (!isExpandableBlock(block))
  {
    return { text: block.content, hiddenLines: 0, expanded: false }
  }

  const budget = toolResultBudgetLines(block.toolName)
  const body = cleanBody(block.content)
  const lines = body.split('\n')
  const total = lines.length
  const charBudget = budget * BUDGET_CHARS_PER_LINE
  const byLines = lines.slice(0, budget).join('\n')
  let shown = byLines
  if (byLines.length > charBudget + BUDGET_CHAR_SLACK)
  {
    shown = trimTrailingHighSurrogate(byLines.slice(0, charBudget))
    if (shown.endsWith('\n')) shown = shown.slice(0, -1)
  }
  const hiddenLines = total - shown.split('\n').length
  const hidden =
    hiddenLines > 0
      ? pluralize(hiddenLines, 'more line')
      : pluralize(body.length - shown.length, 'more character')
  return { text: `${shown}\n… (${hidden})`, hiddenLines, expanded: false }
}
