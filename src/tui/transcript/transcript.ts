// src/tui/transcript/transcript.ts
// format conversation blocks into viewport-ready lines with visual hierarchy

import chalk from 'chalk'
import { renderUnifiedDiff } from './diff.js'
import {
  dropFinalNewline,
  resolveToolResultView,
  toolResultCacheKey,
  toolResultExpansionRevision,
} from './expansion.js'
import { foldText } from './markdown.js'
import {
  renderAssistantMarkdown,
  renderStreamingMarkdown,
} from './stream-markdown.js'
import { band, bandEdge, fork, sprig, TREE_INDENT, trunk } from '../paint.js'
import {
  hyperlinksRequested,
  prefersReducedMotion,
} from '../shell/terminal-prefs.js'
import { buildFileLink } from '../shell/links.js'
import { formatElapsed } from '../shell/metrics.js'
import { shimmerText } from './shimmer.js'
import { getThemeGeneration, style, type Role } from '../theme.js'
import {
  expandTabs,
  foldExact,
  physicalLines,
  truncateLine,
  visibleWidth,
} from '../wrap.js'
import type { ToolCallPresentation } from '../../tools/tool.js'
import {
  ellipsize,
  trimLeadingLowSurrogate,
  trimTrailingHighSurrogate,
} from '../../utils/ellipsize.js'
import {
  flattenUntrustedText,
  stringifyForDisplay,
} from '../../utils/untrusted-text.js'
import { sanitizeUntrustedText, sanitizeStyledText } from './sanitize.js'
import type {
  DiffBlock,
  OutputBlock,
  ToolCallBlock,
  ToolResultBlock,
} from './types.js'

// the prompt mark & the thinking rail both put text in the fourth column
const TEXT_INDENT = 3
// tool output starts under the tool name, past the branch & status mark
const OUTPUT_INDENT = TREE_INDENT + 2

// a failed call's fill
const BAND_INDENT = 3

// columns left for text after an indent; tiny terminals wrap again later
const textWidth = (width: number, indent: number): number =>
  Math.max(width - indent, 8)

// loops avoid passing every row as a call argument, which overflows past ~125k
function appendLines(target: string[], rows: readonly string[]): void
{
  for (const row of rows) target.push(row)
}

// settle every call still owned by a terminal turn so none keeps animating
export function failPendingToolCalls(
  blocks: readonly OutputBlock[],
  startedAt: ReadonlyMap<number, number>,
  finishedAt: number
): OutputBlock[]
{
  return blocks.map((block) =>
  {
    if (block.type !== 'tool_call' || block.status) return block
    if (block.callId === undefined || !startedAt.has(block.callId)) return block
    const started = startedAt.get(block.callId)!
    return {
      ...block,
      status: 'error',
      duration: Math.max(finishedAt - started, 0),
    }
  })
}

// braille spinner frames for in-progress tools
const SPINNER_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏']

// where a block sits in the tree of tool calls
interface Placed
{
  block: OutputBlock
  // a call, or output drawn under one
  inGroup: boolean
  // a later call follows in the group, so the trunk runs on past this block
  more: boolean
}

interface Plan
{
  placed: Placed[]
  // blocks before the first pending call; everything after ticks live
  settled: number
}

type ToolOutput = ToolResultBlock | DiffBlock

const isOutput = (block: OutputBlock | undefined): block is ToolOutput =>
  block?.type === 'tool_result' || block?.type === 'diff'

const place = (block: OutputBlock, inGroup: boolean): Placed => ({
  block,
  inGroup,
  more: false,
})

// look back to the last user block for the latest call owning callId so a
// notice emitted mid-call does not detach the tool's output from its call
function findOwnerCallIndex(placed: readonly Placed[], callId: number): number
{
  for (let i = placed.length - 1; i >= 0; i--)
  {
    const block = placed[i]!.block
    if (block.type === 'user') return -1
    if (block.type === 'tool_call' && block.callId === callId) return i
  }
  return -1
}

