// src/tui/transcript/transcript.ts
// format conversation blocks into viewport-ready lines with visual hierarchy

import chalk from 'chalk'
import { renderUnifiedDiff } from './diff.js'
import {
  resolveToolResultView,
  toolResultCacheKey,
  toolResultExpansionRevision,
} from './expansion.js'
import { foldExact, foldText } from './markdown.js'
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
import { expandTabs, physicalLines, visibleWidth } from '../wrap.js'
import type { ToolCallPresentation } from '../../tools/tool.js'
import { ellipsize } from '../../utils/ellipsize.js'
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
    calls.forEach((call, index) =>
    {
      placed.push(place(call, true))
      const owned = outputs.filter((_, at) => owners[at] === index)
      placed.push(...owned.map((output) => place(output, true)))
    })
    const loose = outputs.filter((_, at) => owners[at]! < 0)
    placed.push(...loose.map((output) => place(output, false)))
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
  const expansion = toolResultCacheKey(placed.block, view.forceExpanded)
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

// the newline that ends most output would draw a second blank row
const dropFinalNewline = (text: string): string => text.replace(/\n$/, '')

// only a pending call depends on the spinner frame
function formatToolCall(
  block: ToolCallBlock,
  more: boolean,
  { width, cwd }: View,
  spinnerTick = 0
): string[]
{
  const { mark, branch } = callMark(block, spinnerTick)
  const label = chalk.bold(toolDisplayLabel(block.toolName, block.display))
  const args = formatToolArgDisplay(
    block.toolName,
    block.args,
    block.display,
    cwd
  )
  const duration =
    block.duration != null
      ? style('muted')(` ${formatElapsed(block.duration)}`)
      : ''
  return foldText(
    `${label} ${args}${duration}`,
    textWidth(width, OUTPUT_INDENT)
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

interface ThinkingCache
{
  raw: string
  completed: string
  width: number
  generation: number
  colorLevel: number
  lines: string[]
  lineChars: number
}

const MAX_THINKING_CACHE_BYTES = 2 * 1_024 * 1_024
let thinkingCache: ThinkingCache | undefined

// only completed lines are reusable; sanitize the whole input before comparing
// prefixes because a later control-sequence terminator can change earlier text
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
  const sanitized = sanitizeUntrustedText(content)
  const cached = thinkingCache
  const reusable =
    cached &&
    cached.width === width &&
    cached.generation === generation &&
    cached.colorLevel === chalk.level &&
    content.startsWith(cached.raw) &&
    sanitized.startsWith(cached.completed)
  const completed = sanitized.slice(0, sanitized.lastIndexOf('\n') + 1)
  const lines = reusable ? cached.lines : []
  let lineChars = reusable ? cached.lineChars : 0
  const previousLength = reusable ? cached.completed.length : 0
  const formatLine = (line: string): string[] =>
    physicalLines(formatThinkingLine(line, width), width)
  if (completed.length > previousLength)
  {
    for (const line of completed.slice(previousLength, -1).split('\n'))
    {
      const rows = formatLine(line)
      lines.push(...rows)
      lineChars += rows.reduce((total, row) => total + row.length, 0)
    }
  }
  const bytes = (content.length + completed.length + lineChars) * 2
  thinkingCache =
    bytes <= MAX_THINKING_CACHE_BYTES
      ? {
          raw: content,
          completed,
          width,
          generation,
          colorLevel: chalk.level,
          lines,
          lineChars,
        }
      : undefined
  return [
    ...physicalLines([thinkingLabel()], width),
    ...lines,
    ...formatLine(sanitized.slice(completed.length)),
  ]
}

// styled tool-arg summary; bash gets a '$ ' prefix
// format a tool call's arg summary; with CORAL_HYPERLINKS=1 a recognized
// path field is wrapped in an OSC 8 link after sanitization (the sanitizer
// would strip the escape sequence, so linking happens last)
function formatToolArgDisplay(
  toolName: string,
  args: Record<string, unknown>,
  display?: ToolCallPresentation,
  cwd?: string
): string
{
  const argSummary = summarizeToolArgs(args, display)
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
    lines.push(...gapBetween(placed[index - 1], entry))
    const start = lines.length
    lines.push(...formatBlock(entry, view, spinnerTick))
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
  if (thinking.length > 0) lines.push(...gap, ...thinking)
  else if (streamingThinking)
  {
    const hint = `${thinkingLabel()} ${style('muted')('· ctrl+t to show')}`
    lines.push(...gap, ...physicalLines([hint], width))
  }
  if (streamingThinking) gap = ['']

  // render streaming assistant text after reasoning
  const live: string[] = []
  if (streaming)
  {
    live.push(
      ...gap,
      speaker(chalk.bold('Coral')),
      ...renderStreamingMarkdown(streaming, width, themeGeneration)
    )
  }
  else if (showWaitingIndicator)
  {
    live.push(...gap, speaker(shimmerText('thinking...', waitingElapsed)))
  }

  lines.push(...physicalLines(live, width))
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
