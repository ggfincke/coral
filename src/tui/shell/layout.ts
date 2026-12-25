// src/tui/shell/layout.ts
// fit the screen frame (header, status, stats & key hints) into terminal rows

import chalk from 'chalk'
import { basename } from 'node:path'
import wrapAnsi from 'wrap-ansi'
import { rule, sprig } from '../paint.js'
import { buildStatusLine } from '../run/status-line.js'
import { style, type Role } from '../theme.js'
import { sanitizeUntrustedText } from '../transcript/sanitize.js'
import { padEnd, truncateLine, visibleWidth } from '../wrap.js'
import { buildStats, type MetricValues } from './metrics.js'
import { userHome } from '../../utils/coral-home.js'

export interface HeaderOptions
{
  cwd: string
  model: string
  yolo: boolean
  width: number
}

// sprig plus the space after it
const MARK_COLUMNS = 4

export function buildHeaderLine(opts: HeaderOptions): string
{
  const width = Math.max(opts.width, 1)
  const permission = opts.yolo
    ? style('warning').bold('[YOLO]')
    : style('user')('[ask]')
  const brand = style('primary').bold('coral')
  const modelBudget = Math.max(width - visibleWidth(permission) - 15, 0)
  const model = truncateLine(
    sanitizeUntrustedText(opts.model || 'pick a model').replace(/\s+/gu, ' '),
    Math.min(modelBudget, Math.floor(width * 0.4))
  )
  const right = model ? `${style('output')(model)}  ${permission}` : permission
  const leftBudget = Math.max(width - visibleWidth(right) - 2, 0)
  const cwd = sanitizeUntrustedText(opts.cwd).replace(/\s+/gu, ' ')
  const home = userHome()
  const shortened =
    cwd === home
      ? '~'
      : cwd.startsWith(`${home}/`)
        ? `~${cwd.slice(home.length)}`
        : cwd
  const pathBudget = Math.max(leftBudget - 7, 0)
  const workspace =
    visibleWidth(shortened) <= pathBudget
      ? shortened
      : truncateLine(basename(cwd) || cwd, pathBudget)
  const name = workspace ? `${brand}  ${chalk.bold(workspace)}` : brand
  // the sprig never costs a column of the path
  const mark =
    visibleWidth(name) + MARK_COLUMNS <= leftBudget ? `${sprig()} ` : ''
  const left = truncateLine(mark + name, leftBudget)
  return truncateLine(
    padEnd(left, Math.max(width - visibleWidth(right), 0)) + right,
    width,
    ''
  )
}

// one waiting message; the id is what /queue edit & remove take
export function buildQueueRow(
  entry: { id: number; text: string },
  width: number
): string
{
  const id = `#${entry.id}`
  const text = sanitizeUntrustedText(entry.text).replace(/\s+/gu, ' ')
  return buildStatusLine(
    ` ${style('user')('↳')} ${truncateLine(text, width - id.length - 5)}`,
    style('muted')(id),
    width
  )
}

export interface RunStatus
{
  // sprig color
  mark: Role
  text: string
  elapsed: string | null
  notices: string[]
}

// columns reserves a hint's widest form, so its place never depends on the text
export interface Hint
{
  text: string
  columns: number
}

const SEPARATOR = ' · '
// a run's clock grows from 1.5s to 59m 59s without moving its hint
const ELAPSED_COLUMNS = 7

const toHint = (text: string): Hint => ({ text, columns: visibleWidth(text) })

function joinHints(hints: readonly Hint[]): Hint
{
  return {
    text: hints
      .map((hint) => hint.text)
      .filter(Boolean)
      .join(SEPARATOR),
    columns: hints.reduce(
      (sum, hint, index) => sum + hint.columns + (index ? SEPARATOR.length : 0),
      0
    ),
  }
}

// share rows between hints where they fit, a hint too long for one is cut
function packHints(hints: readonly Hint[], width: number): string[]
{
  const rows: Hint[][] = []
  for (const hint of hints)
  {
    const row = rows.at(-1)
    if (row && joinHints([...row, hint]).columns <= width) row.push(hint)
    else rows.push([hint])
  }
  return rows.map((row) =>
    style('muted')(truncateLine(joinHints(row).text, width))
  )
}

function statusText(
  { mark, text, notices }: RunStatus,
  elapsed: string | null
)
{
  const ink = mark === 'warning' ? style('warning') : chalk
  return [
    ink.bold(text),
    ...(elapsed ? [elapsed] : []),
    ...notices.map((notice) => style('warning')(notice)),
  ].join(style('muted')(SEPARATOR))
}

