// src/tui/transcript/stream-markdown.ts
// progressive markdown styling for streaming assistant text

import chalk from 'chalk'
import { foldText, needsGap, renderMarkdownToAnsi } from './markdown.js'
import { sanitizeUntrustedText } from './sanitize.js'
import { getThemeGeneration } from '../theme.js'
import { physicalLines } from '../wrap.js'

// lines the body up under the name beside the sprig
const BODY_INDENT = '    '

export interface StreamingSplit
{
  // paragraphs proven complete: fenced blocks balanced & no open table
  stableText: string
  // everything after the last provable boundary renders plain until it settles
  unstableTail: string
}

const FENCE_LINE = /^([ \t]*)(`{3,}|~{3,})(.*)$/
// an opener may also follow list markers; five spaces make it indented code
const FENCE_OPENER =
  /^([ \t]*(?:(?:[-*+]|\d{1,9}[.)])(?: {1,4}|\t))*)(`{3,}|~{3,})(.*)$/
// a marker alone on its line starts an item too
const LIST_ITEM = /^[ \t]*(?:[-*+]|(\d{1,9})[.)])(?:[ \t]|$)/
// one marker & the space up to its text; wider gaps start indented code
const LIST_MARKER = /(?:[-*+]|\d{1,9}[.)])(?: {1,4}(?! )|[ \t]|$)/y
const LEADING_WS = /^[ \t]*/
const TABLE_ROW = /^\s*\|/

function isTableRow(line: string): boolean
{
  return TABLE_ROW.test(line)
}