// parallel calls are listed before their outputs, so draw each output under
// the call that made it; a diff no call made is its own block
function placeBlocks(blocks: readonly OutputBlock[]): Placed[]
{
  const placed: Placed[] = []
  let at = 0
  while (at < blocks.length)
  {
    const calls: ToolCallBlock[] = []
    for (let block = blocks[at]; block?.type === 'tool_call';)
    {
      calls.push(block)
      block = blocks[++at]
    }
    const outputs: ToolOutput[] = []
    for (let block = blocks[at]; isOutput(block);)
    {
      outputs.push(block)
      block = blocks[++at]
    }
    if (calls.length === 0 && outputs.length === 0)
    {
      placed.push(place(blocks[at++]!, false))
      continue
    }

    // ids start over each round, & a round w/o output runs into the next one,
    // so an output belongs to the latest call w/ its id
    const owners = outputs.map(({ callId }) =>
      callId === undefined
        ? -1
        : calls.findLastIndex((call) => call.callId === callId)
    )
    for (let index = 0; index < calls.length; index++)
    {
      placed.push(place(calls[index]!, true))
      for (let i = 0; i < outputs.length; i++)
      {
        if (owners[i] === index) placed.push(place(outputs[i]!, true))
      }
    }
    for (let i = 0; i < outputs.length; i++)
    {
      if (owners[i]! >= 0) continue
      const output = outputs[i]!
      const ownerIndex =
        output.callId === undefined
          ? -1
          : findOwnerCallIndex(placed, output.callId)
      if (ownerIndex >= 0)
      {
        let insertAt = ownerIndex + 1
        while (
          insertAt < placed.length &&
          placed[insertAt]!.inGroup &&
          isOutput(placed[insertAt]!.block)
        )
        {
          insertAt++
        }
        placed.splice(insertAt, 0, place(output, true))
      }
      else
      {
        placed.push(place(output, false))
      }
    }
  }
  return placed
}

function buildPlan(
  blocks: readonly OutputBlock[],
  showThinking: boolean
): Plan
{
  const placed = placeBlocks(blocks).filter(
    ({ block }) => showThinking || block.type !== 'thinking'
  )
  let more = false
  for (const entry of placed.toReversed())
  {
    entry.more = entry.inGroup && more
    more = entry.inGroup && (more || entry.block.type === 'tool_call')
  }
  const pending = placed.findIndex(
    ({ block }) => block.type === 'tool_call' && !block.status
  )
  return { placed, settled: pending < 0 ? placed.length : pending }
}

// one plan per blocks array & thinking view, so a tick never walks the blocks
const PLAN_CACHE = new WeakMap<readonly OutputBlock[], Map<boolean, Plan>>()

function planFor(blocks: readonly OutputBlock[], showThinking: boolean): Plan
{
  const plans = PLAN_CACHE.get(blocks) ?? new Map<boolean, Plan>()
  PLAN_CACHE.set(blocks, plans)
  const plan = plans.get(showThinking) ?? buildPlan(blocks, showThinking)
  plans.set(showThinking, plan)
  return plan
}

// a filled band closes w/ a half-row edge that already spaces what follows
function endsInEdge({ block }: Placed): boolean
{
  return (
    block.type === 'user' ||
    (block.type === 'tool_result' && !!block.isError && block.content !== '')
  )
}

// spacing between two neighbors; the trunk runs through it inside a turn
function gapBetween(above: Placed | undefined, below?: Placed): string[]
{
  if (above && endsInEdge(above)) return []
  if (isOutput(below?.block) && below?.inGroup) return []
  const hangs =
    below?.block.type === 'tool_call' &&
    (above?.inGroup ||
      above?.block.type === 'assistant' ||
      above?.block.type === 'thinking')
  return [hangs || above?.more ? trunk() : '']
}

// what a block's rows depend on besides the block itself
interface View
{
  width: number
  themeGeneration: number
  forceExpanded: boolean
  cwd?: string
}

// cached lines are only valid for the theme generation & expansion state they
// were rendered under; width, expansion & tree place share one inner key
interface CachedLines
{
  generation: number
  colorLevel: number
  cwd?: string
  lines: string[]
}
const FINALIZED_BLOCK_CACHE = new WeakMap<
  OutputBlock,
  Map<number, CachedLines>
>()

function blockCacheKey(placed: Placed, view: View): number
{
  // the pager shows a call's whole summary, so its rows need their own slot
  const expansion =
    placed.block.type === 'tool_call'
      ? Number(view.forceExpanded)
      : toolResultCacheKey(placed.block, view.forceExpanded)
  return (view.width * 2 + expansion) * 2 + Number(placed.more)
}

