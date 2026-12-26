// src/tui/shell/export-markdown.ts
// serialize stored conversation messages to portable markdown

import { lexer } from 'marked'
import type { OllamaMessage } from '../../types/inference.js'
import {
  findSyntheticMessages,
  TURN_SUMMARY_DISPLAY,
} from '../../types/synthetic-messages.js'
import { findUserTurnStarts, type UndoTurn } from '../../types/undo.js'
import { revealUntrustedText } from '../../utils/untrusted-text.js'
import { formatMentionNotice } from '../prompt/mentions.js'

export interface ExportSource
{
  title?: string | null
  sessionId?: string | null
  model: string
  cwd?: string | null
  messages: readonly OllamaMessage[]
  // undo provenance that marks internal corrective prompts inside a turn
  undo?: readonly UndoTurn[]
}

export interface ExportOptions
{
  includeTools?: boolean
  includeThinking?: boolean
}

function fence(body: string): string
{
  let longestRun = 0
  for (const match of body.matchAll(/`+/g))
  {
    longestRun = Math.max(longestRun, match[0].length)
  }
  const delimiter = '`'.repeat(Math.max(3, longestRun + 1))
  return `${delimiter}\n${body}\n${delimiter}`
}

// raw terminal controls other than tab, newline, & CRLF, which would run when
// the export is pasted or printed
const RAW_CONTROL = /(?!\r\n|[\t\n])\p{Cc}/gu

// show controls as text instead of dropping them, so no line of the
// conversation goes missing; zero-width & bidi marks are ordinary prose here
function showControls(text: string): string
{
  return text.replace(RAW_CONTROL, (control) => revealUntrustedText(control))
}

// a heading that only an unterminated top-level block can swallow
const BLOCK_PROBE = '\n\n# coral-export-block-probe'

// a fenced code block's opening run, after up to 3 spaces of indent
const FENCE_OPENER = /^ {0,3}(`{3,}|~{3,})/u

// html blocks that run past blank lines until their own end marker
const RAW_HTML_TAG = /^<(script|pre|style|textarea)/iu
const HTML_BLOCK_ENDS: readonly [opener: RegExp, end: string][] = [
  [/^<!--/u, '-->'],
  [/^<\?/u, '?>'],
  [/^<!\[CDATA\[/u, ']]>'],
  [/^<![a-z]/iu, '>'],
]

function htmlBlockEnd(raw: string): string | undefined
{
  const block = raw.trimStart()
  const tag = RAW_HTML_TAG.exec(block)
  if (tag) return `</${tag[1]}>`
  return HTML_BLOCK_ENDS.find(([opener]) => opener.test(block))?.[1]
}

// close a code fence or html block a raw body left open (an interrupted
// answer) so it cannot swallow every later section; marked decides what is
// open, so blocks ended by a quote, list, or indented code are left alone
function closeOpenBlock(raw: string): string
{
  const body = showControls(raw)
  const tokens = lexer(body + BLOCK_PROBE).filter(
    (token) => token.type !== 'space'
  )
  const last = tokens[tokens.length - 1]
  let end: string | undefined
  if (last?.type === 'code') end = FENCE_OPENER.exec(last.raw)?.[1]
  else if (last?.type === 'html') end = htmlBlockEnd(last.raw)
  return end ? `${body}\n${end}` : body
}

// the handoff header is model-facing framing; keep only the summary itself
function handoffSummary(content: string): string
{
  const split = content.indexOf('\n\n')
  return split === -1 ? content : content.slice(split + 2)
}

// one assistant reply; empty when the options leave nothing of it to show
function assistantSection(
  message: OllamaMessage,
  options: ExportOptions
): string[]
{
  const lines: string[] = []
  if (options.includeThinking && message.thinking)
  {
    lines.push(
      '<details><summary>thinking</summary>',
      '',
      fence(message.thinking),
      '',
      '</details>',
      ''
    )
  }
  if (options.includeTools)
  {
    for (const call of message.tool_calls ?? [])
    {
      const args = JSON.stringify(call.function?.arguments ?? {})
      lines.push(
        `**tool call:** \`${call.function?.name ?? 'unknown'}\``,
        '',
        fence(args),
        ''
      )
    }
  }
  if (message.content.trim()) lines.push(closeOpenBlock(message.content), '')
  return lines.length > 0 ? ['## Assistant', '', ...lines] : lines
}

// markdown document w/ a metadata header and one section per exchange;
// system-role framing is internal context and deliberately excluded
export function buildSessionMarkdown(
  source: ExportSource,
  options: ExportOptions = {}
): string
{
  const lines: string[] = []
  // a line break would end the heading & let a cut code block open below it
  const title = source.title?.replace(/\s+/g, ' ').trim() || 'Coral session'

  lines.push(`# ${title}`, '')
  lines.push('- model: ' + source.model)
  if (source.sessionId) lines.push('- session: ' + source.sessionId)
  if (source.cwd) lines.push('- cwd: ' + source.cwd)
  lines.push('- exported: ' + new Date().toISOString())
  lines.push('', '---', '')

  const turnStarts = new Set(findUserTurnStarts(source.messages, source.undo))
  const synthetic = findSyntheticMessages(source.messages)
  for (const [index, message] of source.messages.entries())
  {
    if (message.role === 'system') continue

    if (message.role === 'user')
    {
      // internal corrective prompts were never typed by the user
      if (!turnStarts.has(index))
      {
        const kind = synthetic.get(index)
        if (kind === 'handoff')
        {
          lines.push(
            '## Earlier conversation (summary)',
            '',
            closeOpenBlock(handoffSummary(message.content)),
            ''
          )
        }
        else if (kind === 'summary')
          lines.push(`_${TURN_SUMMARY_DISPLAY}_`, '')
        continue
      }

      lines.push(
        '## User',
        '',
        closeOpenBlock(message.displayContent ?? message.content),
        ''
      )
      const notice = message.attachmentReport
        ? formatMentionNotice(message.attachmentReport)
        : null
      if (notice) lines.push(`_${notice}_`, '')
      continue
    }

    if (message.role === 'assistant')
    {
      lines.push(...assistantSection(message, options))
      continue
    }

    // tool role
    if (options.includeTools)
    {
      lines.push(
        `### Tool result — ${message.tool_name ?? 'unknown'}`,
        '',
        fence(message.content),
        ''
      )
    }
  }

  while (lines.length > 0 && lines[lines.length - 1] === '')
  {
    lines.pop()
  }
  lines.push('')

  return showControls(lines.join('\n'))
}
