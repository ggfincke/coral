// src/agent/loop/cut-reply.ts
// carry a reply across output-limit cuts as one assistant message

import type { OllamaMessage } from '../../types/inference.js'
import { namePromptCap } from '../request/budget.js'
import { estimateModelRequestMessagesTokens } from '../request/projection.js'

// per accepted turn; tool rounds do not refill it
const MAX_CONTINUATIONS = 2

// renderers measured to leave a trailing assistant message open, so the model
// writes straight on from it. others start the reply over without being asked
const OPEN_ENDED_RENDERERS = new Set(['qwen3.8', 'qwen4'])

// * never quote the text back: a JSON tail makes models answer in JSON escapes
const CONTINUE_MESSAGE =
  'Your reply was cut off by the output limit. Continue it from the exact ' +
  'character where it stops, starting with a space, line break, or ' +
  'indentation if that is what comes next. Your new text is appended ' +
  'directly to it, so do not repeat, restart, or introduce anything, and do ' +
  'not reopen a code block that is already open.'

export interface ReplyText
{
  content: string
  thinking: string
}

/**
 * Holds a cut reply until it can be stored as one message.
 *
 * The pieces and any continue instruction only ever travel at the tail of a
 * request, so history, undo, resume, and exec see a single normal reply.
 */
export class CutReply
{
  private held: ReplyText = { content: '', thinking: '' }
  private continuations = 0
  private windowCut = false
  // whitespace the held text ends in that the model may write again
  private repeatable = ''
  // the part of it written again so far, held back until the rest is clear
  private repeated = ''

  get pending(): boolean
  {
    return this.held.content !== ''
  }

  // hold a cut piece & ask for the rest. false when it adds no text, the turn
  // used its continuations, or the held text cannot fit in the room given
  extend(
    piece: ReplyText,
    windowCut: boolean,
    roomTokens: number,
    renderer?: string
  ): boolean
  {
    if (!piece.content.trim()) return false
    if (this.continuations >= MAX_CONTINUATIONS) return false
    const reply = this.joined(piece)
    const tail = tailMessages(reply.content, renderer)
    // framing the added messages takes up to one token more
    if (estimateModelRequestMessagesTokens(tail) >= roomTokens) return false
    this.held = reply
    this.windowCut = windowCut
    this.continuations++
    return true
  }

  // end a continued reply w/ its last piece. it stays held until clear(), so
  // a round that fails before it is stored still saves the text
  settle(piece: ReplyText): ReplyText
  {
    const reply = this.joined(piece)
    if (this.pending) this.held = reply
    return reply
  }

  // hand over everything held, plus an unfinished piece, exactly once
  take(piece: ReplyText): ReplyText
  {
    const reply = this.joined(piece)
    this.clear()
    return reply
  }

  clear(): void
  {
    this.held = { content: '', thinking: '' }
  }

  // request-only messages for the tail, where they leave the cached prefix alone
  requestMessages(renderer?: string): OllamaMessage[]
  {
    const { content } = this.held
    this.repeated = ''
    this.repeatable = isOpenEnded(renderer)
      ? content.slice(content.trimEnd().length)
      : ''
    return this.pending ? tailMessages(content, renderer) : []
  }

  // an open-ended renderer trims the held text, so the model writes its
  // trailing whitespace again; drop that before it is shown or stored. a reply
  // that ends inside it adds nothing, so what is held back then needs no flush
  dropRepeatedSpace(chunk: string): string
  {
    const expected = this.repeatable
    if (!expected) return chunk
    const written = this.repeated + chunk
    let at = 0
    while (at < expected.length && written[at] === expected[at]) at++
    if (at === written.length && at < expected.length)
    {
      this.repeated = written
      return ''
    }
    this.repeatable = this.repeated = ''
    // a partial match of mixed whitespace is a line indented differently, & cutting
    // it would join the new line to the old indentation
    return at === expected.length || isOneCharacter(expected)
      ? written.slice(at)
      : written
  }

  // why the reply is still incomplete; the latest cut speaks for a held one.
  // cap is what set the window
  error(
    windowCut: boolean | 'context_length' = this.windowCut,
    cap?: { window: number; source: string }
  ): Error
  {
    if (windowCut === 'context_length')
    {
      return new Error(
        'The context window filled up before the model finished its response. No tools from this response were executed. Compact the conversation and try again.'
      )
    }
    return new Error(
      windowCut
        ? namePromptCap(
            'The context window filled up before the model finished its response. No tools from this response were executed. Compact the conversation or raise the context window.',
            cap
          )
        : 'Model response reached its output token limit and was truncated. No tools from this response were executed.'
    )
  }

  private joined(piece: ReplyText): ReplyText
  {
    return {
      content: this.held.content + piece.content,
      thinking: this.held.thinking + piece.thinking,
    }
  }
}

function isOneCharacter(text: string): boolean
{
  return text === text[0]!.repeat(text.length)
}

function isOpenEnded(renderer?: string): boolean
{
  return renderer !== undefined && OPEN_ENDED_RENDERERS.has(renderer)
}

function tailMessages(content: string, renderer?: string): OllamaMessage[]
{
  const held: OllamaMessage = { role: 'assistant', content }
  return isOpenEnded(renderer)
    ? [held]
    : [held, { role: 'user', content: CONTINUE_MESSAGE }]
}