function getSpinnerFrame(tick: number): string
{
  // reduced motion pins the first frame instead of animating
  if (prefersReducedMotion()) return SPINNER_FRAMES[0]!
  return SPINNER_FRAMES[tick % SPINNER_FRAMES.length]!
}

// prefer the event-time summary; otherwise use compact JSON
export function summarizeToolArgs(
  args: Record<string, unknown>,
  display?: ToolCallPresentation
): string
{
  const summary = display?.summary ?? stringifyForDisplay(args)
  return ellipsize(flattenUntrustedText(summary), 60)
}

function getCachedBlockLines(placed: Placed, view: View): string[]
{
  const { block } = placed
  const { themeGeneration: generation, cwd } = view
  const key = blockCacheKey(placed, view)
  const widthCache = FINALIZED_BLOCK_CACHE.get(block)
  const cached = widthCache?.get(key)
  if (
    cached &&
    cached.generation === generation &&
    cached.colorLevel === chalk.level &&
    cached.cwd === cwd
  )
  {
    widthCache!.delete(key)
    widthCache!.set(key, cached)
    return cached.lines
  }

  const lines = physicalLines(formatFinalizedBlock(placed, view), view.width)
  const nextWidthCache = widthCache ?? new Map<number, CachedLines>()
  nextWidthCache.delete(key)
  nextWidthCache.set(key, { generation, colorLevel: chalk.level, lines, cwd })
  if (nextWidthCache.size > 4)
  {
    nextWidthCache.delete(nextWidthCache.keys().next().value!)
  }
  FINALIZED_BLOCK_CACHE.set(block, nextWidthCache)

  return lines
}

// use the event-time label when available; otherwise retain the raw name
function toolDisplayLabel(
  toolName: string,
  display?: ToolCallPresentation
): string
{
  return flattenUntrustedText(display?.label ?? toolName)
}

function callMark(
  { status }: ToolCallBlock,
  spinnerTick: number
): { mark: string; branch?: Role }
{
  switch (status)
  {
    case 'recorded':
      return { mark: style('muted')('·') }
    case 'success':
      return { mark: style('success')('✓') }
    case 'error':
      return { mark: style('error')('✗'), branch: 'error' }
    case undefined:
      return {
        mark: style('primary')(getSpinnerFrame(spinnerTick)),
        branch: 'primary',
      }
  }
}

// columns left of a call's output; the trunk only runs on to a later call
const stemFor = (more: boolean): string =>
  more ? trunk() : ' '.repeat(TREE_INDENT)

// same cap as the catalog puts on a stored summary; raw arguments have none
const FULL_SUMMARY_CHARS = 8_000
const HEADER_ROWS = 2
// narrow windows get more rows, so they never show less than this
const HEADER_MIN_CHARS = 80
// the longest cluster a column can hold in practice; bounds the text measured
const UNITS_PER_COLUMN = 8

interface PathSpan
{
  prefix: string
  path: string
  suffix: string
}

// locate the flattened path arg inside a tool summary (last occurrence wins
// when an earlier pattern happens to share the same substring)
function findPathSpan(
  args: Record<string, unknown>,
  whole: string
): PathSpan | undefined
{
  for (const field of PATH_ARG_FIELDS)
  {
    const value = args[field]
    if (typeof value !== 'string' || !value) continue
    const path = flattenUntrustedText(value)
    if (!path) continue
    const at = whole.lastIndexOf(path)
    if (at >= 0)
    {
      return {
        prefix: whole.slice(0, at),
        path,
        suffix: whole.slice(at + path.length),
      }
    }
  }
  return undefined
}

// the longest text whose header still fits, by how many characters it keeps
function longestFit(
  min: number,
  max: number,
  rowsOf: (keep: number) => string[] | undefined
): string[] | undefined
{
  let best: string[] | undefined
  let low = min
  let high = max
  while (low <= high)
  {
    const keep = (low + high) >> 1
    const rows = rowsOf(keep)
    if (rows)
    {
      best = rows
      low = keep + 1
    }
    else high = keep - 1
  }
  return best
}

