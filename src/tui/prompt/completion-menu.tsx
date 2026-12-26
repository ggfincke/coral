// src/tui/prompt/completion-menu.tsx
// slash-command and @-file suggestion rows under the prompt

import { chip } from '../paint.js'
import { style } from '../theme.js'
import type { CompletionItem, CompletionKind } from './completion.js'
import { fitPromptLine } from './prompt-render.js'

export interface CompletionMenuRow
{
  text: string
  selected: boolean
  detail: boolean
}

// one shared row model supplies both rendering and the composer's height
export function buildCompletionMenuRows(
  items: CompletionItem[],
  selectedIndex: number,
  kind: CompletionKind,
  width: number,
  maxRows: number,
  footer?: string
): CompletionMenuRow[]
{
  const budget = Math.max(0, Math.floor(maxRows))
  if (budget === 0 || (items.length === 0 && !footer)) return []
  if (items.length === 0)
  {
    return [
      {
        text: fitPromptLine(`  ${footer}`, width),
        selected: false,
        detail: true,
      },
    ]
  }
  const selected = Math.max(0, Math.min(selectedIndex, items.length - 1))
  const detail = items[selected]?.detail ?? footer
  const detailRows = detail && budget > 1 ? 1 : 0
  const resultRows = Math.min(items.length, budget - detailRows)
  const start = Math.max(
    0,
    Math.min(
      selected - Math.floor((resultRows - 1) / 2),
      items.length - resultRows
    )
  )
  const sigil = kind === 'command' ? '/' : '@'
  // the picked row's chip is one column wider than its text
  const itemWidth = width - 1
  const rows = items.slice(start, start + resultRows).map((item, index) => ({
    text: fitPromptLine(
      `${start + index === selected ? '›' : ' '} ${sigil}${item.label}`,
      itemWidth
    ),
    selected: start + index === selected,
    detail: false,
  }))
  if (detailRows)
  {
    rows.push({
      text: fitPromptLine(`  ${detail}`, width),
      selected: false,
      detail: true,
    })
  }
  return rows
}

// the composer is filled w/ the usual selection color, so the pick is a chip
export function renderCompletionRow(row: CompletionMenuRow): string
{
  if (row.detail) return style('muted')(row.text)
  if (!row.selected) return row.text
  return (
    style('primary')(row.text.slice(0, 1)) + chip('primary', row.text.slice(2))
  )
}
