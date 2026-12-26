// src/tui/prompt/prompt-render.ts
// multi-line prompt cursor rendering w/ a bounded scroll window

import stringWidth from 'string-width'
import { inverse } from '../theme.js'
import {
  isUnsafeTerminalControl,
  sanitizeUntrustedText,
} from '../../utils/untrusted-text.js'

const GRAPHEME_SEGMENTER = new Intl.Segmenter(undefined, {
  granularity: 'grapheme',
})

// bidi controls reorder what is on screen, & tag characters hide in the glyph
// before them; the few real flags built from tags are ordinary emoji
const HIDDEN_CHAR_RE = /[\p{Bidi_Control}\u{E0000}-\u{E007F}]/u
const TAG_FLAG_RE = /^\p{RGI_Emoji_Tag_Sequence}$/v

// visual rows shown for a draft regardless of how many logical lines it has
export const MAX_PROMPT_VIEW_ROWS = 8

export interface PromptCursorSegment
{
  text: string
  highlighted: boolean
  virtual?: boolean
}

export function buildPromptCursorSegments(
  value: string,
  cursorOffset: number,
  cursorWidth: number
): PromptCursorSegment[]
{
  const selectionStart = cursorOffset - cursorWidth
  const segments: PromptCursorSegment[] = []

  for (const segment of GRAPHEME_SEGMENTER.segment(value))
  {
    const start = segment.index
    const end = start + segment.segment.length
    const highlighted =
      cursorWidth > 0
        ? start >= selectionStart && start < cursorOffset
        : start === cursorOffset || (start < cursorOffset && cursorOffset < end)

    segments.push({ text: segment.segment, highlighted })
  }

  return segments
}

// fit plain menu/hint text without splitting a displayed grapheme
export function fitPromptLine(value: string, width: number): string
{
  const text = sanitizeUntrustedText(value).replace(/[\n\t]/g, ' ')
  const limit = Math.max(0, Math.floor(width))
  if (stringWidth(text) <= limit) return text
  if (limit === 0) return ''

  let fitted = ''
  let cells = 0
  for (const { segment } of GRAPHEME_SEGMENTER.segment(text))
  {
    const next = stringWidth(segment)
    if (cells + next > limit - 1) break
    fitted += segment
    cells += next
  }
  return fitted + '…'
}

export interface PromptRenderModel
{
  rows: string[]
  cursorRow: number
  cursorCol: number
}

// rendering and vertical navigation share grapheme offsets and terminal cells
export function layoutPrompt(
  value: string,
  cursorOffset: number,
  cursorWidth: number,
  width: number
)
{
  const columnLimit = Math.max(1, Math.floor(width))
  const rows: PromptCursorSegment[][] = [[]]
  const positions: Array<{ offset: number; row: number; col: number }> = []
  let offset = 0
  let cells = 0
  let cursorRow = 0
  let cursorCol = 0
  const pushRow = () =>
  {
    rows.push([])
    cells = 0
  }
  const append = (segment: PromptCursorSegment) =>
  {
    // pasted or edited text can hold controls & hidden characters; show where
    // they are without letting them move the cursor or reorder the row
    const safeText = TAG_FLAG_RE.test(segment.text)
      ? segment.text
      : [...segment.text]
          .map((character) =>
            isUnsafeTerminalControl(character.codePointAt(0)!) ||
            HIDDEN_CHAR_RE.test(character)
              ? '�'
              : character
          )
          .join('')
    const rawWidth = stringWidth(safeText)
    const text =
      rawWidth > columnLimit ? '�' : rawWidth === 0 ? `◌${safeText}` : safeText
    const segmentWidth = stringWidth(text)
    if (cells > 0 && cells + segmentWidth > columnLimit) pushRow()
    if (positions.at(-1)?.offset !== offset)
      positions.push({ offset, row: rows.length - 1, col: cells })
    if (segment.highlighted)
    {
      cursorRow = rows.length - 1
      cursorCol = cells
    }
    rows[rows.length - 1]!.push({
      text,
      highlighted: segment.highlighted,
      virtual: segment.virtual,
    })
    cells += segmentWidth
  }

  for (const segment of buildPromptCursorSegments(
    value,
    cursorOffset,
    cursorWidth
  ))
  {
    if (
      segment.text === '\n' ||
      segment.text === '\r' ||
      segment.text === '\r\n'
    )
    {
      if (segment.highlighted)
        append({ text: ' ', highlighted: true, virtual: true })
      else positions.push({ offset, row: rows.length - 1, col: cells })
      pushRow()
    }
    else if (segment.text === '\t')
    {
      const spaces = 4 - (cells % 4)
      for (let index = 0; index < spaces; index += 1)
      {
        append({ text: ' ', highlighted: segment.highlighted && index === 0 })
      }
    }
    else
    {
      append(segment)
    }
    offset += segment.text.length
  }
  if (cursorOffset === value.length)
    append({ text: ' ', highlighted: true, virtual: true })
  else
    positions.push({ offset: value.length, row: rows.length - 1, col: cells })

  return { rows, cursorRow, cursorCol, positions }
}