// shorten a header around its path: the path gives up its start first, then the
// text before it its end; undefined when cutting the end of it all is enough
function fitPathHeader(
  { prefix, path, suffix }: PathSpan,
  limit: number,
  room: number,
  rowsFor: (summary: string) => string[]
): string[] | undefined
{
  const most = room * UNITS_PER_COLUMN
  const fit = (summary: string): string[] | undefined =>
  {
    if (summary.length > most) return undefined
    const rows = rowsFor(summary)
    return rows.length <= limit ? rows : undefined
  }
  const pathEnd = (keep: number): string =>
    keep >= path.length
      ? path
      : `…${trimLeadingLowSurrogate(path.slice(-keep))}`
  const nameLength = path.length - path.lastIndexOf('/') - 1
  const shortPath = (end: string): string[] | undefined =>
    longestFit(Math.max(nameLength, 1), Math.min(path.length, most), (keep) =>
      fit(prefix + pathEnd(keep) + end)
    )

  const whole = shortPath(suffix)
  if (whole) return whole
  if (suffix && fit(`${prefix}${path}…`)) return undefined
  const open = suffix ? shortPath('…') : undefined
  if (open) return open

  // neither side fits: the path takes up to half the room, the rest goes to the
  // start of what comes before it
  const tail = pathEnd(Math.max(room >> 1, 1))
  const gap = /\s$/.test(prefix) ? '… ' : '…'
  for (const end of suffix ? [suffix, '…'] : [''])
  {
    const rows = longestFit(0, Math.min(prefix.length, most), (keep) =>
      fit(
        prefix
          ? trimTrailingHighSurrogate(prefix.slice(0, keep)) + gap + tail + end
          : tail + end
      )
    )
    if (rows) return rows
  }
  return longestFit(1, Math.min(path.length, most), (keep) =>
    fit(pathEnd(keep) + (suffix ? '…' : ''))
  )
}

// label, summary & duration as rows: all of it in the pager, else a few rows
// that keep the start of a command, the end of a path & the duration
function callHeaderRows(
  block: ToolCallBlock,
  width: number,
  forceExpanded: boolean,
  cwd?: string
): string[]
{
  const label = `${chalk.bold(toolDisplayLabel(block.toolName, block.display))} `
  const duration =
    block.duration != null
      ? style('muted')(` ${formatElapsed(block.duration)}`)
      : ''
  // an MCP summary is a short cut of the arguments, so the pager reads them
  const summary =
    forceExpanded && block.display?.mcp ? undefined : block.display?.summary
  const whole = flattenUntrustedText(summary ?? stringifyForDisplay(block.args))
  const rowsFor = (summary: string, end = duration): string[] =>
    foldText(
      label +
        formatToolArgDisplay(
          block.toolName,
          block.args,
          summary,
          block.display,
          cwd
        ) +
        end,
      width
    )
  if (forceExpanded) return rowsFor(ellipsize(whole, FULL_SUMMARY_CHARS))

  const limit = Math.max(HEADER_ROWS, Math.ceil(HEADER_MIN_CHARS / width))
  // no more than fits is folded, so a tick stays cheap on a long command
  const room = limit * width
  const start = truncateLine(
    whole.slice(0, room * UNITS_PER_COLUMN),
    room + limit,
    ''
  )
  if (start === whole)
  {
    const rows = rowsFor(whole)
    if (rows.length <= limit) return rows
  }
  const pathSpan = findPathSpan(block.args, whole)
  if (pathSpan)
  {
    const rows = fitPathHeader(pathSpan, limit, room, rowsFor)
    if (rows) return rows
  }
  const kept = rowsFor(start, '').slice(0, limit)
  const lastRoom = Math.max(width - visibleWidth(duration) - 1, 1)
  const cut = truncateLine(kept.pop() ?? '', lastRoom, '')
  return [...kept, `${cut}…${duration}`]
}

// only a pending call depends on the spinner frame
function formatToolCall(
  block: ToolCallBlock,
  more: boolean,
  { width, cwd, forceExpanded }: View,
  spinnerTick = 0
): string[]
{
  const { mark, branch } = callMark(block, spinnerTick)
  return callHeaderRows(
    block,
    textWidth(width, OUTPUT_INDENT),
    forceExpanded,
    cwd
  ).map((row, index) =>
    index === 0
      ? `${fork(!more, branch)}${mark} ${row}`
      : `${stemFor(more)}  ${row}`
  )
}

