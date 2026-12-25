// src/tui/transcript/markdown.ts
// render markdown to ANSI-styled terminal text

import chalk from 'chalk'
import { lexer, type Token, type Tokens } from 'marked'
import stripAnsi from 'strip-ansi'
import wrapAnsi from 'wrap-ansi'
import { highlightCode } from './code-highlight.js'
import { band, rule } from '../paint.js'
import {
  activeFills,
  codeSpanStyle,
  colorStyle,
  headingStyle,
  style,
} from '../theme.js'
import {
  expandTabs,
  padEnd,
  SOFT_WRAP_OPTIONS,
  truncateLine,
  visibleWidth,
} from '../wrap.js'
import { sanitizeUntrustedText } from './sanitize.js'

// nested blocks stop shrinking here, however deep the lists go
const MIN_WIDTH = 8
// holds a code span's padding to its text while wrapping; plain spaces again
// in the output, so copied text & search never see it
const SPAN_PAD = '\u00a0'

// wrap w/o losing a character; words wider than a row break across rows
export function foldExact(text: string, width: number): string[]
{
  return wrapAnsi(text, Math.max(width, 1), {
    ...SOFT_WRAP_OPTIONS,
    hard: true,
  }).split('\n')
}

// same for prose, where the space behind a full row must not indent the next
export function foldText(text: string, width: number): string[]
{
  return text
    .split('\n')
    .flatMap((line) =>
      foldExact(line, width).map((row, index) =>
        index > 0 && stripAnsi(row).startsWith(' ') ? row.replace(' ', '') : row
      )
    )
}

function prefixLines(
  lines: string[],
  firstPrefix: string,
  restPrefix = firstPrefix
): string[]
{
  return lines.map((line, index) =>
  {
    if (!line) return ''
    return (index === 0 ? firstPrefix : restPrefix) + line
  })
}

const ENTITIES: Record<string, string> = {
  lt: '<',
  gt: '>',
  amp: '&',
  quot: '"',
  nbsp: '\u00a0',
}

// marked decodes numeric character references (`&#27;`) after the source was
// sanitized, so decoded leaves are sanitized again before they are styled; it
// leaves named ones to an html renderer
function proseText(text: string): string
{
  return sanitizeUntrustedText(
    text.replace(
      /&(lt|gt|amp|quot|nbsp);/g,
      (_, name: string) => ENTITIES[name]!
    )
  )
}

// w/o any styles the source marks are all that sets a span apart
function strikethrough(text: string): string
{
  return chalk.level === 0 ? `~~${text}~~` : chalk.strikethrough(text)
}

function codeSpan(text: string): string
{
  return chalk.level === 0
    ? `\`${text}\``
    : codeSpanStyle()(`${SPAN_PAD}${text}${SPAN_PAD}`)
}

function renderInline(tokens: Token[] | undefined): string
{
  if (!tokens?.length) return ''

  let output = ''

  for (const token of tokens)
  {
    switch (token.type)
    {
      case 'text':
        output += token.tokens?.length
          ? renderInline(token.tokens)
          : proseText(token.text)
        break
      case 'escape':
        output += sanitizeUntrustedText(token.text)
        break
      case 'strong':
        output += chalk.bold(renderInline(token.tokens))
        break
      case 'em':
        output += chalk.italic(renderInline(token.tokens))
        break
      case 'del':
        output += strikethrough(renderInline(token.tokens))
        break
      case 'codespan':
        output += codeSpan(token.text)
        break
      case 'link':
      {
        const href = proseText(token.href)
        const label = renderInline(token.tokens) || href
        const renderedLabel = style('user').underline(label)
        output +=
          label === href
            ? renderedLabel
            : `${renderedLabel}${style('muted')(` (${href})`)}`
        break
      }
      case 'image':
        output += style('accent')(
          `[image: ${proseText(token.text || token.href)}]`
        )
        break
      case 'br':
        output += '\n'
        break
      // loose task items carry the checkbox inline; the bullet shows it
      case 'checkbox':
        break
      default:
        output += sanitizeUntrustedText(
          'text' in token ? token.text : token.raw
        )
        break
    }
  }

  return output
}

const padSpans = (text: string): string => text.replaceAll(SPAN_PAD, ' ')

function inlineRows(tokens: Token[] | undefined, width: number): string[]
{
  return foldText(renderInline(tokens), width).map(padSpans)
}

function maxRowWidth(rows: readonly string[]): number
{
  let max = 0
  for (const row of rows)
  {
    const width = visibleWidth(row)
    if (width > max) max = width
  }
  return max
}

function renderHeading(token: Tokens.Heading, width: number): string[]
{
  const ink = headingStyle(token.depth)
  const rows = inlineRows(token.tokens, width)
  const heading = rows.map((row) => ink(row))
  if (token.depth > 2) return heading
  const underline = '▔'.repeat(maxRowWidth(rows))
  return [...heading, style('stem')(underline)]
}

// long lines wrap inside the outline, so nothing is cut
function renderCode(token: Tokens.Code, width: number): string[]
{
  const line = style('muted')
  const inner = Math.max(width - 4, 1)
  const lang = truncateLine(
    expandTabs(token.lang || 'code'),
    Math.max(width - 6, 1)
  )
  // a title or options may follow the language
  const language = /\S+/.exec(token.lang ?? '')?.[0]
  const fill = '─'.repeat(Math.max(width - 5 - visibleWidth(lang), 0))
  return [
    `${line('╭─')} ${style('code')(lang)} ${line(`${fill}╮`)}`,
    ...highlightCode(expandTabs(token.text), language)
      .split('\n')
      .flatMap((row) => foldExact(row, inner))
      .map((row) => `${line('│')} ${padEnd(row, inner)} ${line('│')}`),
    line(`╰${'─'.repeat(Math.max(width - 2, 0))}╯`),
  ]
}

