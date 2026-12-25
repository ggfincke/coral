// src/tui/transcript/stream-markdown.ts
// progressive markdown styling for streaming assistant text

import chalk from 'chalk'
import { foldText, needsGap, renderMarkdownToAnsi } from './markdown.js'
import { sanitizeUntrustedText } from './sanitize.js'
import { getThemeGeneration } from '../theme.js'

// lines the body up under the name beside the sprig
const BODY_INDENT = '    '

export interface StreamingSplit
{
  // paragraphs proven complete: fenced blocks balanced & no open table
  stableText: string
  // everything after the last provable boundary renders plain until it settles
  unstableTail: string
}

// any indent opens so fences nested in list items are tracked too
const FENCE_LINE = /^([ \t]*)(`{3,}|~{3,})(.*)$/
// an opener may also follow list markers; five spaces make it indented code
const FENCE_OPENER =
  /^([ \t]*(?:(?:[-*+]|\d{1,9}[.)])(?: {1,4}|\t))*)(`{3,}|~{3,})(.*)$/
const LIST_ITEM = /^[ \t]*(?:[-*+]|(\d{1,9})[.)])[ \t]/
const LEADING_WS = /^[ \t]*/
const TABLE_ROW = /^\s*\|/

function isTableRow(line: string): boolean
{
  return TABLE_ROW.test(line)
}

// open fence: marker char, run length, leading columns, & list item column
interface OpenFence
{
  marker: string
  length: number
  indent: number
  // text column of the list item it opened on; 0 on a line of its own
  item: number
}

// leading prefix in columns, tabs advancing to the next 4-column stop
function indentColumns(prefix: string): number
{
  let columns = 0
  for (const char of prefix)
  {
    columns = char === '\t' ? columns - (columns % 4) + 4 : columns + 1
  }
  return columns
}

// commonmark closes on the same char, at least the opening length, nothing
// but spaces after, and 0-3 columns of indent inside the fence's container;
// the container is unknown mid-stream, so the opening indent stands in for it
function closesFence(
  fence: OpenFence,
  indent: number,
  marker: string,
  suffix: string
): boolean
{
  return (
    marker[0] === fence.marker &&
    marker.length >= fence.length &&
    indent < fence.indent + 4 &&
    !suffix.trim()
  )
}

// whether the text up to this line sits in a list. right under a paragraph only
// a bullet or a 1 starts one, so there "2. ```" is prose & opens no fence
function continuesList(line: string, above: string, inList: boolean): boolean
{
  const item = LIST_ITEM.exec(line)
  if (item) return inList || !above.trim() || (item[1] ?? '1') === '1'
  // a paragraph at the margin after a blank line ends the list
  return inList && (!line.trim() || !!above.trim() || /^[ \t]/.test(line))
}

// walk paragraph boundaries keeping only provably settled prefixes: a
// boundary counts when fences are balanced and neither the closing nor the
// next line looks like a table row (mid-stream tables must never flicker)
export function splitStableMarkdown(text: string): StreamingSplit
{
  if (!text) return { stableText: '', unstableTail: '' }

  const lines = text.split('\n')
  let fence = null as OpenFence | null
  let inList = false
  let stableEnd = 0

  for (let i = 0; i < lines.length; i++)
  {
    const line = lines[i]!
    // a line left of the item's text ends the item & the fence w/ it
    if (
      fence &&
      line.trim() &&
      indentColumns(LEADING_WS.exec(line)![0]) < fence.item
    )
    {
      fence = null
    }
    if (!fence) inList = continuesList(line, lines[i - 1] ?? '', inList)
    const match: RegExpExecArray | null = (
      !fence && inList ? FENCE_OPENER : FENCE_LINE
    ).exec(line)
    if (match)
    {
      const indent = indentColumns(match[1]!)
      const marker = match[2]!
      const suffix = match[3]!
      if (fence)
      {
        if (closesFence(fence, indent, marker, suffix)) fence = null
      }
      else if (marker[0] !== '`' || !suffix.includes('`'))
      {
        const item = match[1]!.trim() ? indent : 0
        fence = { marker: marker[0]!, length: marker.length, indent, item }
      }
    }

    // text after the last newline is an unfinished line, so it is blank only
    // below another blank line (spaces-only lines count as blank too)
    const blank =
      !line.trim() && (i < lines.length - 1 || !(lines[i - 1] ?? '').trim())
    if (blank && !fence)
    {
      const prev = lines[i - 1] ?? ''
      const next = lines[i + 1]
      const nextIsTable = next !== undefined && isTableRow(next)
      if (!prev || (!isTableRow(prev) && !nextIsTable))
      {
        stableEnd = i + 1
      }
    }
  }

  if (stableEnd <= 0)
  {
    return { stableText: '', unstableTail: text }
  }

  return {
    stableText: lines.slice(0, stableEnd).join('\n'),
    unstableTail: lines.slice(stableEnd).join('\n'),
  }
}

// cache keyed by the exact stable text: between paragraph boundaries the
// styled region is byte-identical every frame, so lexing runs only when a
// boundary actually advances
interface StableRenderCache
{
  key: string
  lines: string[]
}
const STABLE_RENDER_CACHES = new Map<string, StableRenderCache>()

function renderStableRegion(
  stableText: string,
  width: number,
  themeGeneration: number
): string[]
{
  if (!stableText.trim()) return []

  const key = `${themeGeneration}:${chalk.level}:${width}`
  const cached = STABLE_RENDER_CACHES.get(key)
  if (cached && cached.key === stableText) return cached.lines

  const lines = renderMarkdownToAnsi(stableText, width).split('\n')
  STABLE_RENDER_CACHES.set(key, { key: stableText, lines })
  // one entry per (generation,width) keeps memory bounded across themes
  if (STABLE_RENDER_CACHES.size > 8)
  {
    const oldest = STABLE_RENDER_CACHES.keys().next().value
    if (oldest !== undefined) STABLE_RENDER_CACHES.delete(oldest)
  }
  return lines
}

const bodyWidth = (width: number): number =>
  Math.max(width - BODY_INDENT.length, 1)

// a settled answer, w/ the same rows its stream ended on
export function renderAssistantMarkdown(
  content: string,
  width: number
): string[]
{
  return renderMarkdownToAnsi(content, bodyWidth(width))
    .split('\n')
    .map((row) => BODY_INDENT + row)
}

// styled completed paragraphs + plain live tail; malformed mid-stream
// constructs stay in the plain region so nothing flickers or half-renders
export function renderStreamingMarkdown(
  content: string,
  width: number,
  themeGeneration: number = getThemeGeneration()
): string[]
{
  const { stableText, unstableTail } = splitStableMarkdown(content)
  const inner = bodyWidth(width)
  const lines = [...renderStableRegion(stableText, inner, themeGeneration)]

  if (unstableTail)
  {
    // the newline that ends a line is not a row yet
    const tail = foldText(
      sanitizeUntrustedText(unstableTail.replace(/\n$/, '')),
      inner
    )
    // the tail starts a new block, so keep the blank row the final render has
    const above = lines.at(-1)
    if (above !== undefined && needsGap(above, tail[0]!)) lines.push('')
    for (const row of tail) lines.push(row)
  }

  return lines.map((row) => BODY_INDENT + row)
}