const speaker = (label: string): string => `${sprig()} ${label}`

const thinkingRow = (text: string): string =>
  `${style('thinking')(' ┊')} ${text}`

const thinkingLabel = (): string => thinkingRow(style('thinking')('Thinking'))

// one line of reasoning, wrapped beside its rail
function formatThinkingLine(line: string, width: number): string[]
{
  return foldText(expandTabs(line), textWidth(width, TEXT_INDENT)).map((row) =>
    thinkingRow(style('muted')(row))
  )
}

// finished lines as rows, plus the text after them
interface ThinkingRows
{
  lines: string[]
  // sanitized finished lines, kept only while raw holds escapes: a later
  // terminator could rewrite them
  completed?: string
  completedLength: number
  tail: string
}

interface ThinkingCache extends ThinkingRows
{
  raw: string
  width: number
  generation: number
  colorLevel: number
}

// the one reply being streamed, cleared when it ends. it has no size cap: w/o
// it every flush would build the same rows again
let thinkingCache: ThinkingCache | undefined

const hasEscapeStart = (text: string): boolean =>
  text.includes('\x1b') || text.includes('\x9b')

// true when a chunk ended on the first half of a surrogate pair, so the next
// chunk must sanitize both halves together instead of turning them into U+FFFD
function endsInHighSurrogate(text: string): boolean
{
  if (text.length === 0) return false
  const code = text.charCodeAt(text.length - 1)
  return code >= 0xd800 && code <= 0xdbff
}

function appendCompletedThinking(
  lines: string[],
  completedSlice: string,
  width: number
): void
{
  for (const line of completedSlice.split('\n'))
  {
    appendLines(lines, physicalLines(formatThinkingLine(line, width), width))
  }
}

// text w/o escapes only adds to the unfinished line, so the rest stays as is
function extendThinking(cached: ThinkingCache, delta: string): ThinkingRows
{
  const text = cached.tail + sanitizeUntrustedText(delta)
  const end = text.lastIndexOf('\n') + 1
  if (end > 0)
  {
    appendCompletedThinking(cached.lines, text.slice(0, end - 1), cached.width)
  }
  return {
    lines: cached.lines,
    completedLength: cached.completedLength + end,
    tail: text.slice(end),
  }
}

// sanitize the whole input & keep the rows of finished lines it left alone
function rebuildThinking(
  cached: ThinkingCache | undefined,
  content: string,
  width: number
): ThinkingRows
{
  const text = sanitizeUntrustedText(content)
  const reusable =
    cached?.completed === undefined || text.startsWith(cached.completed)
      ? cached
      : undefined
  const lines = reusable?.lines ?? []
  const start = reusable?.completedLength ?? 0
  const end = text.lastIndexOf('\n') + 1
  if (end > start)
  {
    appendCompletedThinking(lines, text.slice(start, end - 1), width)
  }
  return {
    lines,
    completed: hasEscapeStart(content) ? text.slice(0, end) : undefined,
    completedLength: end,
    tail: text.slice(end),
  }
}

function formatStreamingThinking(
  content: string,
  width: number,
  generation: number
): string[]
{
  if (!content)
  {
    thinkingCache = undefined
    return []
  }
  const cached =
    thinkingCache?.width === width &&
    thinkingCache.generation === generation &&
    thinkingCache.colorLevel === chalk.level &&
    content.startsWith(thinkingCache.raw)
      ? thinkingCache
      : undefined
  const delta = content.slice(cached?.raw.length ?? 0)
  const rows =
    cached &&
    cached.completed === undefined &&
    !endsInHighSurrogate(cached.raw) &&
    !hasEscapeStart(delta)
      ? extendThinking(cached, delta)
      : rebuildThinking(cached, content, width)
  thinkingCache = {
    ...rows,
    raw: content,
    width,
    generation,
    colorLevel: chalk.level,
  }
  return [
    ...physicalLines([thinkingLabel()], width),
    ...rows.lines,
    ...physicalLines(formatThinkingLine(rows.tail, width), width),
  ]
}

