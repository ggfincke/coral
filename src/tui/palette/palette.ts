// src/tui/palette/palette.ts
// command palette entries, ranking, and terminal-line rendering

import chalk from 'chalk'
import {
  activeFills,
  getThemeGeneration,
  inverse,
  selectionStyle,
  style,
} from '../theme.js'
import {
  band,
  chip,
  panelBottom,
  panelInnerWidth,
  panelRow,
  panelTop,
  type Panel,
} from '../paint.js'
import {
  sanitizeUntrustedLine,
  sanitizeUntrustedText,
} from '../../utils/untrusted-text.js'
import { padEnd, physicalLines, truncateLine, visibleWidth } from '../wrap.js'
import {
  appendDraftInput,
  deleteDraftGrapheme,
  graphemeOffsets,
} from '../prompt/grapheme.js'
import { COMMAND_SECTIONS, type CommandInfo } from '../commands/contracts.js'
import type {
  KeybindingAction,
  KeybindingSummary,
} from '../input/keybindings.js'
import type { CoralKey } from '../input/terminal-input.js'

export type PaletteEntryKind = 'command' | 'keybinding'

export interface PaletteEntry
{
  id: string
  kind: PaletteEntryKind
  title: string
  detail: string
  keywords: string[]
  command?: string
  action?: KeybindingAction
}

export interface PaletteLinesOptions
{
  entries: PaletteEntry[]
  query: string
  selectedIndex: number
  width: number
  height: number
  // effective close chord; null hides the hint when unbound
  closeChord?: string | null
}

export interface PaletteInputState
{
  query: string
  selectedIndex: number
}

export type PaletteInputKey = Partial<
  Pick<
    CoralKey,
    | 'upArrow'
    | 'downArrow'
    | 'pageUp'
    | 'pageDown'
    | 'wheelUp'
    | 'wheelDown'
    | 'backspace'
    | 'delete'
    | 'ctrl'
    | 'meta'
    | 'tab'
  >
>

export interface PaletteInputResult
{
  handled: boolean
  state: PaletteInputState
}

function scoreText(value: string, query: string): number
{
  const lower = value.toLowerCase()
  if (!query) return 0
  if (lower === query) return 0
  if (lower.startsWith(query)) return 1
  if (lower.includes(query)) return 2
  if (query.length < 3) return Number.POSITIVE_INFINITY

  let index = 0
  for (const char of query)
  {
    index = lower.indexOf(char, index)
    if (index === -1) return Number.POSITIVE_INFINITY
    index++
  }
  return 3
}

function scoreEntry(entry: PaletteEntry, query: string): number
{
  const scores = [entry.title, entry.detail, ...entry.keywords].map((part) =>
    scoreText(part, query)
  )
  return Math.min(...scores)
}

export function buildPaletteEntries(
  commands: CommandInfo[],
  keybindings: KeybindingSummary[]
): PaletteEntry[]
{
  const commandEntries = commands.map((command) => ({
    id: `command:${command.name}`,
    kind: 'command' as const,
    title: `/${command.name}`,
    detail: command.description,
    keywords: [command.name, ...command.aliases, command.description],
    command: `/${command.name}`,
  }))

  const keybindingEntries = keybindings.map((binding) => ({
    id: `key:${binding.keys}`,
    kind: 'keybinding' as const,
    title: binding.keys,
    detail: binding.description,
    keywords: [binding.keys, binding.description],
    action: binding.action,
  }))

  return [...commandEntries, ...keybindingEntries]
}

export function filterPaletteEntries(
  entries: PaletteEntry[],
  query: string
): PaletteEntry[]
{
  const normalized = query.trim().toLowerCase()
  if (!normalized) return entries

  return entries
    .map((entry, index) => ({
      entry,
      index,
      score: scoreEntry(entry, normalized),
    }))
    .filter((item) => Number.isFinite(item.score))
    .sort(
      (a, b) =>
        a.score - b.score ||
        a.entry.kind.localeCompare(b.entry.kind) ||
        a.index - b.index
    )
    .map((item) => item.entry)
}

