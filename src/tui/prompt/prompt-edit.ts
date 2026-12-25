// src/tui/prompt/prompt-edit.ts
// apply readline-style edits for Coral's inline prompt

import type { CoralKey } from '../input/terminal-input.js'
import { clamp } from '../../utils/clamp.js'
import { lineSpanAt } from './line-index.js'
import {
  isGraphemeBoundary,
  nextGraphemeOffset,
  previousGraphemeOffset,
} from './grapheme.js'

const WORD_SEGMENTER = new Intl.Segmenter(undefined, { granularity: 'word' })

export interface PromptCursorState
{
  cursorOffset: number
  cursorWidth: number
}

export interface PromptEditInput
{
  value: string
  input: string
  key: CoralKey
  cursor: PromptCursorState
}

export interface PromptEditResult extends PromptCursorState
{
  value: string
  // text removed by a killing operation (ctrl+w/u/k) for kill-ring capture
  killed?: string
}

interface WordBoundary
{
  start: number
  end: number
  isWordLike: boolean
}

function clampCursorOffset(offset: number, value: string): number
{
  return clamp(offset, 0, value.length)
}

function getWordBoundaries(value: string): WordBoundary[]
{
  const boundaries: WordBoundary[] = []

  for (const segment of WORD_SEGMENTER.segment(value))
  {
    boundaries.push({
      start: segment.index,
      end: segment.index + segment.segment.length,
      isWordLike: segment.isWordLike ?? false,
    })
  }

  return boundaries
}

function nextWordOffset(value: string, offset: number): number
{
  for (const boundary of getWordBoundaries(value))
  {
    if (boundary.isWordLike && boundary.start > offset)
    {
      return boundary.start
    }
  }

  return value.length
}

// end of the word under or after the cursor; kills stop here, so the line break
// after a line's last word stays
function wordEndOffset(value: string, offset: number): number
{
  const word = getWordBoundaries(value).find(
    ({ isWordLike, end }) => isWordLike && end > offset
  )
  return word?.end ?? value.length
}

function previousWordOffset(value: string, offset: number): number
{
  if (offset <= 0) return 0

  let previousStart: number | null = null

  for (const boundary of getWordBoundaries(value))
  {
    if (!boundary.isWordLike) continue
    if (boundary.start < offset)
    {
      if (offset > boundary.start && offset <= boundary.end)
      {
        return boundary.start
      }

      previousStart = boundary.start
    }
  }

  return previousStart ?? 0
}

function updateCursor(
  value: string,
  cursorOffset: number,
  cursorWidth = 0
): PromptEditResult
{
  return {
    value,
    cursorOffset: clampCursorOffset(cursorOffset, value),
    cursorWidth,
  }
}

function deleteBackward(value: string, cursorOffset: number): PromptEditResult
{
  if (cursorOffset <= 0)
  {
    return updateCursor(value, cursorOffset)
  }

  const previousOffset = previousGraphemeOffset(value, cursorOffset)
  const deleteEnd = isGraphemeBoundary(value, cursorOffset)
    ? cursorOffset
    : nextGraphemeOffset(value, previousOffset)
  return updateCursor(
    value.slice(0, previousOffset) + value.slice(deleteEnd),
    previousOffset
  )
}

function deleteForward(value: string, cursorOffset: number): PromptEditResult
{
  if (cursorOffset >= value.length)
  {
    return updateCursor(value, cursorOffset)
  }

  const startOffset = isGraphemeBoundary(value, cursorOffset)
    ? cursorOffset
    : previousGraphemeOffset(value, cursorOffset)
  const nextOffset = nextGraphemeOffset(value, startOffset)
  return updateCursor(
    value.slice(0, startOffset) + value.slice(nextOffset),
    startOffset
  )
}

// kill from the cursor back to its own line's start (multi-line aware)
function deleteToLineStart(
  value: string,
  cursorOffset: number
): PromptEditResult
{
  const rowStart = lineSpanAt(value, cursorOffset).start
  if (cursorOffset <= rowStart)
  {
    return updateCursor(value, cursorOffset)
  }

  return {
    ...updateCursor(
      value.slice(0, rowStart) + value.slice(cursorOffset),
      rowStart
    ),
    killed: value.slice(rowStart, cursorOffset),
  }
}

// kill from the cursor to its own line's end (multi-line aware)
function deleteToLineEnd(
  value: string,
  cursorOffset: number
): PromptEditResult
{
  const rowEnd = lineSpanAt(value, cursorOffset).end
  if (cursorOffset >= rowEnd)
  {
    return updateCursor(value, cursorOffset)
  }

  return {
    ...updateCursor(
      value.slice(0, cursorOffset) + value.slice(rowEnd),
      cursorOffset
    ),
    killed: value.slice(cursorOffset, rowEnd),
  }
}

function deleteWordBefore(
  value: string,
  cursorOffset: number
): PromptEditResult
{
  const targetOffset = previousWordOffset(value, cursorOffset)
  return {
    ...updateCursor(
      value.slice(0, targetOffset) + value.slice(cursorOffset),
      targetOffset
    ),
    killed: value.slice(targetOffset, cursorOffset),
  }
}

