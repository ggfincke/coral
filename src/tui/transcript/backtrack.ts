// src/tui/transcript/backtrack.ts
// esc-esc backtrack turns, previews, and selector line rendering

import chalk from 'chalk'
import { selectionStyle, style } from '../theme.js'
import { padEnd, truncateLine } from '../wrap.js'
import { sanitizeUntrustedLine } from '../../utils/untrusted-text.js'
import type { OllamaMessage } from '../../types/inference.js'
import { findUserTurnStarts, type UndoTurn } from '../../types/undo.js'

const PREVIEW_MAX_CHARS = 80
// rows jumped by pageUp/pageDown in the selector
const PAGE_ROWS = 10

export interface BacktrackTurn
{
  // conversation-message index of the user message that starts this turn
  startIndex: number
  content: string
}

export interface BacktrackLinesOptions
{
  turns: BacktrackTurn[]
  selectedIndex: number
  width: number
  height: number
}

export interface BacktrackInputState
{
  selectedIndex: number
}

export interface BacktrackInputKey
{
  upArrow?: boolean
  downArrow?: boolean
  pageUp?: boolean
  pageDown?: boolean
}

export interface BacktrackInputResult
{
  handled: boolean
  state: BacktrackInputState
}

// list restorable turns oldest-first; displayContent keeps the raw prompt
// when attachment expansion rewrote the stored content
export function buildBacktrackTurns(
  messages: readonly OllamaMessage[],
  undo: readonly UndoTurn[] = []
): BacktrackTurn[]
{
  const turns: BacktrackTurn[] = []
  for (const index of findUserTurnStarts(messages, undo))
  {
    const message = messages[index]!
    turns.push({
      startIndex: index,
      content: message.displayContent ?? message.content,
    })
  }
  return turns
}

// collapse a stored prompt into one bounded selector row
export function previewBacktrackTurn(content: string): string
{
  const flat = sanitizeUntrustedLine(content)
  return flat.length > PREVIEW_MAX_CHARS
    ? `${flat.slice(0, PREVIEW_MAX_CHARS - 1)}…`
    : flat
}

export function moveBacktrackSelection(
  current: number,
  delta: number,
  count: number
): number
{
  if (count <= 0) return 0
  return Math.min(Math.max(current + delta, 0), count - 1)
}

export function reduceBacktrackInput(
  state: BacktrackInputState,
  key: BacktrackInputKey,
  count: number,
  pageSize = PAGE_ROWS
): BacktrackInputResult
{
  const delta = key.upArrow
    ? -1
    : key.downArrow
      ? 1
      : key.pageUp
        ? -pageSize
        : key.pageDown
          ? pageSize
          : 0
  if (delta === 0) return { handled: false, state }

  return {
    handled: true,
    state: {
      selectedIndex: moveBacktrackSelection(state.selectedIndex, delta, count),
    },
  }
}

function formatTurnRow(
  turn: BacktrackTurn,
  selected: boolean,
  width: number
): string[]
{
  const marker = selected ? '›' : ' '
  const preview = previewBacktrackTurn(turn.content)
  const text = selected ? chalk.bold(preview) : preview
  const row = truncateLine(` ${marker} ${text}`, width)
  return [selected ? selectionStyle()(padEnd(row, width)) : row]
}

export function buildBacktrackLines(opts: BacktrackLinesOptions): string[]
{
  const width = Math.max(Math.floor(opts.width), 0)
  const height = Math.max(Math.floor(opts.height), 0)
  if (width === 0 || height === 0) return []
  const lines: string[] = [
    `${style('primary').bold('backtrack')} ${style('muted')('fork from this prompt')}`,
    style('muted')('enter forks · esc cancels'),
    style('muted')('Original saved; files and todo board stay current.'),
  ]
    .slice(0, Math.max(height - 1, 0))
    .map((line) => truncateLine(line, width))

  if (opts.turns.length === 0)
  {
    lines.push(truncateLine(style('muted')('  no earlier prompts'), width))
    return lines.slice(0, height)
  }

  const selectedIndex = Math.min(
    Math.max(opts.selectedIndex, 0),
    opts.turns.length - 1
  )
  const formattedRows = opts.turns.map((turn) =>
    formatTurnRow(turn, turn === opts.turns[selectedIndex], width)
  )

  // keep the selected row visible in short viewports
  const availableHeight = Math.max(height - lines.length, 1)
  let startIndex = 0
  let usedHeight = formattedRows
    .slice(0, selectedIndex + 1)
    .reduce((total, row) => total + row.length, 0)
  while (usedHeight > availableHeight && startIndex < selectedIndex)
  {
    usedHeight -= formattedRows[startIndex]!.length
    startIndex++
  }

  let endIndex = selectedIndex + 1
  while (
    endIndex < formattedRows.length &&
    usedHeight + formattedRows[endIndex]!.length <= availableHeight
  )
  {
    usedHeight += formattedRows[endIndex]!.length
    endIndex++
  }

  for (let index = startIndex; index < endIndex; index++)
  {
    lines.push(...formattedRows[index]!)
  }
  return lines.slice(0, height)
}