// styled tool-arg summary; bash gets a '$ ' prefix
// format a tool call's arg summary; with CORAL_HYPERLINKS=1 a recognized
// path field is wrapped in an OSC 8 link after sanitization (the sanitizer
// would strip the escape sequence, so linking happens last)
function formatToolArgDisplay(
  toolName: string,
  args: Record<string, unknown>,
  argSummary: string,
  display?: ToolCallPresentation,
  cwd?: string
): string
{
  if (toolName === 'bash')
  {
    return style('muted')('$ ') + argSummary
  }

  return maybeLinkifyPathArg(args, argSummary, display, cwd)
}

const PATH_ARG_FIELDS = ['path', 'file_path', 'notebook_path'] as const

function maybeLinkifyPathArg(
  args: Record<string, unknown>,
  argSummary: string,
  display?: ToolCallPresentation,
  cwd?: string
): string
{
  if (!hyperlinksRequested() || display?.mcp) return argSummary

  for (const field of PATH_ARG_FIELDS)
  {
    const value = args[field]
    if (typeof value !== 'string' || value === '') continue

    const shown = flattenUntrustedText(value)
    if (!shown || !argSummary.includes(shown)) continue

    // a replacer fn keeps `$&` and friends in the path literal
    const link = buildFileLink(value, shown, { enabled: true, cwd })
    return argSummary.replace(shown, () => link)
  }
  return argSummary
}

function formatUserMessage(content: string, width: number): string[]
{
  const rows = expandTabs(sanitizeUntrustedText(content))
    .split('\n')
    .flatMap((line) => foldText(line, textWidth(width, TEXT_INDENT)))
  return [
    ...rows.map((row, index) =>
      band(
        'panel',
        ` ${index === 0 ? style('user')('›') : ' '} ${chalk.bold(row)}`,
        width
      )
    ),
    bandEdge('panel', width),
  ]
}

// tool output under its call: quiet when it worked, a tinted band when not
function formatToolResult(
  block: ToolResultBlock,
  more: boolean,
  { width, forceExpanded }: View
): string[]
{
  // collapse is decided here, not at construction, so ctrl+o reaches the
  // full (bounded) content the block retained
  const { text } = resolveToolResultView(block, forceExpanded)
  if (!text) return []
  const stem = stemFor(more)
  const rows = expandTabs(sanitizeUntrustedText(dropFinalNewline(text)))
    .split('\n')
    .map((line) => foldExact(line, textWidth(width, OUTPUT_INDENT)))
  if (!block.isError)
  {
    return rows.flat().map((row) => `${stem}  ${style('output')(row)}`)
  }
  // the fill starts one column before the status mark, so its stem is shorter
  const edge = more ? style('stem')(' │ ') : ' '.repeat(BAND_INDENT)
  const bandWidth = textWidth(width, BAND_INDENT)
  // the first line says what failed
  const [reason = [], ...rest] = rows
  return [
    ...[...reason.map((row) => style('error').bold(row)), ...rest.flat()].map(
      (row) => edge + band('fail', `   ${row}`, bandWidth)
    ),
    edge + bandEdge('fail', bandWidth),
  ]
}

// format a finalized output block into styled terminal lines
function formatFinalizedBlock(placed: Placed, view: View): string[]
{
  const { block, more } = placed
  const { width } = view
  switch (block.type)
  {
    case 'user':
      return formatUserMessage(block.content, width)

    case 'assistant':
      return [
        speaker(chalk.bold('Coral')),
        ...renderAssistantMarkdown(block.content, width),
      ]

    case 'thinking':
      return [
        thinkingLabel(),
        ...sanitizeUntrustedText(block.content)
          .split('\n')
          .flatMap((line) => formatThinkingLine(line, width)),
      ]

    case 'tool_call':
      return formatToolCall(block, more, view)

    case 'tool_result':
      return formatToolResult(block, more, view)

    case 'diff':
      return renderUnifiedDiff(
        dropFinalNewline(block.unified),
        Math.max(width - OUTPUT_INDENT, 12)
      ).map((line) => `${stemFor(more)}  ${line}`)

    case 'error':
      return [
        ` ${style('error').bold('✗')} ${style('error')('Error')}`,
        ...foldText(
          style('error')(sanitizeUntrustedText(block.content)),
          textWidth(width, TEXT_INDENT)
        ).map((row) => ' '.repeat(TEXT_INDENT) + row),
      ]

    case 'system':
      // preserve app-built chalk styling while stripping dangerous controls;
      // system blocks carry styled formatter output (/status, /theme, etc.)
      return sanitizeStyledText(block.content)
        .split('\n')
        .flatMap((line) =>
          foldExact(style('muted')(line), textWidth(width, TEXT_INDENT))
        )
        .map((row) => ' '.repeat(TEXT_INDENT) + row)
  }
}

