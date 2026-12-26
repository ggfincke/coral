// src/tui/transcript/restored-blocks.ts
// rebuild transcript blocks from saved messages

import type { ToolCallPresentation } from '../../tools/tool.js'
import type { OllamaMessage } from '../../types/inference.js'
import {
  findSyntheticMessages,
  TURN_SUMMARY_DISPLAY,
} from '../../types/synthetic-messages.js'
import { parseStoredToolResult } from '../../types/tool-result.js'
import { findUserTurnStarts, type UndoTurn } from '../../types/undo.js'
import { capStoredOutput } from '../../utils/truncate-output.js'
import type { OutputBlock, ToolCallBlock } from './types.js'
import { formatMentionNotice } from '../prompt/mentions.js'

// the active Agent, which labels a saved call the way it labels a live one
export interface ToolCallPresenter
{
  presentToolCall: (
    name: string,
    args: Record<string, unknown>
  ) => ToolCallPresentation | undefined
}

// the live transcript shows a compaction as a notice, never the handoff text
const COMPACTED_CONTEXT_NOTICE = 'Earlier context compacted into a summary'

// summaries show as the notice the live view gave them, corrective prompts not
// at all; findUserTurnStarts says which user messages were typed
export function buildRestoredBlocks(
  messages: readonly OllamaMessage[],
  undo: readonly UndoTurn[] = [],
  presenter?: ToolCallPresenter
): OutputBlock[]
{
  const restoredBlocks: OutputBlock[] = []
  const turnStarts = new Set(findUserTurnStarts(messages, undo))
  const synthetic = findSyntheticMessages(messages)
  // tool results pair w/ the preceding assistant's calls by position
  let pendingCalls: ToolCallBlock[] = []

  for (const [index, msg] of messages.entries())
  {
    if (msg.role === 'system') continue

    if (msg.role === 'user')
    {
      if (!turnStarts.has(index))
      {
        const kind = synthetic.get(index)
        if (kind === 'handoff' || kind === 'summary')
        {
          restoredBlocks.push({
            type: 'system',
            content:
              kind === 'handoff'
                ? COMPACTED_CONTEXT_NOTICE
                : TURN_SUMMARY_DISPLAY,
          })
        }
        continue
      }

      restoredBlocks.push({
        type: 'user',
        content: msg.displayContent ?? msg.content,
      })
      if (msg.attachmentReport)
      {
        const notice = formatMentionNotice(msg.attachmentReport)
        if (notice)
        {
          restoredBlocks.push({ type: 'system', content: notice })
        }
      }
      continue
    }

    if (msg.role === 'assistant')
    {
      if (msg.thinking)
      {
        restoredBlocks.push({ type: 'thinking', content: msg.thinking })
      }

      if (msg.content)
      {
        restoredBlocks.push({ type: 'assistant', content: msg.content })
      }

      pendingCalls = []
      for (const call of msg.tool_calls ?? [])
      {
        const args = call.function.arguments ?? {}
        const display = presenter?.presentToolCall(call.function.name, args)
        const block: ToolCallBlock = {
          type: 'tool_call',
          toolName: call.function.name,
          args,
          callId: restoredBlocks.length,
          status: 'recorded',
          ...(display ? { display } : {}),
        }
        restoredBlocks.push(block)
        pendingCalls.push(block)
      }
      continue
    }

    const call = pendingCalls.shift()
    if (msg.role === 'tool' && msg.content)
    {
      const stored = parseStoredToolResult(msg.content)
      if (stored.isError && call) call.status = 'error'
      restoredBlocks.push({
        type: 'tool_result',
        toolName: msg.tool_name ?? 'tool',
        ...(call ? { callId: call.callId } : {}),
        // restored blocks keep the persisted (bounded) text; collapse is a
        // render-time decision so ctrl+o reaches everything that survived
        content: capStoredOutput(stored.text).text,
        ...(stored.isError ? { isError: true } : {}),
      })
    }
  }

  return restoredBlocks
}