export function movePaletteSelection(
  current: number,
  delta: number,
  count: number
): number
{
  if (count <= 0) return 0
  return Math.min(Math.max(current + delta, 0), count - 1)
}

const PAGE_ROWS = 10

export function reducePaletteInput(
  state: PaletteInputState,
  input: string,
  key: PaletteInputKey,
  matchCount: number
): PaletteInputResult
{
  const up = key.upArrow || key.pageUp || key.wheelUp
  if (up || key.downArrow || key.pageDown || key.wheelDown)
  {
    const step = key.pageUp || key.pageDown ? PAGE_ROWS : 1
    return {
      handled: true,
      state: {
        ...state,
        selectedIndex: movePaletteSelection(
          state.selectedIndex,
          up ? -step : step,
          matchCount
        ),
      },
    }
  }

  // a lone control byte (tab, ctrl keys) never types into the filter
  const control = input.length === 1 && input < ' '
  let query = state.query
  if (key.backspace || key.delete) query = deleteDraftGrapheme(query)
  else if (!key.ctrl && !key.meta && !key.tab && !control)
    query = appendDraftInput(query, input)
  // an unchanged filter keeps the picked row
  if (query !== state.query)
  {
    return { handled: true, state: { query, selectedIndex: 0 } }
  }

  return { handled: false, state }
}

// fixed name column matches the approved palette mock for built-in commands
const NAME_COLUMN = 17
// transcript width for 98+ column terminals (App subtracts 2 for paddingX)
const SECTION_MIN_WIDTH = 96

function entrySection(
  entries: PaletteEntry[],
  index: number,
  query: string
): string | undefined
{
  if (query.trim()) return undefined
  const entry = entries[index]
  if (!entry) return undefined
  if (entry.kind === 'command')
  {
    const section = COMMAND_SECTIONS[entry.command?.slice(1) ?? '']
    if (section) return section
    if (index > 0 && entries[index - 1]?.command === '/exit') return 'Skills'
    return undefined
  }
  if (index === 0 || entries[index - 1]?.kind !== 'keybinding')
    return 'Keybindings'
  return undefined
}

// a typed filter on one row; its spaces stay, since backspace has to remove them
function filterRowText(query: string): string
{
  return sanitizeUntrustedText(query).replace(/[\r\n\t]+/g, ' ')
}

// the newest graphemes that fit in width, with a leading … when text overflows
export function tailThatFits(text: string, width: number): string
{
  if (width <= 0) return ''
  if (visibleWidth(text) <= width) return text
  const offsets = graphemeOffsets(text)
  let used = visibleWidth('…')
  let start = text.length
  for (let index = offsets.length - 2; index >= 0; index--)
  {
    const nextUsed =
      used + visibleWidth(text.slice(offsets[index]!, offsets[index + 1]!))
    if (nextUsed > width) break
    used = nextUsed
    start = offsets[index]!
  }
  return truncateLine(`…${text.slice(start)}`, width)
}

// one selectable list row with a leading marker and full-width highlight
export function pickedRow(
  text: string,
  selected: boolean,
  width: number
): string
{
  const row = truncateLine(` ${selected ? '›' : ' '} ${text}`, width)
  return selected ? selectionStyle()(padEnd(row, width)) : row
}

function filterText(query: string, budget: number): string
{
  return tailThatFits(filterRowText(query), Math.max(budget - 3, 0))
}

function formatFilterContent(query: string, budget: number): string
{
  const prompt = `${style('user')('›')} `
  const fieldBudget = Math.max(budget - 2, 1)
  if (!query)
  {
    const shown = truncateLine('type to filter', fieldBudget)
    return `${prompt}${inverse(shown[0] ?? ' ')}${style('muted')(shown.slice(1))}`
  }
  return `${prompt}${filterText(query, budget)}${inverse(' ')}`
}

export function paletteFilterCursor(
  query: string,
  width: number,
  height: number
)
{
  if (height < 2 || width < 3) return undefined
  const boxed = height >= 4 && width >= 8
  const inset = boxed ? (activeFills() ? 1 : 2) : 0
  const text = filterText(query, boxed ? panelInnerWidth(width) : width)
  return { x: inset + 2 + visibleWidth(text), y: height - (boxed ? 2 : 1) }
}

