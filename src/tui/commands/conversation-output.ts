// src/tui/commands/conversation-output.ts
// format conversation, compaction, undo, redo, and task outcomes

import type { CompactionResult } from '../../agent/agent.js'
import type { TodoItem } from '../../types/todo.js'
import { pluralize } from '../../utils/pluralize.js'
import { formatTokenCount } from '../shell/metrics.js'
import { strikeIfDone, todoRowText } from '../transcript/todo-panel.js'
import { coralHeader } from './output.js'

// result counts include the system prompt, which /status leaves out
function messageCounts(result: CompactionResult): {
  before: number
  after: number
}
{
  return {
    before: Math.max(result.beforeMessages - 1, 0),
    after: Math.max(result.afterMessages - 1, 0),
  }
}

// a summary can be longer than what it replaced, & then nothing was freed
function tokenLine(result: CompactionResult, sign = ''): string
{
  const freed = result.beforeTokens - result.afterTokens
  const change = `  ~${formatTokenCount(result.beforeTokens)} -> ~${formatTokenCount(result.afterTokens)} tokens`
  return freed > 0
    ? `${change} (${sign}${formatTokenCount(freed)} freed)`
    : change
}

// a prune, a count trim, & a change inside the active turn keep undo for the
// turns that are still in history
function clearsUndo(result: CompactionResult): boolean
{
  return (
    result.type !== 'pruned' &&
    result.trimReason !== 'message_limit' &&
    result.cause !== 'in_turn'
  )
}

export function formatManualCompactionResult(result: CompactionResult): string
{
  const { before, after } = messageCounts(result)
  // the summary itself is one of the messages left
  const summarized = before - after + 1
  return [
    'Context compacted',
    `  ${before} messages -> ${after} messages (${summarized} summarized)`,
    tokenLine(result),
    '  Undo history cleared',
  ].join('\n')
}

export function formatAutoCompactionResult(result: CompactionResult): string
{
  if (result.type === 'pruned')
  {
    const savedTokens = result.beforeTokens - result.afterTokens
    const toolResults = result.removedToolResults ?? 0
    const reasoning = result.removedReasoning ?? 0
    const details = [
      ...(toolResults > 0 || reasoning === 0
        ? [pluralize(toolResults, 'old tool result')]
        : []),
      ...(reasoning > 0 ? [pluralize(reasoning, 'old reasoning field')] : []),
    ]
    const freed =
      savedTokens > 0 ? ` (~${formatTokenCount(savedTokens)} tokens freed)` : ''
    return `Auto-pruned ${details.join(' and ')}${freed}`
  }

  const header =
    result.type !== 'trimmed'
      ? 'Context auto-compacted'
      : result.trimReason === 'message_limit'
        ? 'Context trimmed to recent history (message limit reached)'
        : result.trimReason === 'summary_too_large'
          ? 'Context trimmed to recent history (summary would not fit)'
          : 'Context trimmed to recent history (summarization unavailable)'
  const { before, after } = messageCounts(result)
  return [
    header,
    `  ${before} -> ${after} messages`,
    tokenLine(result, '~'),
    ...(clearsUndo(result) ? ['  Undo history cleared'] : []),
  ].join('\n')
}

export function formatUndoResult(result: {
  message: string
  removedMessages?: number
  restoredMessages?: number
  changedFiles?: number
}): string
{
  const details: string[] = []
  if (result.removedMessages !== undefined)
  {
    details.push(`${pluralize(result.removedMessages, 'message')} removed`)
  }
  if (result.restoredMessages !== undefined)
  {
    details.push(`${pluralize(result.restoredMessages, 'message')} restored`)
  }
  if (result.changedFiles !== undefined)
  {
    details.push(`${pluralize(result.changedFiles, 'file')} updated`)
  }
  return details.length > 0
    ? `${result.message} (${details.join(', ')})`
    : result.message
}

export function formatTodoList(todos: TodoItem[]): string
{
  const lines: string[] = [coralHeader('tasks'), '']
  for (const todo of todos)
  {
    lines.push(`  ${strikeIfDone(todo, todoRowText(todo))}`)
  }
  return lines.join('\n')
}
