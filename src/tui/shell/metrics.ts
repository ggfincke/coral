// src/tui/shell/metrics.ts
// shared token, throughput, and duration formatting for TUI surfaces

import { pluralize } from '../../utils/pluralize.js'
import chalk from 'chalk'
import wrapAnsi from 'wrap-ansi'
import { padEnd, visibleWidth } from '../wrap.js'
import { style } from '../theme.js'
import type { SessionCostSnapshot } from '../../types/session-cost.js'
import { formatSessionCost } from './session-cost.js'

export interface MetricValues
{
  decodeTps: number
  prefillTps: number
  contextEstimated?: boolean
  contextTokens: number
  contextWindow: number
  sessionTokens: number
  sessionCost?: SessionCostSnapshot | null
}

interface Stat
{
  value: string
  unit: string
  // columns kept for the value & unit, so later digits move nothing
  valueColumns: number
  unitColumns: number
  // context use, drawn as a gauge where there is room
  percent?: number
}

interface StatRows
{
  rows: string[]
  // divider columns, for the rule above
  joints: number[]
}

// two columns fit from a 60-column terminal up
const STRIP_MIN_WIDTH = 58
const DIVIDER_COLUMNS = 4
const GAUGE_COLUMNS = 12
const GAUGE_MIN_COLUMNS = 6

function collectStats(values: MetricValues): Stat[]
{
  const rate = (tps: number): string =>
    formatTokensPerSecond(tps).replace(/ tok\/s$/, '') || '—'
  const stat = (value: string, unit: string, valueColumns: number): Stat => ({
    value,
    unit,
    valueColumns: Math.max(valueColumns, visibleWidth(value)),
    unitColumns: visibleWidth(unit),
  })
  const { contextTokens, contextWindow } = values
  const known = contextWindow > 0
  const limit = known ? formatTokenCount(contextWindow) : '—'
  const used = `${values.contextEstimated ? '~' : ''}${formatTokenCount(contextTokens)}`
  const percent = known ? percentOfWindow(contextTokens, contextWindow) : null
  const context: Stat = {
    // ~ and the count can grow as wide as the window itself
    ...stat(
      `${used}/${limit}`,
      `ctx (${percent === null ? '—' : `${percent}%`})`,
      Math.max(2 * limit.length + 2, 12)
    ),
    unitColumns: 'ctx (100%)'.length,
    percent: percent ?? undefined,
  }
  const stats = [
    stat(rate(values.decodeTps), 'tok/s', 5),
    stat(rate(values.prefillTps), 'tok/s prefill', 5),
    context,
    stat(formatTokenCount(values.sessionTokens), 'tok since open', 7),
  ]
  const cost = values.sessionCost && formatSessionCost(values.sessionCost)
  if (cost) stats.push(stat(cost, 'session', 9))
  return stats
}

const statText = ({ value, unit }: Stat): string =>
  `${chalk.bold(value)} ${style('muted')(unit)}`

function gauge(percent: number, columns: number): string
{
  const filled = percent
    ? Math.max(Math.round((columns * percent) / 100), 1)
    : 0
  const role = percent >= 90 ? 'error' : percent >= 75 ? 'warning' : 'user'
  return (
    style(role)('━'.repeat(filled)) +
    style('line')('─'.repeat(columns - filled))
  )
}

// fixed columns w/ dividers; null when the stats do not fit in that many
function buildStatGrid(
  stats: readonly Stat[],
  perRow: number,
  width: number
): StatRows | null
{
  const columns = Array.from({ length: perRow }, (_, column) =>
  {
    const cells = stats.filter((_, index) => index % perRow === column)
    return {
      value: Math.max(...cells.map((cell) => cell.valueColumns)),
      unit: Math.max(...cells.map((cell) => cell.unitColumns)),
      gauge: cells.some((cell) => cell.percent !== undefined),
    }
  })
  const size = (column: { value: number; unit: number }): number =>
    column.value + 1 + column.unit
  const total = columns.reduce(
    (sum, column) => sum + size(column),
    DIVIDER_COLUMNS * (perRow - 1)
  )
  if (total > width) return null
  // stacked rows only show a full gauge, a single row takes a short one
  const spare = Math.min(width - total - 1, GAUGE_COLUMNS)
  const least = perRow === stats.length ? GAUGE_MIN_COLUMNS : GAUGE_COLUMNS
  const gaugeColumns = spare >= least ? spare : 0

  const joints: number[] = []
  const starts = columns.map(() => 0)
  let at = 0
  columns.forEach((column, index) =>
  {
    starts[index] = at
    at += size(column) + (column.gauge && gaugeColumns ? 1 + gaugeColumns : 0)
    if (index < perRow - 1) joints.push(at + 2)
    at += DIVIDER_COLUMNS
  })

  const rows: string[] = []
  for (let from = 0; from < stats.length; from += perRow)
  {
    let row = ''
    columns.forEach((column, index) =>
    {
      const cell = stats[from + index]
      if (index) row = padEnd(row, joints[index - 1]!) + style('line')('│')
      if (!cell) return
      row = padEnd(row, starts[index]!)
      row += ' '.repeat(column.value - visibleWidth(cell.value))
      row += statText(cell)
      if (cell.percent !== undefined && gaugeColumns)
        row =
          padEnd(row, starts[index]! + size(column) + 1) +
          gauge(cell.percent, gaugeColumns)
    })
    rows.push(row)
  }
  return { rows, joints }
}