function deleteWordAfter(
  value: string,
  cursorOffset: number
): PromptEditResult
{
  const targetOffset = wordEndOffset(value, cursorOffset)
  return {
    ...updateCursor(
      value.slice(0, cursorOffset) + value.slice(targetOffset),
      cursorOffset
    ),
    killed: value.slice(cursorOffset, targetOffset),
  }
}

function insertText(
  value: string,
  cursorOffset: number,
  input: string
): PromptEditResult
{
  const nextValue =
    value.slice(0, cursorOffset) + input + value.slice(cursorOffset)
  return updateCursor(
    nextValue,
    cursorOffset + input.length,
    input.length > 1 ? input.length : 0
  )
}

// splice arbitrary text at an offset for yank & programmatic inserts
export function insertTextAt(
  value: string,
  cursorOffset: number,
  text: string
): PromptEditResult
{
  return insertText(value, clamp(cursorOffset, 0, value.length), text)
}

// backslash-continuation: a trailing '\' becomes the newline instead of
// submitting; null means the caller should treat Enter as submit
export function continueWithNewline(
  value: string,
  cursorOffset: number
): PromptEditResult | null
{
  if (cursorOffset <= 0 || value[cursorOffset - 1] !== '\\')
  {
    return null
  }

  return updateCursor(
    value.slice(0, cursorOffset - 1) + '\n' + value.slice(cursorOffset),
    cursorOffset
  )
}

// C0 controls & DEL other than tab and newline
// eslint-disable-next-line no-control-regex
const STRAY_CONTROL_RE = /[\x00-\x08\x0b-\x1f\x7f]/g

export function applyPromptEdit({
  value,
  input,
  key,
  cursor,
}: PromptEditInput): PromptEditResult | null
{
  // ctrl+alt+letter is a chord of its own & must not edit
  const ctrl = key.ctrl && !key.meta
  // line ends are logical-line aware, like the kill commands
  if ((ctrl && input === 'a') || key.home)
  {
    return updateCursor(value, lineSpanAt(value, cursor.cursorOffset).start)
  }
  if ((ctrl && input === 'e') || key.end)
  {
    return updateCursor(value, lineSpanAt(value, cursor.cursorOffset).end)
  }
  if ((key.ctrl && input === 'j') || (key.meta && key.return))
  {
    // readline binds ctrl+j to newline; meta+enter is the discoverable alias
    return updateCursor(
      value.slice(0, cursor.cursorOffset) +
        '\n' +
        value.slice(cursor.cursorOffset),
      cursor.cursorOffset + 1
    )
  }
  if (ctrl && input === 'b')
  {
    return updateCursor(
      value,
      previousGraphemeOffset(value, cursor.cursorOffset)
    )
  }
  if (ctrl && input === 'f')
  {
    return updateCursor(value, nextGraphemeOffset(value, cursor.cursorOffset))
  }
  if (key.leftArrow && (key.ctrl || key.meta))
  {
    return updateCursor(value, previousWordOffset(value, cursor.cursorOffset))
  }
  if (key.rightArrow && (key.ctrl || key.meta))
  {
    return updateCursor(value, nextWordOffset(value, cursor.cursorOffset))
  }
  if (key.leftArrow)
  {
    return updateCursor(
      value,
      previousGraphemeOffset(value, cursor.cursorOffset)
    )
  }
  if (key.rightArrow)
  {
    return updateCursor(value, nextGraphemeOffset(value, cursor.cursorOffset))
  }
  if (ctrl && input === 'u')
  {
    return deleteToLineStart(value, cursor.cursorOffset)
  }
  if (ctrl && input === 'k')
  {
    return deleteToLineEnd(value, cursor.cursorOffset)
  }
  if (ctrl && input === 'w')
  {
    return deleteWordBefore(value, cursor.cursorOffset)
  }
  if (ctrl && input === 'd')
  {
    return deleteForward(value, cursor.cursorOffset)
  }
  if (key.ctrl && key.delete)
  {
    return deleteToLineEnd(value, cursor.cursorOffset)
  }
  if (key.ctrl && key.backspace)
  {
    return deleteWordBefore(value, cursor.cursorOffset)
  }
  if (key.meta && !key.ctrl && input === 'd')
  {
    return deleteWordAfter(value, cursor.cursorOffset)
  }
  if (key.meta && key.backspace)
  {
    return deleteWordBefore(value, cursor.cursorOffset)
  }
  if (key.meta && key.delete)
  {
    return deleteToLineEnd(value, cursor.cursorOffset)
  }
  if (key.backspace || (ctrl && input === 'h'))
  {
    return deleteBackward(value, cursor.cursorOffset)
  }
  if (key.delete)
  {
    return deleteForward(value, cursor.cursorOffset)
  }
  // unbound ctrl & meta chords never type their letter, and stray control
  // bytes are dropped; pasted newlines and tabs stay
  const text = key.ctrl || key.meta ? '' : input.replace(STRAY_CONTROL_RE, '')
  if (!text)
  {
    return null
  }

  return insertText(value, cursor.cursorOffset, text)
}