function buildFilterBox(
  query: string,
  selectedIndex: number,
  total: number,
  width: number,
  height: number,
  closeChord?: string | null
): string[]
{
  if (height < 2) return []
  if (height < 4 || width < 8)
  {
    return [truncateLine(formatFilterContent(query, width), width)]
  }
  const count = `${total > 0 ? selectedIndex + 1 : 0}/${total}`
  const tabBudget = Math.max(width - 6, 0)
  const chord = closeChord === undefined ? 'ctrl+p' : closeChord
  const fullTab = chord
    ? `command palette · ${count} · ${chord}`
    : `command palette · ${count}`
  const shortTab = `palette · ${count}`
  const tabText =
    visibleWidth(fullTab) <= tabBudget
      ? fullTab
      : visibleWidth(shortTab) <= tabBudget
        ? shortTab
        : count
  const panel: Panel = {
    fill: 'panel',
    width,
    tab: style('user')(tabText),
    outline: 'muted',
  }
  return [
    panelTop(panel),
    panelRow(panel, formatFilterContent(query, panelInnerWidth(width))),
    panelBottom(panel),
  ]
}

// preserve the complete filter while keeping its newest text visible
export function formatPickerQuery(
  query: string,
  width: number,
  placeholder: string
): string
{
  const clean = filterRowText(query)
  if (!clean) return style('muted')(truncateLine(placeholder, width))
  const label = 'query: '
  const full = label + clean
  if (visibleWidth(full) <= width) return style('muted')(full)
  const tail = tailThatFits(clean, Math.max(width - label.length, 1))
  return style('muted')(truncateLine(label + tail, width))
}

interface FormattedEntry
{
  line: string
  cut: boolean
  detailText: string
}

function formatEntryRow(
  entry: PaletteEntry,
  selected: boolean,
  width: number,
  section?: string
): FormattedEntry
{
  const cleanTitle = sanitizeUntrustedLine(entry.title)
  const cleanDetail = sanitizeUntrustedLine(entry.detail)
  const disabled = entry.kind === 'keybinding' && !entry.action
  // the note outlives a long description, since enter does nothing here
  const note = disabled ? ' · press key' : ''
  const fullDetail = cleanDetail + note
  const maxTitle = Math.max(width - 6, 1)
  const titleText = truncateLine(cleanTitle, maxTitle)
  const titleCut = visibleWidth(cleanTitle) > maxTitle
  const nameCol = Math.min(
    Math.max(NAME_COLUMN, visibleWidth(titleText) + 4),
    Math.max(width - 2, 0)
  )
  const prefix = selected ? style('primary')(' ›') : '  '
  const shown = selected
    ? ` ${chip('primary', titleText)}`
    : `  ${chalk.bold(titleText)}`
  const left = `${prefix}${padEnd(shown, nameCol)}`
  const leftWidth = visibleWidth(left)
  const rawTag = section && width >= SECTION_MIN_WIDTH ? `${section} ` : ''
  const tagText =
    rawTag && width - leftWidth - visibleWidth(rawTag) - 1 >= 16 ? rawTag : ''
  const tagWidth = tagText ? visibleWidth(tagText) : 0
  const descRoom = Math.max(width - leftWidth - tagWidth - 1, 0)
  const cut = titleCut || visibleWidth(fullDetail) > descRoom
  const shownDesc = truncateLine(
    truncateLine(cleanDetail, Math.max(descRoom - visibleWidth(note), 0)) +
      note,
    descRoom
  )
  let row = `${left}${selected ? shownDesc : style('output')(shownDesc)}`
  if (tagText)
  {
    const gap = Math.max(width - visibleWidth(row) - tagWidth, 1)
    row = `${row}${' '.repeat(gap)}${style('primary')(tagText)}`
  }
  const bounded = truncateLine(row, width)
  return {
    line: selected ? band('panel', bounded, width, true) : bounded,
    cut,
    detailText: titleCut ? `${cleanTitle}: ${fullDetail}` : fullDetail,
  }
}