// a pending call changes w/ every tick; all else is cached by identity, width,
// theme & place in the tree
function formatBlock(
  placed: Placed,
  view: View,
  spinnerTick: number
): string[]
{
  const { block, more } = placed
  return block.type === 'tool_call' && !block.status
    ? physicalLines(formatToolCall(block, more, view, spinnerTick), view.width)
    : getCachedBlockLines(placed, view)
}

interface Rows
{
  lines: string[]
  results: ToolResultSpan[]
}

function renderPlaced(
  { placed }: Plan,
  from: number,
  to: number,
  view: View,
  spinnerTick = 0
): Rows
{
  const lines: string[] = []
  const results: ToolResultSpan[] = []
  for (let index = from; index < to; index++)
  {
    const entry = placed[index]!
    appendLines(lines, gapBetween(placed[index - 1], entry))
    const start = lines.length
    appendLines(lines, formatBlock(entry, view, spinnerTick))
    if (entry.block.type === 'tool_result')
      results.push({ block: entry.block, start, end: lines.length })
  }
  return { lines, results }
}

export interface TranscriptOptions
{
  cwd?: string
  blocks: OutputBlock[]
  streaming: string
  width: number
  spinnerTick?: number
  showWaitingIndicator?: boolean
  waitingElapsed?: number
  streamingThinking?: string
  showThinking?: boolean
  // memoization input: callers re-render when the active theme changes
  themeGeneration?: number
  // render every tool result in full (the pager); default keeps the budgets
  forceExpanded?: boolean
  // effective chord shown when streamed reasoning is hidden; null means unbound
  toggleThinkingChord?: string | null
}

export interface ToolResultSpan
{
  block: OutputBlock
  start: number
  end: number
}

export function buildTranscriptLines(opts: TranscriptOptions): string[]
{
  return buildTranscriptLayout(opts).lines
}

export interface CommittedTranscript
{
  // shared w/ every caller: never mutate these arrays
  lines: string[]
  results: ToolResultSpan[]
  // blocks above the first pending tool call; everything below ticks live
  blockCount: number
}

const COMMITTED_CACHE = new WeakMap<
  readonly OutputBlock[],
  Map<string, CommittedTranscript>
>()
const MAX_COMMITTED_CACHE_ENTRIES = 4

// rows for the settled prefix of the transcript, cached on the blocks array
// identity: React replaces that array on every block change but not on the
// spinner tick or the stream flush, so ticks cost only the live tail
export function buildCommittedTranscript(
  opts: TranscriptOptions
): CommittedTranscript
{
  const {
    blocks,
    width,
    showThinking = true,
    themeGeneration = getThemeGeneration(),
    forceExpanded = false,
  } = opts
  const plan = planFor(blocks, showThinking)
  const blockCount = plan.settled
  const key = [
    width,
    forceExpanded ? 1 : 0,
    showThinking ? 1 : 0,
    themeGeneration,
    chalk.level,
    opts.cwd ?? '',
    forceExpanded ? 0 : toolResultExpansionRevision(),
    blockCount,
  ].join('|')
  let byKey = COMMITTED_CACHE.get(blocks)
  const cached = byKey?.get(key)
  if (cached)
  {
    byKey!.delete(key)
    byKey!.set(key, cached)
    return cached
  }

  const view = { width, themeGeneration, forceExpanded, cwd: opts.cwd }
  const built = { ...renderPlaced(plan, 0, blockCount, view), blockCount }
  if (!byKey)
  {
    byKey = new Map()
    COMMITTED_CACHE.set(blocks, byKey)
  }
  byKey.set(key, built)
  while (byKey.size > MAX_COMMITTED_CACHE_ENTRIES)
  {
    const oldest = byKey.keys().next().value
    if (oldest === undefined) break
    byKey.delete(oldest)
  }
  return built
}