// roomy adds air, plain drops it, tight also drops rules & packs the stats,
// bare even gives up the columns kept for the clock
type Density = 'roomy' | 'plain' | 'tight' | 'bare'

interface StatusRows
{
  rows: string[]
  // hints that did not fit beside the status
  overflow: Hint[]
}

function buildStatusRows(
  status: RunStatus,
  hints: Hint[],
  width: number,
  density: Density
): StatusRows
{
  const line = statusText(status, status.elapsed)
  const reserved = statusText(
    status,
    status.elapsed &&
      '0'.repeat(Math.max(status.elapsed.length, ELAPSED_COLUMNS))
  )
  const mark = `${sprig(status.mark)} `
  const used = MARK_COLUMNS + visibleWidth(reserved)
  if (used > width)
  {
    const wrap = (text: string, columns: number): string[] =>
      wrapAnsi(text, Math.max(columns, 1), {
        hard: true,
        trim: false,
        wordWrap: true,
      }).split('\n')
    if (density === 'bare') return { rows: wrap(line, width), overflow: hints }
    // the sprig goes before a row does
    const indent = density === 'tight' ? 0 : MARK_COLUMNS
    const wrapped = wrap(line, width - indent)
    const rows = wrap(reserved, width - indent).map(
      (_, index) =>
        (index ? ' '.repeat(indent) : indent ? mark : '') +
        (wrapped[index] ?? '')
    )
    return { rows, overflow: hints }
  }
  const room = width - used - 2
  // drop hints from the left: the last one belongs to the status itself
  let beside = hints
  while (beside.length && joinHints(beside).columns > room)
    beside = beside.slice(1)
  return {
    rows: [
      buildStatusLine(
        mark + line,
        style('muted')(joinHints(beside).text),
        width
      ),
    ],
    overflow: hints.slice(0, hints.length - beside.length),
  }
}

export interface FrameOptions
{
  width: number
  rows: number
  header: string
  // null while an overlay draws its own title
  status: RunStatus | null
  // hints for the right of the status row, most droppable first
  hints: Hint[]
  // hints for the last rows
  keys: string[]
  stats: MetricValues | null
  // rows the middle of the screen must keep, and where it stops feeling cramped
  need: number
  comfort: number
}

export interface Frame
{
  head: string[]
  status: string[]
  // stats & keys; key rows may be one column wider than the frame
  foot: string[]
  // rows left for everything in between
  room: number
}

function drawFrame(opts: FrameOptions, density: Density): Frame
{
  const { width, header } = opts
  const roomy = density === 'roomy'
  const tight = density === 'tight' || density === 'bare'
  // the longest key row is one column over at 60, the side margin takes it
  const keyWidth = width + 1
  const { rows, overflow } = opts.status
    ? buildStatusRows(opts.status, opts.hints, width, density)
    : { rows: [], overflow: [] }
  // a key hint too long for one row breaks at its separators, unless bare
  const split = (key: string): Hint[] =>
    (density === 'bare' || visibleWidth(key) <= keyWidth
      ? [key]
      : key.split(SEPARATOR)
    ).map(toHint)
  const [first = [], ...rest] = opts.keys.map(split)
  const moved = tight && overflow.length ? [joinHints(overflow)] : overflow
  const stats = opts.stats
    ? buildStats(opts.stats, width, tight)
    : { rows: [], joints: [] }
  const head = tight ? [header] : [header, rule(width)]
  const status = roomy && rows.length ? ['', ...rows] : rows
  const foot = [
    ...(roomy && opts.stats ? [rule(width, stats.joints)] : []),
    ...stats.rows,
    ...packHints([...first, ...moved, ...rest.flat()], keyWidth),
  ]
  return {
    head,
    status,
    foot,
    room: Math.max(opts.rows - head.length - status.length - foot.length, 0),
  }
}

// the most decorated frame that leaves the middle of the screen enough rows
export function buildFrame(opts: FrameOptions): Frame
{
  const roomy = drawFrame(opts, 'roomy')
  if (roomy.room >= opts.comfort) return roomy
  const plain = drawFrame(opts, 'plain')
  if (plain.room >= opts.comfort) return plain
  const tight = drawFrame(opts, 'tight')
  return tight.room >= opts.need ? tight : drawFrame(opts, 'bare')
}
