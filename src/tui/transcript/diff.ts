// src/tui/transcript/diff.ts
// render unified diffs as filled, wrapped rows w/ word pairing & side-by-side

import { diffWords } from 'diff'
import chalk from 'chalk'
import { band } from '../paint.js'
import { activeFills, fillStyle, style } from '../theme.js'
import { expandTabs, padEnd, physicalLines, visibleWidth } from '../wrap.js'
import {
  closeDiffLine,
  revealUntrustedText,
} from '../../utils/untrusted-text.js'

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/

// two panes only pay off once both fit beside the shared gutter
const SIDE_BY_SIDE_MIN_WIDTH = 120
// a wrapped line hangs this far under its own code
const HANG = 2
// line numbers give way when they would leave less than this for the code
const MIN_CODE_WIDTH = 6
const WORD_DIFF_MAX_CHARS = 4_096
const WORD_DIFF_MAX_EDITS = 128
const WORD_DIFF_BUDGET_MS = 8

// style file-level git output lines without a gutter or line count
function isFileHeader(line: string): boolean
{
  return (
    line.startsWith('+++') ||
    line.startsWith('---') ||
    line.startsWith('diff ') ||
    line.startsWith('index ') ||
    line.startsWith('new file') ||
    line.startsWith('deleted file') ||
    line.startsWith('old mode') ||
    line.startsWith('new mode')
  )
}

// widest line number across all hunks -> gutter column width
function gutterWidth(lines: string[]): number
{
  let max = 0
  for (const line of lines)
  {
    const match = HUNK_HEADER.exec(line)
    if (!match) continue
    const oldEnd = Number(match[1]) + Number(match[2] ?? 1)
    const newEnd = Number(match[3]) + Number(match[4] ?? 1)
    max = Math.max(max, oldEnd, newEnd)
  }
  return Math.max(String(max).length, 2)
}

type RowKind = 'add' | 'del' | 'ctx'

interface DiffRow
{
  kind: RowKind
  // raw content including the leading sign character
  text: string
  oldNum?: number
  newNum?: number
  // the line ended in CRLF; the CR itself is never drawn
  crlf: boolean
  // the marker git puts below a last line w/o a newline
  marker?: string
}

// one emphasized-or-plain fragment of a paired row body
interface CellSegment
{
  text: string
  emph: boolean
}

// adjacent -/+ rows share a group for side-by-side display & word emphasis
interface PairGroup
{
  left?: DiffRow
  right?: DiffRow
  leftCells?: CellSegment[]
  rightCells?: CellSegment[]
}

// literal rows split runs of content rows so pairing never crosses hunk or
// header boundaries
type Item = { type: 'literal'; raw: string } | { type: 'rows'; rows: DiffRow[] }

// expand tabs in a content row's body; the sign column stays put so tab stops
// line up with the code, not with the +/- prefix
function expandBody(raw: string): string
{
  return raw.slice(0, 1) + expandTabs(raw.slice(1))
}

// classify a line inside a hunk by its first character; null = not a row
function hunkRowKind(raw: string): RowKind | null
{
  if (raw.startsWith('+')) return 'add'
  if (raw.startsWith('-')) return 'del'
  if (raw.startsWith(' ') || raw === '') return 'ctx'
  return null
}

// parse the unified text into literals and per-hunk content-row runs; each
// hunk header's counts bound its rows, so `--`/`++` content stays a row and
// anything outside a hunk (headers, untracked file bodies) stays a literal
function parseItems(rawLines: string[], crlfLines: Set<number>): Item[]
{
  const items: Item[] = []
  let run: DiffRow[] | null = null
  const flush = () =>
  {
    if (!run) return
    items.push({ type: 'rows', rows: run })
    run = null
  }

  let oldLine = 0
  let newLine = 0
  let oldLeft = 0
  let newLeft = 0
  for (const [index, raw] of rawLines.entries())
  {
    const kind = oldLeft > 0 || newLeft > 0 ? hunkRowKind(raw) : null
    if (kind)
    {
      const row = { kind, text: expandBody(raw), crlf: crlfLines.has(index) }
      run ??= []
      if (kind === 'add') run.push({ ...row, newNum: newLine++ })
      else if (kind === 'del') run.push({ ...row, oldNum: oldLine++ })
      else run.push({ ...row, oldNum: oldLine++, newNum: newLine++ })
      if (kind !== 'add') oldLeft = Math.max(oldLeft - 1, 0)
      if (kind !== 'del') newLeft = Math.max(newLeft - 1, 0)
      continue
    }

    // no-newline markers sit inside a hunk w/o consuming its counts & belong to
    // the row above, so the rows around one still pair
    const above = run?.at(-1)
    if (raw.startsWith('\\') && above && !above.marker)
    {
      above.marker = expandTabs(raw)
      continue
    }
    // any other non-row line ends a hunk whose header overstated its size
    if (!raw.startsWith('\\'))
    {
      oldLeft = 0
      newLeft = 0
    }

    flush()
    const hunk = HUNK_HEADER.exec(raw)
    if (hunk)
    {
      oldLine = Number(hunk[1])
      newLine = Number(hunk[3])
      oldLeft = Number(hunk[2] ?? 1)
      newLeft = Number(hunk[4] ?? 1)
    }
    items.push({ type: 'literal', raw: hunk ? raw : expandTabs(raw) })
  }
  flush()
  return items
}

