// src/tui/paint.ts
// shared shapes for the open look: sprig, branches, chips, panels & rules

import chalk from 'chalk'
import {
  activeFills,
  colorStyle,
  fillStyle,
  style,
  type Fill,
  type Role,
} from './theme.js'
import { padEnd, truncateLine, visibleWidth } from './wrap.js'

// three branches in three cells; marks each "who is active" line
export const sprig = (role: Role = 'mark'): string => style(role)('▚▙▞')

// branches hang from the middle of the sprig, so its second column is the stem
export const TREE_INDENT = 4
export const trunk = (role: Role = 'stem'): string => style(role)(' │  ')
export const fork = (last: boolean, role: Role = 'stem'): string =>
  style(role)(last ? ' ╰─ ' : ' ├─ ')

// colors of the bar that stands in for a band's fill
const BARS: Partial<Record<Fill, Role>> = { panel: 'user', fail: 'error' }

// pad to an exact width so the fill reaches the edge; w/o fills a bar takes the
// blank first column, unless the row has a mark of its own
export function band(
  fill: Fill,
  text: string,
  width: number,
  marked = false
): string
{
  const padded = padEnd(text, width)
  const paint = fillStyle(fill)
  if (paint) return paint(padded)
  const bar = BARS[fill]
  return bar && !marked && padded.startsWith(' ')
    ? style(bar)('│') + padded.slice(1)
    : padded
}

// half-row edge under a band, drawn inside a blank row that spacing costs
// anyway; just the blank w/o fills
export function bandEdge(fill: Fill, width: number): string
{
  const fills = activeFills()
  return fills ? colorStyle(fills[fill])('▀'.repeat(Math.max(width, 0))) : ''
}

// solid key or label; 'text' is the neutral chip. inverse stands in w/o fills
// & brackets w/o any styles, so width never changes
export function chip(role: Role | 'text', label: string): string
{
  if (chalk.level === 0) return `(${label})`
  const fills = activeFills()
  if (!fills)
  {
    const ink = role === 'text' ? chalk : style(role)
    return ink.bold.inverse(` ${label} `)
  }
  const { r, g, b } = fills.chipText
  const ink = role === 'text' ? colorStyle(fills.text) : style(role)
  // inverse swaps the chip color into the background
  return ink.bgRgb(r, g, b).bold.inverse(` ${label} `)
}

export interface Panel
{
  fill: Fill
  width: number
  // styled label on the top edge
  tab?: string
  // border color when the panel cannot be filled
  outline: Role
}

// columns a panel row has for content
export const panelInnerWidth = (width: number): number => Math.max(width - 4, 1)

// a filled panel's edges are half rows, so it costs what a border does
export function panelTop({ fill, width, tab, outline }: Panel): string
{
  const fills = activeFills()
  const label = tab ? ` ${truncateLine(tab, Math.max(width - 6, 0))} ` : ''
  if (fills)
  {
    const title = label ? (fillStyle(fill)?.(label) ?? label) : ''
    const rest = Math.max(width - visibleWidth(title), 0)
    return title + colorStyle(fills[fill])('▄'.repeat(rest))
  }
  const ink = style(outline)
  const rest = Math.max(width - 3 - visibleWidth(label), 0)
  return ink('╭─') + label + ink(`${'─'.repeat(rest)}╮`)
}

export function panelRow(panel: Panel, content: string): string
{
  const inner = panelInnerWidth(panel.width)
  const text = padEnd(truncateLine(content, inner), inner)
  const paint = fillStyle(panel.fill)
  if (paint) return paint(padEnd(` ${text}`, panel.width))
  const side = style(panel.outline)('│')
  return `${side} ${text} ${side}`
}

export function panelBottom({ fill, width, outline }: Panel): string
{
  return activeFills()
    ? bandEdge(fill, width)
    : style(outline)(`╰${'─'.repeat(Math.max(width - 2, 0))}╯`)
}

// thin rule; joints connect it to dividers in the row below or above
export function rule(
  width: number,
  joints: readonly number[] = [],
  joint: '┬' | '┴' = '┬'
): string
{
  return style('line')(
    Array.from({ length: Math.max(width, 0) }, (_, column) =>
      joints.includes(column) ? joint : '─'
    ).join('')
  )
}