// too wide for columns: cells stay in order & each row wraps, w/o the padding
// that would wrap into blank rows
function renderWideTable(
  header: string[],
  rows: string[][],
  width: number
): string[]
{
  const renderRow = (cells: string[]): string[] =>
    foldText(cells.join(style('line')(' │ ')), width)
  return [
    ...renderRow(header),
    rule(width),
    ...rows.flatMap(renderRow),
    rule(width),
  ]
}

function renderTable(token: Tokens.Table, width: number): string[]
{
  const cellText = (cell: Tokens.TableCell): string =>
    expandTabs(padSpans(renderInline(cell.tokens)))
  const header = token.header.map((cell) => chalk.bold(cellText(cell)))
  const rows = token.rows.map((row) => row.map(cellText))
  const widths = header.map((cell, index) =>
  {
    let widest = Math.max(visibleWidth(cell), 1)
    for (const row of rows)
    {
      const cellWidth = visibleWidth(row[index] ?? '')
      if (cellWidth > widest) widest = cellWidth
    }
    return widest
  })
  const total = (gap: number): number =>
    widths.reduce((sum, column) => sum + column + gap, 1)
  const gap = [4, 2].find((columns) => total(columns) <= width)
  if (gap === undefined) return renderWideTable(header, rows, width)

  const span = total(gap)
  const pad = (cell: string, index: number): string =>
  {
    const column = widths[index]!
    const lead =
      token.align[index] === 'right' ? column - visibleWidth(cell) : 0
    return padEnd(' '.repeat(Math.max(lead, 0)) + cell, column + gap)
  }
  const renderRow = (cells: string[]): string => ` ${cells.map(pad).join('')}`
  const fills = activeFills()
  // as many rows as the raw table it streams in as; w/o a fill the one rule
  // goes under the header, which nothing else would set apart
  if (!fills) return [renderRow(header), rule(span), ...rows.map(renderRow)]
  return [
    colorStyle(fills.panel)('▄'.repeat(span)),
    band('panel', renderRow(header), span),
    ...rows.map(renderRow),
    rule(span),
  ]
}

function renderList(token: Tokens.List, width: number): string[]
{
  const lines: string[] = []
  const orderedStart = typeof token.start === 'number' ? token.start : 1

  token.items.forEach((item, index) =>
  {
    // only loose lists (items split by blank lines) keep a blank between items
    if (lines.length > 0 && token.loose) lines.push('')

    const checkbox = item.task ? `${item.checked ? '[x]' : '[ ]'} ` : ''
    const bullet = token.ordered
      ? `${orderedStart + index}. ${checkbox}`
      : checkbox || '• '
    const ink = style('primary')
    const content = renderBlocks(
      item.tokens,
      Math.max(width - bullet.length, MIN_WIDTH),
      token.loose
    )

    if (content.length === 0)
    {
      lines.push(ink(bullet.trimEnd()))
      return
    }

    for (const row of prefixLines(
      content,
      ink(bullet),
      ' '.repeat(bullet.length)
    ))
    {
      lines.push(row)
    }
  })

  return lines
}

function renderBlock(token: Token, width: number): string[]
{
  switch (token.type)
  {
    case 'space':
      return []
    // the task bullet already shows the checkbox state
    case 'checkbox':
      return []
    case 'paragraph':
      return inlineRows(token.tokens, width)
    // tight list items hold their inline content in block-level text tokens
    case 'text':
      return token.tokens
        ? inlineRows(token.tokens, width)
        : foldText(sanitizeUntrustedText(token.text), width)
    case 'heading':
      return renderHeading(token as Tokens.Heading, width)
    case 'blockquote':
    {
      const quoted = renderBlocks(
        (token as Tokens.Blockquote).tokens,
        Math.max(width - 2, MIN_WIDTH)
      )
      return prefixLines(quoted, style('muted')('│ '))
    }
    case 'list':
      return renderList(token as Tokens.List, width)
    case 'code':
      return renderCode(token as Tokens.Code, width)
    case 'table':
      return renderTable(token as Tokens.Table, width)
    case 'hr':
      return [rule(Math.min(width, 40))]
    case 'html':
      return foldText(sanitizeUntrustedText((token as Tokens.HTML).text), width)
    default:
      return sanitizeUntrustedText('raw' in token ? token.raw : '')
        .split('\n')
        .filter(Boolean)
        .flatMap((line) => foldText(line, width))
  }
}

// a heading's underline & a table's top edge are half rows, so they already
// read as the blank row between blocks
export function needsGap(above: string, below: string): boolean
{
  return !stripAnsi(above).startsWith('▔') && !stripAnsi(below).startsWith('▄')
}

// blocks are separated by a blank row, except inside a tight list item
function renderBlocks(tokens: Token[], width: number, spaced = true): string[]
{
  const rendered: string[] = []

  for (const token of tokens)
  {
    const block = renderBlock(token, width)

    if (block.length === 0) continue
    const above = rendered.at(-1)
    if (above !== undefined && spaced && needsGap(above, block[0]!))
      rendered.push('')
    for (const row of block) rendered.push(row)
  }

  return rendered
}

// every row fits the width, so callers only add their indent
export function renderMarkdownToAnsi(markdown: string, width = 80): string
{
  const sanitized = sanitizeUntrustedText(markdown)
  if (!sanitized.trim()) return ''
  try
  {
    return renderBlocks(lexer(sanitized), width).join('\n')
  }
  catch (error)
  {
    // thousands of nested blocks overflow the stack; plain text always fits
    if (!(error instanceof RangeError)) throw error
    return foldText(expandTabs(sanitized), width).join('\n')
  }
}