// a changed first word starts at the word, not at the indent before it
function plainIndent(cells: CellSegment[]): CellSegment[]
{
  const [first, ...rest] = cells
  if (!first?.emph) return cells
  const word = first.text.trimStart()
  const indent = first.text.slice(0, first.text.length - word.length)
  return [{ text: indent, emph: false }, { text: word, emph: true }, ...rest]
}

// jsdiff word segmentation for an adjacent -/+ pair; undefined when the
// tokens do not reconstruct both originals exactly (fallback -> plain rows)
function wordSegments(
  oldBody: string,
  newBody: string,
  deadline: number
): [CellSegment[], CellSegment[]] | undefined
{
  if (
    oldBody.length + newBody.length > WORD_DIFF_MAX_CHARS ||
    performance.now() >= deadline
  )
  {
    return undefined
  }
  let parts: ReturnType<typeof diffWords> | undefined
  try
  {
    parts = diffWords(oldBody, newBody, {
      maxEditLength: WORD_DIFF_MAX_EDITS,
      timeout: Math.max(1, deadline - performance.now()),
    })
  }
  catch
  {
    return undefined
  }
  if (!parts) return undefined

  const kept = parts
    .filter((p) => !p.added)
    .map((p) => p.value)
    .join('')
  const added = parts
    .filter((p) => !p.removed)
    .map((p) => p.value)
    .join('')
  if (kept !== oldBody || added !== newBody) return undefined

  return [
    plainIndent(
      parts
        .filter((p) => !p.added)
        .map((p) => ({ text: p.value, emph: p.removed }))
    ),
    plainIndent(
      parts
        .filter((p) => !p.removed)
        .map((p) => ({ text: p.value, emph: p.added }))
    ),
  ]
}

// pair consecutive removal/addition runs by row, leaving extras single-sided
function groupRows(rows: DiffRow[], deadline: number): PairGroup[]
{
  const groups: PairGroup[] = []
  for (let i = 0; i < rows.length;)
  {
    const row = rows[i]!
    if (row.kind === 'del')
    {
      const removed: DiffRow[] = []
      const added: DiffRow[] = []
      while (rows[i]?.kind === 'del') removed.push(rows[i++]!)
      while (rows[i]?.kind === 'add') added.push(rows[i++]!)
      for (
        let pair = 0;
        pair < Math.max(removed.length, added.length);
        pair++
      )
      {
        const left = removed[pair]
        const right = added[pair]
        const cells =
          left && right
            ? wordSegments(left.text.slice(1), right.text.slice(1), deadline)
            : undefined
        groups.push({
          left,
          right,
          ...(cells ? { leftCells: cells[0], rightCells: cells[1] } : {}),
        })
      }
      continue
    }

    groups.push(row.kind === 'add' ? { right: row } : { left: row })
    i += 1
  }
  return groups
}

// resolve the pane contents of a group; context rows show in both panes
function paneSides(group: PairGroup): {
  left: DiffRow | null
  right: DiffRow | null
  leftCells?: CellSegment[]
  rightCells?: CellSegment[]
}
{
  if (group.left?.kind === 'ctx')
  {
    return { left: group.left, right: group.left }
  }
  return {
    left: group.left ?? null,
    right: group.right ?? null,
    leftCells: group.leftCells,
    rightCells: group.rightCells,
  }
}

// every printable ascii character is one column wide
const PRINTABLE_ASCII = /^[ -~]*$/
const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' })

interface TextUnit
{
  length: number
  width: number
}
const ASCII_UNIT: TextUnit = { length: 1, width: 1 }

// text & column length of each unit that must stay whole. two ascii characters
// never join, so only the stretches around other ones are segmented & measured
function measureUnits(text: string): TextUnit[]
{
  const units: TextUnit[] = []
  const known = new Map<string, TextUnit>()
  const isAscii = (at: number): boolean => text.charCodeAt(at) < 0x80
  let pos = 0
  while (pos < text.length)
  {
    let end = pos + 1
    if (isAscii(pos) && (end === text.length || isAscii(end)))
    {
      units.push(ASCII_UNIT)
      pos = end
      continue
    }
    while (end < text.length && !(isAscii(end - 1) && isAscii(end))) end += 1
    for (const { segment } of graphemes.segment(text.slice(pos, end)))
    {
      let unit = known.get(segment)
      if (!unit)
      {
        unit = { length: segment.length, width: visibleWidth(segment) }
        known.set(segment, unit)
      }
      units.push(unit)
    }
    pos = end
  }
  return units
}