// rows after the committed prefix: pending calls, streaming reasoning and
// text, and the waiting indicator. spans are relative to this tail, & fromBlock
// counts blocks as drawn, like blockCount
export function buildLiveTranscript(
  opts: TranscriptOptions,
  fromBlock: number
): Rows
{
  const {
    blocks,
    streaming,
    width,
    spinnerTick = 0,
    showWaitingIndicator = false,
    waitingElapsed = 0,
    streamingThinking = '',
    showThinking = true,
    themeGeneration = getThemeGeneration(),
    forceExpanded = false,
  } = opts
  const plan = planFor(blocks, showThinking)
  const view = { width, themeGeneration, forceExpanded, cwd: opts.cwd }
  const { lines, results } = renderPlaced(
    plan,
    fromBlock,
    plan.placed.length,
    view,
    spinnerTick
  )
  // the first live row needs a gap only if the block above left none
  let gap = gapBetween(plan.placed.at(-1))

  const thinking = formatStreamingThinking(
    showThinking ? streamingThinking : '',
    width,
    themeGeneration
  )
  if (thinking.length > 0)
  {
    appendLines(lines, gap)
    appendLines(lines, thinking)
  }
  else if (streamingThinking)
  {
    const chord =
      opts.toggleThinkingChord === undefined
        ? 'ctrl+t'
        : opts.toggleThinkingChord
    const hint = chord
      ? `${thinkingLabel()} ${style('muted')(`· ${chord} to show`)}`
      : thinkingLabel()
    appendLines(lines, gap)
    appendLines(lines, physicalLines([hint], width))
  }
  if (streamingThinking) gap = ['']

  // render streaming assistant text after reasoning
  if (streaming)
  {
    appendLines(
      lines,
      physicalLines([...gap, speaker(chalk.bold('Coral'))], width)
    )
    // stable rows are already wrapped to width inside renderStreamingMarkdown
    appendLines(
      lines,
      renderStreamingMarkdown(streaming, width, themeGeneration)
    )
  }
  else if (showWaitingIndicator)
  {
    appendLines(
      lines,
      physicalLines(
        [...gap, speaker(shimmerText('waiting for model...', waitingElapsed))],
        width
      )
    )
  }

  return { lines, results }
}

export function buildTranscriptLayout(opts: TranscriptOptions): {
  lines: string[]
  results: ToolResultSpan[]
}
{
  const committed = buildCommittedTranscript(opts)
  const live = buildLiveTranscript(opts, committed.blockCount)
  const offset = committed.lines.length
  return {
    lines: [...committed.lines, ...live.lines],
    results: [
      ...committed.results,
      ...live.results.map((span) => ({
        block: span.block,
        start: span.start + offset,
        end: span.end + offset,
      })),
    ],
  }
}

export function maxScrollOffset(
  totalLines: number,
  viewportHeight: number
): number
{
  return Math.max(totalLines - viewportHeight, 0)
}

// an edge row w/o the band it closes is only a stray strip; an edge under a
// failed call keeps its trunk
export function blankCutEdge(row: string): string
{
  const width = visibleWidth(row)
  if (row === bandEdge('panel', width)) return ''
  const edge = bandEdge('fail', width - BAND_INDENT)
  return edge && row.endsWith(edge) ? row.slice(0, -edge.length) : row
}

export function sliceViewport(
  lines: string[],
  viewportHeight: number,
  scrollOffset: number
): string[]
{
  const clampedOffset = Math.min(
    scrollOffset,
    maxScrollOffset(lines.length, viewportHeight)
  )
  const end = Math.max(lines.length - clampedOffset, 0)
  const start = Math.max(end - viewportHeight, 0)
  const visible = lines.slice(start, end)
  if (start > 0 && visible.length > 0) visible[0] = blankCutEdge(visible[0]!)
  return visible
}

export function padLinesTop(lines: string[], height: number): string[]
{
  return [...Array(Math.max(height - lines.length, 0)).fill(''), ...lines]
}

export function centerLinesVertical(lines: string[], height: number): string[]
{
  const topPad = Math.max(Math.floor((height - lines.length) / 2), 0)
  return [...Array(topPad).fill(''), ...lines]
}