export function movePromptVertically(
  value: string,
  offset: number,
  delta: number,
  width: number,
  preferred: number | null
)
{
  const layout = layoutPrompt(value, offset, 0, width)
  const current = layout.positions.findLast(
    (position) => position.offset <= offset
  )!
  const column = preferred ?? current.col
  const candidates = layout.positions.filter(
    (position) => position.row === current.row + delta
  )
  if (!candidates.length) return null
  const target = candidates.reduce((best, position) =>
    Math.abs(position.col - column) < Math.abs(best.col - column)
      ? position
      : best
  )
  return { offset: target.offset, preferredCol: column }
}

// wrap before clipping so the window follows the same visual cursor rows
export function buildPromptRenderModel(
  value: string,
  cursorOffset: number,
  cursorWidth: number,
  width = Number.POSITIVE_INFINITY,
  maxRows = MAX_PROMPT_VIEW_ROWS,
  showCursor = true
): PromptRenderModel
{
  const columnLimit = Math.max(1, Math.floor(width))
  const rowLimit = Math.max(
    1,
    Math.min(MAX_PROMPT_VIEW_ROWS, Math.floor(maxRows))
  )
  const { rows, cursorRow, cursorCol } = layoutPrompt(
    value,
    cursorOffset,
    cursorWidth,
    width
  )
  const firstRow = Math.max(
    0,
    Math.min(cursorRow - Math.floor((rowLimit - 1) / 2), rows.length - rowLimit)
  )
  const visible = rows
    .slice(firstRow, firstRow + rowLimit)
    .map((row, index) =>
    {
      // the clip marker belongs on a context row, never over the cursor itself
      if (index === 0 && firstRow > 0 && firstRow !== cursorRow)
      {
        let remaining = columnLimit - 1
        const marked = [{ text: '…', highlighted: false }]
        for (const segment of row)
        {
          const size = stringWidth(segment.text)
          if (size > remaining) break
          marked.push(segment)
          remaining -= size
        }
        row = marked
      }
      return row
        .map((segment) =>
          showCursor && segment.highlighted
            ? inverse(segment.text)
            : segment.virtual
              ? ''
              : segment.text
        )
        .join('')
    })

  return { rows: visible, cursorRow: cursorRow - firstRow, cursorCol }
}

// callers without terminal geometry keep the existing logical-line estimate
export function countPromptRenderRows(value: string): number
{
  return Math.min(value.split('\n').length, MAX_PROMPT_VIEW_ROWS)
}

// render the draft as visible rows joined by newlines; the fake cursor rides
// only the cursor's own row & long drafts scroll around it (top clip marked)
export function renderPromptValueWithCursor(
  value: string,
  cursorOffset: number,
  cursorWidth: number,
  maxRows: number = MAX_PROMPT_VIEW_ROWS
): string
{
  return buildPromptRenderModel(
    value,
    cursorOffset,
    cursorWidth,
    Number.POSITIVE_INFINITY,
    maxRows
  ).rows.join('\n')
}
