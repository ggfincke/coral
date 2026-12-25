// src/tui/transcript/todo-panel.ts
// hang the active task list from the status row

import chalk from 'chalk'
import type { TodoItem, TodoStatus } from '../../types/todo.js'
import { sanitizeUntrustedText } from '../../utils/untrusted-text.js'
import { fork, TREE_INDENT, trunk } from '../paint.js'
import { style } from '../theme.js'
import { padEnd, truncateLine, visibleWidth } from '../wrap.js'

// cap rendered rows so a long list can't swallow the transcript viewport
const MAX_ROWS = 8

// TUI task glyphs
const TODO_MARK: Record<TodoStatus, string> = {
  pending: '○',
  in_progress: '●',
  completed: '✓',
}

// task text comes from the model (or a session file): strip terminal
// controls & collapse newlines so one todo stays one row
function todoText(todo: TodoItem): string
{
  return sanitizeUntrustedText(todo.content).replace(/\s+/gu, ' ')
}

export function todoRowText(todo: TodoItem): string
{
  return `${TODO_MARK[todo.status]} ${todoText(todo)}`
}

export function strikeIfDone(todo: TodoItem, text: string): string
{
  return todo.status === 'completed' ? chalk.strikethrough(text) : text
}

function buildTodoRow(todo: TodoItem, width: number): string
{
  const mark = TODO_MARK[todo.status]
  const text = truncateLine(todoText(todo), Math.max(width - 2, 0))
  if (todo.status === 'in_progress') return `${style('mark')(mark)} ${text}`
  if (todo.status === 'pending') return style('muted')(`${mark} ${text}`)
  return `${style('success')(mark)} ${strikeIfDone(todo, style('muted')(text))}`
}

const countDone = (todos: TodoItem[]): string =>
  `${todos.filter((todo) => todo.status === 'completed').length}/${todos.length}`

// one row for screens too short for the whole list
export function buildTodoSummary(todos: TodoItem[], width: number): string
{
  const active = todos.find((todo) => todo.status === 'in_progress')
  const text = active
    ? `tasks ${countDone(todos)} · /todo · ${todoText(active)}`
    : `tasks ${countDone(todos)} · /todo`
  return fork(true) + style('muted')(truncateLine(text, width - TREE_INDENT))
}

// keep the active or first unfinished task visible when the list exceeds the cap
function todoWindowStart(todos: TodoItem[]): number
{
  if (todos.length <= MAX_ROWS) return 0
  const active = todos.findIndex((todo) => todo.status === 'in_progress')
  const focus =
    active >= 0
      ? active
      : todos.findIndex((todo) => todo.status !== 'completed')
  if (focus < MAX_ROWS) return 0
  return Math.min(focus, todos.length - MAX_ROWS)
}

// returns [] when the list is empty so callers can skip the panel entirely
export function buildTodoPanel(todos: TodoItem[], width: number): string[]
{
  if (todos.length === 0) return []

  const room = Math.max(width - TREE_INDENT, 1)
  const start = todoWindowStart(todos)
  const end = Math.min(start + MAX_ROWS, todos.length)
  const rows = todos.slice(start, end).map((todo) => buildTodoRow(todo, room))
  if (start > 0)
    rows.unshift(style('muted')(truncateLine(`…+${start} above`, room)))
  const hiddenBelow = todos.length - end
  if (hiddenBelow > 0)
    rows.push(style('muted')(truncateLine(`…+${hiddenBelow} more`, room)))
  const lines = rows.map((row, index) => fork(index === rows.length - 1) + row)

  const count = `${style('muted')('tasks')} ${chalk.bold(countDone(todos))}`
  const countAt = width - visibleWidth(count)
  // a long first task keeps its text & pushes the count to a row of its own
  if (visibleWidth(lines[0]!) + 2 > countAt) lines.unshift(trunk())
  lines[0] = truncateLine(padEnd(lines[0]!, countAt) + count, width)
  return lines
}