// end offsets of the rows a code line needs: after a space where one falls in
// the later half of the row, else wherever the row is full. nothing is dropped
function rowEnds(
  text: string,
  units: TextUnit[] | null,
  first: number,
  rest: number
): number[]
{
  const ends: number[] = []
  let unit = 0
  let start = 0
  while (start < text.length)
  {
    const room = ends.length > 0 ? rest : first
    let end = start
    if (units)
    {
      let used = 0
      while (unit < units.length)
      {
        const { length, width } = units[unit]!
        if (end > start && used + width > room) break
        used += width
        end += length
        unit += 1
      }
    }
    else end = Math.min(start + room, text.length)

    const space = end < text.length ? text.lastIndexOf(' ', end - 1) + 1 : 0
    if (space > start + (end - start) / 2)
    {
      if (!units) end = space
      // whole units go back, so the cursor & the text stay in step
      while (units && end > space)
      {
        const { length } = units[unit - 1]!
        if (end - length <= start) break
        end -= length
        unit -= 1
      }
    }
    ends.push(end)
    start = end
  }
  return ends
}

// cut cells at the given text offsets
function sliceCells(cells: CellSegment[], ends: number[]): CellSegment[][]
{
  let index = 0
  let used = 0
  let start = 0
  return ends.map((end) =>
  {
    const row: CellSegment[] = []
    while (start < end)
    {
      const cell = cells[index]!
      const text = cell.text.slice(used, used + end - start)
      if (text) row.push({ text, emph: cell.emph })
      start += text.length
      used += text.length
      if (used < cell.text.length) continue
      index += 1
      used = 0
    }
    return row
  })
}

// wrap a row body to width; later rows hang under the line's own indent
function wrapCells(cells: CellSegment[], width: number): CellSegment[][]
{
  const text = cells.map((cell) => cell.text).join('')
  const units = PRINTABLE_ASCII.test(text) ? null : measureUnits(text)
  const columns = units?.reduce((sum, unit) => sum + unit.width, 0)
  if ((columns ?? text.length) <= width) return [cells]
  const lead = text.search(/\S|$/)
  // deep indents still leave half the row for code
  const hang = Math.min(lead + HANG, Math.floor(width / 2))
  const rows = sliceCells(cells, rowEnds(text, units, width, width - hang))
  const indent = { text: ' '.repeat(hang), emph: false }
  return rows.map((row, i) => (i > 0 ? [indent, ...row] : row))
}

const CHANGED = {
  add: { fill: 'add', word: 'addWord', text: 'addText', sign: 'success' },
  del: {
    fill: 'remove',
    word: 'removeWord',
    text: 'removeText',
    sign: 'error',
  },
} as const

// sign column & wrapped code of one row; changed rows fill the whole width
function codeLines(
  row: DiffRow,
  cells: CellSegment[] | undefined,
  width: number,
  plainCode: boolean
): string[]
{
  const body = cells ?? [{ text: row.text.slice(1), emph: false }]
  const rows = wrapCells(body, Math.max(width - 1, 1))
  if (row.kind === 'ctx')
  {
    const ink = style('output')
    return rows.map((line) => ` ${line.map((c) => ink(c.text)).join('')}`)
  }

  const look = CHANGED[row.kind]
  const ink = plainCode ? chalk : style(look.text)
  const word = fillStyle(look.word) ?? ((text: string) => text)
  const sign = style(look.sign).bold(row.text.slice(0, 1))
  // w/o a fill only the sign tells which side a wrapped row belongs to
  const later = activeFills() ? ' ' : sign
  return rows.map((line, i) =>
  {
    const code = line
      .map((c) => (c.emph ? word(ink.bold(c.text)) : ink(c.text)))
      .join('')
    return band(look.fill, `${i > 0 ? later : sign}${code}`, width)
  })
}

interface RowGeometry
{
  // code columns of a row, or of one pane
  width: number
  // changed code keeps the terminal's own foreground; signs stay colored
  plainCode: boolean
  // styled line numbers & separator, blank on wrapped rows
  gutter: (oldNum?: number, newNum?: number) => string
}

// paired rows stay stacked like classic diffs
function renderUnifiedRow(
  row: DiffRow,
  cells: CellSegment[] | undefined,
  { width, plainCode, gutter }: RowGeometry
): string[]
{
  return codeLines(row, cells, width, plainCode).map(
    (line, i) => (i > 0 ? gutter() : gutter(row.oldNum, row.newNum)) + line
  )
}