// keep each measurement intact where possible, wrapping instead of dropping it
function packStats(stats: readonly Stat[], width: number): string[]
{
  const budget = Math.max(width, 1)
  const lines: string[] = []
  let row = ''
  for (const group of stats.map(statText))
  {
    const next = row ? `${row}  ${group}` : group
    if (visibleWidth(next) <= budget)
    {
      row = next
      continue
    }
    if (row) lines.push(row)
    row = ''
    if (visibleWidth(group) <= budget) row = group
    else
    {
      lines.push(
        ...wrapAnsi(group, budget, {
          hard: true,
          trim: false,
          wordWrap: true,
        }).split('\n')
      )
    }
  }
  if (row) lines.push(row)
  return lines
}

// one divided row when it fits, else stacked columns; narrow or packed frames
// flow the stats instead, which costs the fewest rows
export function buildStats(
  values: MetricValues,
  width: number,
  packed: boolean
): StatRows
{
  const stats = collectStats(values)
  if (!packed && width >= STRIP_MIN_WIDTH)
  {
    for (const perRow of [stats.length, Math.ceil(stats.length / 2), 2])
    {
      const grid = buildStatGrid(stats, perRow, width)
      if (grid) return grid
    }
  }
  return { rows: packStats(stats, width), joints: [] }
}

export function formatElapsed(ms: number): string
{
  if (ms < 60_000)
  {
    return `${(ms / 1000).toFixed(1)}s`
  }

  const minutes = Math.floor(ms / 60_000)
  const seconds = Math.floor((ms % 60_000) / 1000)
  return `${minutes}m ${String(seconds).padStart(2, '0')}s`
}

export function formatTokenCount(tokens: number): string
{
  // everything that rounds to 1000.0k already reads as a million
  if (tokens >= 999_950) return `${(tokens / 1_000_000).toFixed(1)}M`
  if (tokens >= 1000) return `${(tokens / 1000).toFixed(1)}k`
  return String(tokens)
}

// sub-second precision in ms, otherwise delegate to formatElapsed (floors seconds)
export function formatDurationNs(ns: number): string
{
  const ms = ns / 1e6
  if (ms < 1000) return `${ms.toFixed(0)}ms`
  return formatElapsed(ms)
}

export function computeTokensPerSecond(
  tokens: number,
  durationNs: number | undefined
): number
{
  if (!tokens || !durationNs || durationNs <= 0) return 0
  return tokens / (durationNs / 1e9)
}

export function formatTokensPerSecond(tps: number): string
{
  if (tps <= 0) return ''
  if (tps >= 100) return `${Math.round(tps)} tok/s`
  return `${tps.toFixed(1)} tok/s`
}

// clamp context occupancy to a whole percent (callers guard contextWindow > 0)
function percentOfWindow(tokens: number, contextWindow: number): number
{
  return Math.min(Math.round((tokens / contextWindow) * 100), 100)
}

// frozen-prefix coverage for /status — tokens Coral keeps byte-stable across
// compaction, with a percentage of the pinned window when known. this is
// what Coral froze to enable prefix reuse, not a measured server-side cache hit
export function formatFrozenPrefixCoverage(
  tokens: number,
  contextWindow: number,
  summaryBlocks: number
): string
{
  const blocks = pluralize(summaryBlocks, 'block')
  const size = formatTokenCount(tokens)

  if (contextWindow > 0)
  {
    const pct = percentOfWindow(tokens, contextWindow)
    return `~${size} kept stable (${pct}% of ctx, ${blocks})`
  }

  return `~${size} kept stable (${blocks})`
}