interface OpenFence
{
  marker: string
  length: number
  // text column of the list item around it; 0 outside of lists
  container: number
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

const leadingColumns = (line: string): number =>
  indentColumns(LEADING_WS.exec(line)![0])

// text column of the innermost item a line at this indent can belong to
const containerAt = (indent: number, items: readonly number[]): number =>
  items.findLast((column) => column <= indent) ?? 0

// commonmark opens a fence at 0-3 columns of indent inside its container; any
// deeper is indented code
function openFence(line: string, items: readonly number[]): OpenFence | null
{
  const match = (items.length > 0 ? FENCE_OPENER : FENCE_LINE).exec(line)
  if (!match) return null
  const [, prefix = '', marker = '', suffix = ''] = match
  if (marker.startsWith('`') && suffix.includes('`')) return null
  const indent = indentColumns(prefix)
  const container = containerAt(indent, items)
  if (indent >= container + 4) return null
  return { marker: marker[0]!, length: marker.length, container }
}

// closes on the same char, at least the opening length, nothing but spaces
// after, and the same 0-3 columns of indent
function closesFence(fence: OpenFence, line: string): boolean
{
  const match = FENCE_LINE.exec(line)
  if (!match) return false
  const [, prefix = '', marker = '', suffix = ''] = match
  return (
    marker[0] === fence.marker &&
    marker.length >= fence.length &&
    indentColumns(prefix) < fence.container + 4 &&
    !suffix.trim()
  )
}

// text columns of the list items open on this line, outermost first. right
// under a paragraph only a bullet or a 1 starts a list, so "2. ```" is prose
function openItems(
  line: string,
  above: string,
  items: readonly number[]
): readonly number[]
{
  if (!line.trim()) return items
  const indent = leadingColumns(line)
  const around = items.filter((column) => column <= indent)
  const item = LIST_ITEM.exec(line)
  const starts =
    item &&
    indent < (around.at(-1) ?? 0) + 4 &&
    (items.length > 0 || !above.trim() || (item[1] ?? '1') === '1')
  // text right under an item's paragraph still belongs to it at any indent
  if (!starts) return above.trim() ? items : around

  let end = LEADING_WS.exec(line)![0].length
  for (;;)
  {
    LIST_MARKER.lastIndex = end
    const marker = LIST_MARKER.exec(line)
    if (!marker?.[0]) return around
    // text of a bare marker starts one column after it, whatever space follows
    const bare = !line.slice(end + marker[0].length).trim()
    const width = bare ? marker[0].trimEnd().length : marker[0].length
    around.push(indentColumns(line.slice(0, end + width)) + (bare ? 1 : 0))
    end += marker[0].length
  }
}

// walk paragraph boundaries keeping only provably settled prefixes: a
// boundary counts when fences are balanced and neither the closing nor the
// next line looks like a table row (mid-stream tables must never flicker)
export function splitStableMarkdown(text: string): StreamingSplit
{
  if (!text) return { stableText: '', unstableTail: '' }

  const lines = text.split('\n')
  let fence = null as OpenFence | null
  let items: readonly number[] = []
  // the line above when text can run on from it; a fence line never can
  let above = ''
  let stableEnd = 0

  for (let i = 0; i < lines.length; i++)
  {
    const line = lines[i]!
    // a line left of the item's text ends the item & the fence w/ it
    if (fence && line.trim() && leadingColumns(line) < fence.container)
      fence = null
    if (fence)
    {
      // the parser lets text run on from code that is indented like a paragraph
      const closed = closesFence(fence, line)
      above = closed || leadingColumns(line) >= fence.container + 4 ? '' : line
      if (closed) fence = null
    }
    else
    {
      items = openItems(line, above, items)
      fence = openFence(line, items)
      above = fence ? '' : line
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

const bodyWidth = (width: number): number =>
  Math.max(width - BODY_INDENT.length, 1)

interface StableRender
{
  lines: readonly string[]
  // last pre-wrap line before indent, so gap checks stay exact at narrow widths
  lastRawLine: string | undefined
}

const EMPTY_STABLE: StableRender = { lines: [], lastRawLine: undefined }

// cache wrapped screen rows by exact stable text: between paragraph boundaries
// the styled region is byte-identical every frame, so lexing & wrapping run
// only when a boundary advances or presentation changes
interface StableRenderCache extends StableRender
{
  key: string
}
const STABLE_RENDER_CACHES = new Map<string, StableRenderCache>()

function renderStableRegion(
  stableText: string,
  width: number,
  themeGeneration: number
): StableRender
{
  if (!stableText.trim()) return EMPTY_STABLE

  const key = `${themeGeneration}:${chalk.level}:${width}`
  const cached = STABLE_RENDER_CACHES.get(key)
  if (cached && cached.key === stableText)
  {
    STABLE_RENDER_CACHES.delete(key)
    STABLE_RENDER_CACHES.set(key, cached)
    return cached
  }

  const raw = renderMarkdownToAnsi(stableText, bodyWidth(width)).split('\n')
  const lines = physicalLines(
    raw.map((row) => BODY_INDENT + row),
    width
  )
  const entry: StableRenderCache = {
    key: stableText,
    lines,
    lastRawLine: raw.at(-1),
  }
  STABLE_RENDER_CACHES.delete(key)
  STABLE_RENDER_CACHES.set(key, entry)
  // one entry per (generation, color, width) keeps memory bounded across themes
  if (STABLE_RENDER_CACHES.size > 8)
  {
    const oldest = STABLE_RENDER_CACHES.keys().next().value
    if (oldest !== undefined) STABLE_RENDER_CACHES.delete(oldest)
  }
  return entry
}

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

// styled completed paragraphs + plain live tail, already wrapped to width;
// malformed mid-stream constructs stay plain so nothing flickers
export function renderStreamingMarkdown(
  content: string,
  width: number,
  themeGeneration: number = getThemeGeneration()
): string[]
{
  const { stableText, unstableTail } = splitStableMarkdown(content)
  const stable = renderStableRegion(stableText, width, themeGeneration)
  // copy so callers & the live tail below never mutate cached stable rows
  const lines = stable.lines.slice()

  if (unstableTail)
  {
    // the newline that ends a line is not a row yet
    const tail = foldText(
      sanitizeUntrustedText(unstableTail.replace(/\n$/, '')),
      bodyWidth(width)
    )
    const tailRows: string[] = []
    // the tail starts a new block, so keep the blank row the final render has
    if (
      stable.lastRawLine !== undefined &&
      needsGap(stable.lastRawLine, tail[0]!)
    )
    {
      tailRows.push(BODY_INDENT)
    }
    for (const row of tail) tailRows.push(BODY_INDENT + row)
    for (const row of physicalLines(tailRows, width)) lines.push(row)
  }

  return lines
}