const markerLines = (row: DiffRow | null, width: number): string[] =>
  row?.marker ? physicalLines([style('muted')(row.marker)], width) : []

// both panes wrap independently & keep their own signs, so each side reads w/o
// color; the shorter side ends in blanks
function renderSideBySideGroup(
  group: PairGroup,
  { width, plainCode, gutter }: RowGeometry
): string[]
{
  const { left, right, leftCells, rightCells } = paneSides(group)
  const leftLines = left ? codeLines(left, leftCells, width, plainCode) : []
  const rightLines = right ? codeLines(right, rightCells, width, plainCode) : []
  // each marker stays in the pane of the side it is about
  leftLines.push(...markerLines(left, width))
  rightLines.push(...markerLines(right, width))
  return Array.from(
    { length: Math.max(leftLines.length, rightLines.length) },
    (_, i) =>
      `${i > 0 ? gutter() : gutter(left?.oldNum, right?.newNum)}${padEnd(leftLines[i] ?? '', width)} ${rightLines[i] ?? ''}`
  )
}

// hunk headers, file headers & other git output outside a hunk
function renderLiteral(raw: string, plainCode: boolean): string
{
  const hunk = HUNK_HEADER.exec(raw)?.[0]
  if (hunk)
  {
    const ink = plainCode ? chalk : style('code')
    return style('muted')(hunk) + ink(raw.slice(hunk.length))
  }
  return isFileHeader(raw) ? chalk.bold(raw) : style('muted')(raw)
}

// a pair that differs in nothing but its line ending reads as two equal rows
function lineEndingNote(groups: PairGroup[]): string | undefined
{
  for (const { left, right } of groups)
  {
    if (!left || !right || left.crlf === right.crlf) continue
    if (left.text.slice(1) !== right.text.slice(1)) continue
    // git's own marker already says that one side ends w/o any newline
    if (left.marker || right.marker) continue
    return left.crlf ? 'CRLF -> LF' : 'LF -> CRLF'
  }
  return undefined
}

function rowGeometry(
  rawLines: string[],
  width: number,
  plainCode: boolean
): RowGeometry
{
  const numWidth = gutterWidth(rawLines)
  // two numbers & the space after each
  const wanted = numWidth * 2 + 2
  const shown = width - wanted >= MIN_CODE_WIDTH
  const room = width - (shown ? wanted : 0)
  const num = (n?: number): string => String(n ?? '').padStart(numWidth)
  return {
    // panes share the gutter & are one space apart
    width: width > SIDE_BY_SIDE_MIN_WIDTH ? Math.floor((room - 1) / 2) : room,
    plainCode,
    gutter: (oldNum, newNum) =>
      shown ? style('muted')(`${num(oldNum)} ${num(newNum)} `) : '',
  }
}

// render unified diff text (single-file tool diffs or full git output) into
// styled rows of at most width columns: line numbers, filled +/- rows w/ the
// changed words picked out, and two panes when the viewport is wide enough
export function renderUnifiedDiff(
  unified: string,
  width: number,
  plainCode = false
): string[]
{
  const wordDiffDeadline = performance.now() + WORD_DIFF_BUDGET_MS
  // controls show escaped so an OSC run can never hide whole diff lines
  const closed = closeDiffLine(unified)
  const rawLines = revealUntrustedText(closed).replace(/\n$/, '').split('\n')
  // the line breaks are the same in both, so the indexes line up
  const crlfLines = new Set<number>()
  closed.split('\n').forEach((line, index) =>
  {
    if (line.endsWith('\r')) crlfLines.add(index)
  })
  const geometry = rowGeometry(rawLines, width, plainCode)

  return parseItems(rawLines, crlfLines).flatMap((item) =>
  {
    if (item.type === 'literal')
      return physicalLines([renderLiteral(item.raw, plainCode)], width)

    const groups = groupRows(item.rows, wordDiffDeadline)
    const note = lineEndingNote(groups)
    const notes = note ? physicalLines([style('muted')(note)], width) : []
    if (width > SIDE_BY_SIDE_MIN_WIDTH)
    {
      return notes.concat(
        groups.flatMap((group) => renderSideBySideGroup(group, geometry))
      )
    }
    // preserve unified row order even when word emphasis pairs distant rows
    const segments = new Map<DiffRow, CellSegment[] | undefined>()
    for (const group of groups)
    {
      if (group.left) segments.set(group.left, group.leftCells)
      if (group.right) segments.set(group.right, group.rightCells)
    }
    return notes.concat(
      item.rows.flatMap((row) => [
        ...renderUnifiedRow(row, segments.get(row), geometry),
        ...markerLines(row, width),
      ])
    )
  })
}