function wrapDetail(text: string, width: number): string[]
{
  // the space at a break stays behind, so every line starts flush
  return physicalLines([text], Math.max(width - 2, 1)).map((line) =>
    line.trimStart()
  )
}

// the picked row's full text, ending in … when the rows run out
function detailBlock(text: string, width: number, rows: number): string[]
{
  const wrapped = wrapDetail(text, width)
  const shown = wrapped.slice(0, rows)
  if (wrapped.length > rows && rows > 0)
    shown[rows - 1] = truncateLine(
      wrapped.slice(rows - 1).join(' '),
      Math.max(width - 2, 1)
    )
  return shown.map((line) => style('muted')(`  ${line}`))
}

function blankRows(count: number): string[]
{
  return Array<string>(Math.max(count, 0)).fill('')
}

interface UnselectedRows
{
  key: string
  rows: FormattedEntry[]
  // rows the longest cut text needs in the detail area
  longestDetail: number
}

const unselectedRowsCache = new WeakMap<PaletteEntry[], UnselectedRows>()

function detailHeight(row: FormattedEntry, width: number): number
{
  return row.cut ? wrapDetail(row.detailText, width).length : 0
}

// formatting every entry on each arrow key is slow w/ many skills, so a list
// keeps its unselected rows until the width, sections or colors change
function unselectedRows(
  entries: PaletteEntry[],
  query: string,
  width: number
): UnselectedRows
{
  const sections = query.trim() === ''
  const key = `${width}:${sections}:${getThemeGeneration()}:${chalk.level}`
  const cached = unselectedRowsCache.get(entries)
  if (cached?.key === key) return cached
  const rows = entries.map((entry, index) =>
    formatEntryRow(entry, false, width, entrySection(entries, index, query))
  )
  const longestDetail = Math.max(...rows.map((row) => detailHeight(row, width)))
  const built = { key, rows, longestDetail }
  unselectedRowsCache.set(entries, built)
  return built
}

export function buildPaletteLines(opts: PaletteLinesOptions): string[]
{
  const width = Math.max(Math.floor(opts.width), 0)
  const height = Math.max(Math.floor(opts.height), 0)
  if (width === 0 || height === 0) return []
  const selectedIndex =
    opts.entries.length > 0
      ? Math.min(Math.max(opts.selectedIndex, 0), opts.entries.length - 1)
      : 0
  const boxLines = buildFilterBox(
    opts.query,
    selectedIndex,
    opts.entries.length,
    width,
    height,
    opts.closeChord
  )
  const above = height - boxLines.length

  if (opts.entries.length === 0)
  {
    const lines = [
      style('muted')('  no matches'),
      ...blankRows(above - 1),
      ...boxLines,
    ]
    return lines.slice(0, height).map((line) => truncateLine(line, width))
  }

  const { rows, longestDetail } = unselectedRows(
    opts.entries,
    opts.query,
    width
  )
  const picked = formatEntryRow(
    opts.entries[selectedIndex]!,
    true,
    width,
    entrySection(opts.entries, selectedIndex, opts.query)
  )
  // room for the longest cut text in the list, so moving the selection never
  // resizes the list; short windows keep the rows for entries
  const detailRows = Math.min(
    Math.max(longestDetail, detailHeight(picked, width)),
    Math.max(above - 5, 0)
  )
  const gapRows = above >= 2 ? 1 : 0
  const listRows = Math.max(above - gapRows - detailRows, 1)
  const start = Math.min(
    Math.max(selectedIndex - Math.floor(listRows / 2), 0),
    Math.max(rows.length - listRows, 0)
  )
  const listLines = rows.slice(start, start + listRows).map((row) => row.line)
  listLines[selectedIndex - start] = picked.line
  const detailLines = picked.cut
    ? detailBlock(picked.detailText, width, detailRows)
    : []
  const lines = [
    ...listLines,
    ...blankRows(above - listLines.length - detailLines.length),
    ...detailLines,
    ...boxLines,
  ]
  return lines.slice(0, height).map((line) => truncateLine(line, width))
}
