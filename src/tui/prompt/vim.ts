// src/tui/prompt/vim.ts
// pure vi-modal editing engine for the prompt composer

import {
  buildLineStarts,
  lineSpanAt,
  rowSpan,
  type LineSpan,
} from './line-index.js'
import {
  clampGraphemeOffset,
  graphemeOffsets,
  nextGraphemeOffset,
  previousGraphemeOffset,
} from './grapheme.js'

export type VimMode = 'insert' | 'normal'

export interface VimKey
{
  input?: string
  escape?: boolean
  return?: boolean
  backspace?: boolean
  delete?: boolean
  leftArrow?: boolean
  rightArrow?: boolean
  upArrow?: boolean
  downArrow?: boolean
  home?: boolean
  end?: boolean
}

export interface VimView
{
  mode: VimMode
  value: string
  cursorOffset: number
  // '-- INSERT --', an operator-pending marker like 'd', ':cmdline text', or null
  statusHint: string | null
  // set once when a :wq or :x ex command evaluates; the consumer resets the engine
  submitRequested: boolean
  // set once by NORMAL `u`; the consumer owns the undo history
  undoRequested: boolean
}

export type VimEngine = {
  // opaque engine state; construct only via createVimEngine
  readonly state: unknown
}

type Operator = 'd' | 'c' | 'y'

// completed-change spec for dot repeat; target '' encodes the doubled linewise form
interface ChangeSpec
{
  operator: Operator
  target: string
  // text a `c` change typed before Esc, replayed with it
  text?: string
}

// a `c` change waiting for its INSERT session to end
interface PendingChangeInsert
{
  change: ChangeSpec
  before: string
  start: number
}

// what Vim would read after a command: one key, a motion or text object, a
// line up to Enter, or text up to Esc
type SkipUntil = 'key' | 'motion' | 'enter' | 'escape'

// a command Coral lacks, still taking the keys that belong to it
interface SkippedCommand
{
  name: string
  until: SkipUntil
  // `c` starts typing once its motion is complete
  thenText: boolean
}

interface VimState
{
  mode: VimMode
  value: string
  cursor: number
  register: string
  registerLinewise: boolean
  pendingOperator: Operator | null
  pendingObject: 'i' | 'a' | null
  pendingG: boolean
  skipped: SkippedCommand | null
  cmdlineActive: boolean
  cmdlineText: string
  stickyHint: string | null
  submitRequested: boolean
  undoRequested: boolean
  lastChange: ChangeSpec | null
  // counts are unsupported; digits after a leading 1-9 are swallowed
  countPending: boolean
  changeInsert: PendingChangeInsert | null
  // grapheme column `j` and `k` aim for; Infinity after `$`
  wantedColumn: number | null
}

type CharKind = 'blank' | 'word' | 'punctuation'

const OPERATORS: Operator[] = ['d', 'c', 'y']
const MOTION_TARGETS = ['h', 'j', 'k', 'l', '0', '^', '$', 'w', 'b', 'e']
// one-key forms of an operator w/ its motion
const SHORT_CHANGES: Record<string, ChangeSpec> = {
  C: { operator: 'c', target: '$' },
  D: { operator: 'd', target: '$' },
  s: { operator: 'c', target: 'l' },
  S: { operator: 'c', target: '' },
}
// Vim's motions & text objects Coral lacks; after `c` they still start typing
const MISSING_MOTIONS = "WBEGHLMnN(){}*#%;,|+-_fFtTg'`[]/? \n"
const MISSING_OBJECTS = 'WspbBt<>`'
const CLOSER_FOR: Record<string, string> = {
  '(': ')',
  '[': ']',
  '{': '}',
}
const OPENER_FOR: Record<string, string> = {
  ')': '(',
  ']': '[',
  '}': '{',
}

// letters of any script are word characters; a punctuation run is its own word
function charKind(value: string, offset: number): CharKind
{
  const ch = String.fromCodePoint(value.codePointAt(offset) ?? 0)
  if (/\s/.test(ch)) return 'blank'
  return /[\p{L}\p{N}\p{M}_]/u.test(ch) ? 'word' : 'punctuation'
}

// either bracket of a pair names the same text object
function openerOf(bracket: string): string | undefined
{
  return CLOSER_FOR[bracket] ? bracket : OPENER_FOR[bracket]
}

function firstNonBlank(value: string, span: LineSpan): number
{
  let i = span.start
  while (
    i < span.end &&
    (value.charAt(i) === ' ' || value.charAt(i) === '\t')
  )
  {
    i = nextGraphemeOffset(value, i)
  }
  return i
}

// normal-mode cursor sits ON a character; empty lines collapse onto their start
function clampNormal(value: string, offset: number): number
{
  offset = clampGraphemeOffset(value, offset)
  const span = lineSpanAt(value, offset)
  if (span.end === span.start)
  {
    return span.start
  }
  return Math.min(
    Math.max(offset, span.start),
    previousGraphemeOffset(value, span.end)
  )
}

// end of the run of same-kind characters that starts at or covers pos
function runEnd(value: string, pos: number): number
{
  const kind = charKind(value, pos)
  let i = pos
  while (i < value.length && charKind(value, i) === kind)
  {
    i = nextGraphemeOffset(value, i)
  }
  return i
}

function skipBlanks(value: string, pos: number): number
{
  let i = pos
  while (i < value.length && charKind(value, i) === 'blank')
  {
    i = nextGraphemeOffset(value, i)
  }
  return i
}

function wordForward(value: string, pos: number): number
{
  const onBlank = pos >= value.length || charKind(value, pos) === 'blank'
  return skipBlanks(value, onBlank ? pos : runEnd(value, pos))
}

function wordBackward(value: string, pos: number): number
{
  let i = previousGraphemeOffset(value, pos)
  while (i > 0 && charKind(value, i) === 'blank')
  {
    i = previousGraphemeOffset(value, i)
  }
  const kind = charKind(value, i)
  while (i > 0 && charKind(value, previousGraphemeOffset(value, i)) === kind)
  {
    i = previousGraphemeOffset(value, i)
  }
  return i
}

function wordEnd(value: string, pos: number): number | null
{
  const start = skipBlanks(value, nextGraphemeOffset(value, pos))
  return start < value.length
    ? previousGraphemeOffset(value, runEnd(value, start))
    : null
}

// exclusive-end run of same-kind characters around the cursor; it never
// crosses a newline, so an empty line gives an empty range
function wordRunAround(value: string, pos: number): [number, number]
{
  const span = lineSpanAt(value, pos)
  if (pos >= span.end) return [pos, pos]
  const kind = charKind(value, pos)
  let lo = pos
  while (
    lo > span.start &&
    charKind(value, previousGraphemeOffset(value, lo)) === kind
  )
  {
    lo = previousGraphemeOffset(value, lo)
  }
  return [lo, Math.min(span.end, runEnd(value, pos))]
}

// aw extends the inner run by one adjacent space/tab, preferring the right side
function extendToAll(value: string, range: [number, number]): [number, number]
{
  const [lo, hi] = range
  const after = value.charAt(hi)
  if (after === ' ' || after === '\t')
  {
    return [lo, nextGraphemeOffset(value, hi)]
  }
  const previous = previousGraphemeOffset(value, lo)
  const before = lo > 0 ? value.charAt(previous) : ''
  if (before === ' ' || before === '\t')
  {
    return [previous, hi]
  }
  return range
}

// same-kind quote pair on the cursor's line that contains the cursor (either
// delimiter counts), else the first pair that opens after it
function quoteRange(
  value: string,
  pos: number,
  quote: string,
  inclusive: boolean
): [number, number] | null
{
  const idxs: number[] = []
  const span = lineSpanAt(value, pos)
  for (let i = span.start; i < span.end; i = nextGraphemeOffset(value, i))
  {
    const ch = value.charAt(i)
    if (ch === quote)
    {
      idxs.push(i)
    }
  }
  for (let k = 0; k + 1 < idxs.length; k += 2)
  {
    const open = idxs[k]
    const close = idxs[k + 1]
    if (pos <= close)
    {
      return inclusive
        ? [open, nextGraphemeOffset(value, close)]
        : [nextGraphemeOffset(value, open), close]
    }
  }
  return null
}

// nearest balanced bracket pair enclosing the cursor w/ nesting depth counting;
// a cursor resting on an opener binds to that pair directly
function bracketRange(
  value: string,
  pos: number,
  opener: string,
  closer: string,
  inclusive: boolean
): [number, number] | null
{
  let openIdx = -1
  if (value.charAt(Math.min(pos, value.length)) === opener)
  {
    openIdx = pos
  }
  else
  {
    let depth = 0
    for (let i = pos; i > 0;)
    {
      i = previousGraphemeOffset(value, i)
      const ch = value.charAt(i)
      if (ch === closer)
      {
        depth++
      }
      else if (ch === opener)
      {
        if (depth === 0)
        {
          openIdx = i
          break
        }
        depth--
      }
    }
  }
  if (openIdx < 0)
  {
    return null
  }
  let depth = 0
  for (
    let i = nextGraphemeOffset(value, openIdx);
    i < value.length;
    i = nextGraphemeOffset(value, i)
  )
  {
    const ch = value.charAt(i)
    if (ch === opener)
    {
      depth++
    }
    else if (ch === closer)
    {
      if (depth === 0)
      {
        if (i < pos)
        {
          return null
        }
        return inclusive
          ? [openIdx, nextGraphemeOffset(value, i)]
          : [nextGraphemeOffset(value, openIdx), i]
      }
      depth--
    }
  }
  return null
}

// motion-based operator targets stay inside the cursor's own line so charwise
// edits never swallow a newline; text objects resolve exactly wherever they live.
// null means no target at all; an empty range still lets `c` start typing
function resolveCharRange(
  state: VimState,
  operator: Operator,
  target: string
): [number, number] | null
{
  const { value, cursor } = state
  const span = lineSpanAt(value, cursor)

  switch (target)
  {
    case 'h':
      return [
        Math.max(span.start, previousGraphemeOffset(value, cursor)),
        cursor,
      ]
    case 'l':
      return [cursor, Math.min(span.end, nextGraphemeOffset(value, cursor))]
    case '$':
      return [cursor, span.end]
    case '0':
      return [span.start, cursor]
    case '^':
    {
      const fnb = clampNormal(value, firstNonBlank(value, span))
      return [Math.min(fnb, cursor), Math.max(fnb, cursor)]
    }
    case 'w':
    {
      // `cw` on a word keeps the blank after it, as `ce` does
      const onWord = cursor < span.end && charKind(value, cursor) !== 'blank'
      const hi =
        operator === 'c' && onWord
          ? runEnd(value, cursor)
          : wordForward(value, cursor)
      return [cursor, Math.min(span.end, hi)]
    }
    case 'e':
    {
      // a word end past this line still takes the rest of the line
      const we = wordEnd(value, cursor)
      return we === null || we >= span.end
        ? [cursor, span.end]
        : [cursor, nextGraphemeOffset(value, we)]
    }
    case 'b':
    {
      const wb = wordBackward(value, cursor)
      if (wb >= cursor) return null
      return [wb < span.start ? cursor : wb, cursor]
    }
  }

  if (target.length === 2)
  {
    const scope = target.charAt(0)
    const sel = target.charAt(1)
    const inclusive = scope === 'a'
    if (sel === 'w')
    {
      const range = wordRunAround(value, cursor)
      return inclusive ? extendToAll(value, range) : range
    }
    if (sel === '"' || sel === "'")
    {
      return quoteRange(value, cursor, sel, inclusive)
    }
    const opener = openerOf(sel)
    if (opener)
    {
      return bracketRange(value, cursor, opener, CLOSER_FOR[opener], inclusive)
    }
  }
  return null
}

function setRegister(state: VimState, text: string, linewise: boolean): void
{
  state.register = text
  state.registerLinewise = linewise
}

function linewiseText(text: string): string
{
  return text.endsWith('\n') ? text : `${text}\n`
}

// rows a linewise operator covers: its own line (`dd`), or one more below
// (`dj`) or above (`dk`); null when that row does not exist
function linewiseSpan(
  value: string,
  cursor: number,
  target: string
): LineSpan | null
{
  const span = lineSpanAt(value, cursor)
  if (target === 'j')
  {
    if (span.end >= value.length) return null
    return { ...span, end: lineSpanAt(value, span.end + 1).end }
  }
  if (target === 'k')
  {
    if (span.start === 0) return null
    return { ...lineSpanAt(value, span.start - 1), end: span.end }
  }
  return span
}

// applies one completed operator change; returns false when the target fails
// cleanly (no edit, caller just clears any pending state)
function applyOperator(
  state: VimState,
  operator: Operator,
  target: string
): boolean
{
  const { value } = state

  if (target === '' || target === 'j' || target === 'k')
  {
    const span = linewiseSpan(value, state.cursor, target)
    if (!span) return false
    const isLastRow = span.end >= value.length
    let lo = span.start
    let hi = span.end
    if (operator !== 'c')
    {
      if (!isLastRow)
      {
        hi = span.end + 1
      }
      else if (span.start > 0)
      {
        lo = span.start - 1
      }
    }
    // the register holds the line alone, whichever newline the delete takes
    setRegister(state, linewiseText(value.slice(span.start, span.end)), true)
    if (operator === 'y')
    {
      if (target === 'k')
      {
        moveToRow(state, span.row, cursorColumn(state))
      }
      return true
    }
    state.value = value.slice(0, lo) + value.slice(hi)
    if (operator === 'c')
    {
      state.mode = 'insert'
      state.cursor = Math.min(lo, state.value.length)
      return true
    }
    state.cursor = clampNormal(state.value, Math.min(lo, state.value.length))
    return true
  }

  const range = resolveCharRange(state, operator, target)
  if (!range)
  {
    return false
  }
  const [lo, hi] = range
  if (hi <= lo)
  {
    // nothing to delete, but `c` still starts typing here
    if (operator !== 'c') return false
    state.mode = 'insert'
    state.cursor = lo
    return true
  }
  setRegister(state, value.slice(lo, hi), false)
  if (operator === 'y')
  {
    state.cursor = lo
    return true
  }
  state.value = value.slice(0, lo) + value.slice(hi)
  if (operator === 'c')
  {
    state.mode = 'insert'
    state.cursor = lo
    return true
  }
  state.cursor = clampNormal(state.value, lo)
  return true
}

function deleteUnderCursor(state: VimState): void
{
  const span = lineSpanAt(state.value, state.cursor)
  if (state.cursor >= span.end)
  {
    return
  }
  const end = nextGraphemeOffset(state.value, state.cursor)
  setRegister(state, state.value.slice(state.cursor, end), false)
  state.value = state.value.slice(0, state.cursor) + state.value.slice(end)
  state.cursor = clampNormal(state.value, state.cursor)
}

function pasteRegister(state: VimState, after: boolean): void
{
  if (state.register.length === 0)
  {
    return
  }
  const span = lineSpanAt(state.value, state.cursor)
  if (state.registerLinewise)
  {
    const content = state.register.endsWith('\n')
      ? state.register.slice(0, -1)
      : state.register
    const isLastRow = span.end >= state.value.length
    const append = after && isLastRow
    const insertAt = after
      ? isLastRow
        ? state.value.length
        : span.end + 1
      : span.start
    const text = append ? `\n${content}` : `${content}\n`
    state.value =
      state.value.slice(0, insertAt) + text + state.value.slice(insertAt)
    state.cursor = clampNormal(state.value, insertAt + (append ? 1 : 0))
    return
  }
  insertCharwise(state, state.register, after)
}

// splices text before or after the cursor character, rests on its last one &
// returns the offset where it ends
function insertCharwise(state: VimState, text: string, after: boolean): number
{
  const span = lineSpanAt(state.value, state.cursor)
  const insertAt = after
    ? Math.min(nextGraphemeOffset(state.value, state.cursor), span.end)
    : state.cursor
  state.value =
    state.value.slice(0, insertAt) + text + state.value.slice(insertAt)
  state.cursor = clampNormal(
    state.value,
    Math.max(
      insertAt,
      previousGraphemeOffset(state.value, insertAt + text.length)
    )
  )
  return insertAt + text.length
}

function cursorColumn(state: VimState): number
{
  const offsets = graphemeOffsets(state.value)
  return (
    offsets.indexOf(state.cursor) -
    offsets.indexOf(lineSpanAt(state.value, state.cursor).start)
  )
}

// vertical moves land on the given grapheme column inside the target line
function moveToRow(state: VimState, row: number, col: number): void
{
  const starts = buildLineStarts(state.value)
  const offsets = graphemeOffsets(state.value)
  const target = rowSpan(state.value, starts, row)
  const targetOffset =
    offsets[offsets.indexOf(target.start) + col] ?? target.end
  state.cursor = clampNormal(state.value, Math.min(targetOffset, target.end))
}

// a `c` change is repeatable once its INSERT session ends; dot replays it only
// when the session was plain typing at the change point
function recordChange(state: VimState, change: ChangeSpec): void
{
  // a yank changes nothing, so dot keeps the last real change
  if (change.operator === 'y') return
  if (change.operator === 'c' && state.mode === 'insert')
  {
    state.changeInsert = { change, before: state.value, start: state.cursor }
    return
  }
  state.lastChange = change
}

// the text typed since a `c` change; a session that moved the cursor or edited
// outside the inserted run is not replayable and keeps the earlier change
function finishChangeInsert(state: VimState): void
{
  const pending = state.changeInsert
  if (!pending) return
  state.changeInsert = null
  const { before, start } = pending
  const end = start + state.value.length - before.length
  const plainTyping =
    state.cursor === end &&
    end >= start &&
    state.value.slice(0, start) === before.slice(0, start) &&
    state.value.slice(end) === before.slice(start)
  if (plainTyping)
  {
    state.lastChange = {
      ...pending.change,
      text: state.value.slice(start, end),
    }
  }
}

function applyInsertInput(state: VimState, key: VimKey): void
{
  if (key.escape)
  {
    finishChangeInsert(state)
    // exit INSERT moving back one char, never crossing the line's own start
    const span = lineSpanAt(state.value, state.cursor)
    state.mode = 'normal'
    state.cursor = Math.max(
      span.start,
      previousGraphemeOffset(state.value, state.cursor)
    )
    return
  }
  if (key.input && key.input.length > 0)
  {
    state.value =
      state.value.slice(0, state.cursor) +
      key.input +
      state.value.slice(state.cursor)
    state.cursor += key.input.length
    return
  }
  if (key.return)
  {
    state.value =
      state.value.slice(0, state.cursor) +
      '\n' +
      state.value.slice(state.cursor)
    state.cursor++
    return
  }
  if (key.backspace)
  {
    if (state.cursor > 0)
    {
      const start = previousGraphemeOffset(state.value, state.cursor)
      state.value =
        state.value.slice(0, start) + state.value.slice(state.cursor)
      state.cursor = start
    }
    return
  }
  if (key.delete)
  {
    if (state.cursor < state.value.length)
    {
      state.value =
        state.value.slice(0, state.cursor) +
        state.value.slice(nextGraphemeOffset(state.value, state.cursor))
    }
    return
  }
}

function evaluateCmdline(state: VimState): void
{
  const cmd = state.cmdlineText
  state.cmdlineActive = false
  state.cmdlineText = ''
  if (cmd === 'wq' || cmd === 'x')
  {
    state.submitRequested = true
  }
  else if (cmd === 'q' || cmd === 'w')
  {
    // closes without further effect
  }
  else
  {
    state.stickyHint = `not an editor command: ${cmd}`
  }
}

function applyCmdlineInput(state: VimState, key: VimKey): void
{
  if (key.escape)
  {
    state.cmdlineActive = false
    state.cmdlineText = ''
    return
  }
  if (key.return)
  {
    evaluateCmdline(state)
    return
  }
  if (key.backspace)
  {
    state.cmdlineText = state.cmdlineText.slice(
      0,
      previousGraphemeOffset(state.cmdlineText, state.cmdlineText.length)
    )
    if (state.cmdlineText.length === 0)
    {
      state.cmdlineActive = false
    }
    return
  }
  if (key.input && key.input.length > 0)
  {
    state.cmdlineText += key.input
  }
}

function enterInsert(state: VimState, cursor: number): void
{
  state.changeInsert = null
  state.mode = 'insert'
  state.pendingOperator = null
  state.pendingObject = null
  state.pendingG = false
  state.cursor = cursor
}

function cancelPending(state: VimState): void
{
  state.pendingOperator = null
  state.pendingObject = null
  state.pendingG = false
  state.countPending = false
  state.skipped = null
}

// unmodified arrows & Home/End act as Vim motions in NORMAL mode
function motionForKey(key: VimKey): string | null
{
  if (key.leftArrow) return 'h'
  if (key.rightArrow) return 'l'
  if (key.upArrow) return 'k'
  if (key.downArrow) return 'j'
  if (key.home) return '0'
  if (key.end) return '$'
  return null
}

// the key as Vim writes it, for hints
function keyName(key: VimKey): string
{
  const ch = key.input ?? ''
  if (key.return || ch === '\n') return '<CR>'
  if (key.backspace) return '<BS>'
  if (key.delete) return '<Del>'
  if (key.leftArrow) return '<Left>'
  if (key.rightArrow) return '<Right>'
  if (key.upArrow) return '<Up>'
  if (key.downArrow) return '<Down>'
  if (key.home) return '<Home>'
  if (key.end) return '<End>'
  if (ch === ' ') return '<Space>'
  return /\S/.test(ch) ? ch : '<key>'
}

// what else a motion takes; null when the key completes it
function skipAfterMotion(ch: string): SkipUntil | null
{
  if (!ch) return null
  if ("fFtTg'`[]".includes(ch)) return 'key'
  return '/?'.includes(ch) ? 'enter' : null
}

function skipAfterCommand(ch: string): SkipUntil | null
{
  if ('rm"@qzZ'.includes(ch)) return 'key'
  if ('<>='.includes(ch)) return 'motion'
  if ('RvV'.includes(ch)) return 'escape'
  return ch === '!' ? 'enter' : skipAfterMotion(ch)
}

function skipAfterG(ch: string): SkipUntil | null
{
  if (!ch) return null
  if ("r'`".includes(ch)) return 'key'
  if ('uU~qwc@'.includes(ch)) return 'motion'
  return 'iIRvhH'.includes(ch) ? 'escape' : null
}

// a hint alone is not enough: the keys that belong to a command Coral lacks
// must go w/ it, or they run as commands of their own
function skipCommand(
  state: VimState,
  name: string,
  until: SkipUntil | null,
  thenText = false
): void
{
  if (until) state.skipped = { name, until, thenText }
  else if (thenText) state.skipped = { name, until: 'escape', thenText: false }
  else state.stickyHint = `not supported: ${name}`
}

// counts are not supported; swallow them so the `0` in `10x` is not a motion
function isCountKey(state: VimState, ch: string): boolean
{
  return /^[1-9]$/.test(ch) || (state.countPending && ch === '0')
}

function applySkippedInput(
  state: VimState,
  skipped: SkippedCommand,
  key: VimKey
): void
{
  const ch = key.input ?? ''
  if (skipped.until === 'escape') return
  if (skipped.until === 'enter' && !key.return && ch !== '\n') return
  if (skipped.until === 'motion')
  {
    if (isCountKey(state, ch))
    {
      state.countPending = true
      return
    }
    state.countPending = false
    const until = ch === 'i' || ch === 'a' ? 'key' : skipAfterMotion(ch)
    if (until)
    {
      state.skipped = { ...skipped, until }
      return
    }
  }
  state.skipped = null
  skipCommand(state, skipped.name, null, skipped.thenText)
}

function changeText(state: VimState, change: ChangeSpec): void
{
  if (applyOperator(state, change.operator, change.target))
  {
    recordChange(state, change)
  }
}

// the key after an operator, or after its `i` / `a`
function applyOperatorInput(
  state: VimState,
  operator: Operator,
  key: VimKey
): void
{
  const rawCh = key.input ?? ''
  const ch = rawCh || motionForKey(key) || ''
  const scope = state.pendingObject
  if (!scope && (rawCh === 'i' || rawCh === 'a'))
  {
    state.pendingObject = rawCh
    return
  }
  state.pendingOperator = null
  state.pendingObject = null
  const name = `${operator}${scope ?? ''}${keyName(key)}`
  if (scope)
  {
    const object =
      rawCh === 'w' || rawCh === '"' || rawCh === "'" ? rawCh : openerOf(rawCh)
    if (object) changeText(state, { operator, target: `${scope}${object}` })
    else
    {
      const known = rawCh !== '' && MISSING_OBJECTS.includes(rawCh)
      skipCommand(state, name, null, operator === 'c' && known)
    }
    return
  }
  if (rawCh === operator) changeText(state, { operator, target: '' })
  else if (MOTION_TARGETS.includes(ch))
  {
    changeText(state, { operator, target: ch })
  }
  else
  {
    // a key w/o input (Enter, Backspace) is a motion too, but Delete only
    // takes back a count
    const known = !key.delete && MISSING_MOTIONS.includes(rawCh)
    skipCommand(state, name, skipAfterMotion(rawCh), operator === 'c' && known)
  }
}

function applyNormalInput(state: VimState, key: VimKey): void
{
  if (key.escape)
  {
    cancelPending(state)
    return
  }
  if (state.skipped)
  {
    applySkippedInput(state, state.skipped, key)
    return
  }
  if (state.pendingG && key.input !== 'g')
  {
    state.pendingG = false
    skipCommand(state, `g${keyName(key)}`, skipAfterG(key.input ?? ''))
    return
  }
  const rawCh = key.input && key.input.length > 0 ? key.input : null
  if (rawCh && isCountKey(state, rawCh))
  {
    state.countPending = true
    return
  }
  state.countPending = false
  // resolve navigation keys after count digits so Home is never eaten as '0'
  const ch = rawCh ?? motionForKey(key)
  if (!ch)
  {
    // a key w/o input must not leave an operator armed for the next one
    if (state.pendingOperator)
    {
      applyOperatorInput(state, state.pendingOperator, key)
    }
    return
  }
  // only `$`, `j` and `k` hand a column on to the next vertical move
  const wantedColumn = state.wantedColumn
  state.wantedColumn = null

  if (state.pendingG)
  {
    state.pendingG = false
    moveToRow(state, 0, cursorColumn(state))
    return
  }

  if (ch === ':')
  {
    state.pendingOperator = null
    state.pendingObject = null
    state.cmdlineActive = true
    state.cmdlineText = ''
    return
  }

  if (state.pendingOperator)
  {
    applyOperatorInput(state, state.pendingOperator, key)
    return
  }

  if (ch === '.')
  {
    const change = state.lastChange
    if (change && applyOperator(state, change.operator, change.target))
    {
      if (state.mode === 'insert')
      {
        applyInsertInput(state, { input: change.text ?? '' })
        applyInsertInput(state, { escape: true })
      }
    }
    return
  }

  if (OPERATORS.includes(ch as Operator))
  {
    state.pendingOperator = ch as Operator
    state.pendingObject = null
    return
  }

  const shortChange = SHORT_CHANGES[ch]
  if (shortChange)
  {
    changeText(state, shortChange)
    return
  }

  switch (ch)
  {
    case 'u':
      state.undoRequested = true
      return
    case 'x':
      deleteUnderCursor(state)
      return
    case 'p':
      pasteRegister(state, true)
      return
    case 'P':
      pasteRegister(state, false)
      return
    case 'i':
      enterInsert(state, state.cursor)
      return
    case 'a':
      {
        const span = lineSpanAt(state.value, state.cursor)
        enterInsert(
          state,
          Math.min(span.end, nextGraphemeOffset(state.value, state.cursor))
        )
      }
      return
    case 'I':
      {
        const span = lineSpanAt(state.value, state.cursor)
        enterInsert(state, firstNonBlank(state.value, span))
      }
      return
    case 'A':
      {
        const span = lineSpanAt(state.value, state.cursor)
        enterInsert(state, span.end)
      }
      return
    case 'o':
    case 'O':
      {
        const span = lineSpanAt(state.value, state.cursor)
        const splitAt = ch === 'o' ? span.end : span.start
        state.value =
          state.value.slice(0, splitAt) + '\n' + state.value.slice(splitAt)
        enterInsert(state, ch === 'o' ? splitAt + 1 : splitAt)
      }
      return
    case 'G':
      moveToRow(state, Number.MAX_SAFE_INTEGER, cursorColumn(state))
      return
    case 'g':
      state.pendingG = true
      return
  }

  if (!MOTION_TARGETS.includes(ch))
  {
    skipCommand(state, keyName(key), skipAfterCommand(ch))
  }
  else
  {
    const span = lineSpanAt(state.value, state.cursor)
    switch (ch)
    {
      case 'h':
        state.cursor = Math.max(
          span.start,
          previousGraphemeOffset(state.value, state.cursor)
        )
        break
      case 'l':
        state.cursor = clampNormal(
          state.value,
          Math.min(span.end, nextGraphemeOffset(state.value, state.cursor))
        )
        break
      case 'j':
      case 'k':
        state.wantedColumn = wantedColumn ?? cursorColumn(state)
        moveToRow(state, span.row + (ch === 'j' ? 1 : -1), state.wantedColumn)
        break
      case '0':
        state.cursor = span.start
        break
      case '^':
        state.cursor = firstNonBlank(state.value, span)
        break
      case '$':
        state.wantedColumn = Infinity
        state.cursor =
          span.end > span.start
            ? previousGraphemeOffset(state.value, span.end)
            : span.start
        break
      case 'w':
        state.cursor = clampNormal(
          state.value,
          wordForward(state.value, state.cursor)
        )
        break
      case 'e':
        {
          const we = wordEnd(state.value, state.cursor)
          if (we !== null)
          {
            state.cursor = clampNormal(state.value, we)
          }
        }
        break
      case 'b':
        state.cursor = clampNormal(
          state.value,
          wordBackward(state.value, state.cursor)
        )
        break
    }
  }
}

export function createVimEngine(value: string): VimEngine
{
  const state: VimState = {
    mode: 'normal',
    value,
    cursor: clampNormal(value, 0),
    register: '',
    registerLinewise: false,
    pendingOperator: null,
    pendingObject: null,
    pendingG: false,
    skipped: null,
    cmdlineActive: false,
    cmdlineText: '',
    stickyHint: null,
    submitRequested: false,
    undoRequested: false,
    lastChange: null,
    countPending: false,
    changeInsert: null,
    wantedColumn: null,
  }
  return state as unknown as VimEngine
}

// synchronize insert-mode edits made by the shared composer without losing registers
export function syncVimDraft(
  engine: VimEngine,
  value: string,
  cursorOffset: number
): void
{
  const state = engine as unknown as VimState
  state.wantedColumn = null
  state.value = value
  state.cursor =
    state.mode === 'normal'
      ? clampNormal(value, cursorOffset)
      : clampGraphemeOffset(value, cursorOffset, 'forward')
}

// terminal paste in NORMAL: the text goes after the cursor character & the
// cursor rests on its last one, or on the new line after a trailing newline
export function pasteInVim(engine: VimEngine, text: string): VimView
{
  const state = engine as unknown as VimState
  // a half-typed command ends here
  cancelPending(state)
  const end = insertCharwise(state, text, true)
  if (text.endsWith('\n')) state.cursor = clampNormal(state.value, end)
  return vimView(engine)
}

// true while a command Coral lacks takes the text that follows it, like the
// words after `/`; a paste is part of that text
export function vimSkipsText(engine: VimEngine): boolean
{
  const { skipped } = engine as unknown as VimState
  return skipped?.until === 'enter' || skipped?.until === 'escape'
}

// true while Esc still has something of the engine's own to end
export function vimHasPending(engine: VimEngine): boolean
{
  const state = engine as unknown as VimState
  return (
    state.mode === 'insert' ||
    state.cmdlineActive ||
    state.pendingOperator !== null ||
    state.pendingG ||
    state.countPending ||
    state.skipped !== null
  )
}

export function vimRegister(engine: VimEngine): string
{
  return (engine as unknown as VimState).register
}

// retain cross-prompt yanks after the composer releases its paste payloads
export function materializeVimRegister(
  engine: VimEngine,
  expandText: (value: string) => string
): void
{
  const state = engine as unknown as VimState
  state.register = expandText(state.register)
}

export function vimView(engine: VimEngine): VimView
{
  const state = engine as unknown as VimState
  let statusHint: string | null
  if (state.mode === 'insert')
  {
    statusHint = '-- INSERT --'
  }
  else if (state.cmdlineActive)
  {
    statusHint = `:${state.cmdlineText}`
  }
  else if (state.pendingOperator)
  {
    statusHint = state.pendingObject
      ? `${state.pendingOperator}${state.pendingObject}`
      : state.pendingOperator
  }
  else if (state.pendingG)
  {
    statusHint = 'g'
  }
  else if (state.skipped)
  {
    const { name, until } = state.skipped
    const end = { enter: 'Enter', escape: 'Esc', key: '', motion: '' }[until]
    statusHint = `not supported: ${name}${end && ` · ${end} to continue`}`
  }
  else
  {
    statusHint = state.stickyHint
  }
  return {
    mode: state.mode,
    value: state.value,
    cursorOffset: state.cursor,
    statusHint,
    submitRequested: state.submitRequested,
    undoRequested: state.undoRequested,
  }
}

export function applyVimInput(engine: VimEngine, key: VimKey): VimView
{
  const state = engine as unknown as VimState
  if (!key.return) state.submitRequested = false
  state.undoRequested = false
  // any incoming keypress dismisses a transient ex-command error hint
  state.stickyHint = null
  if (state.mode === 'insert')
  {
    applyInsertInput(state, key)
  }
  else if (state.cmdlineActive)
  {
    applyCmdlineInput(state, key)
  }
  else
  {
    applyNormalInput(state, key)
  }
  state.cursor =
    state.mode === 'normal'
      ? clampNormal(state.value, state.cursor)
      : clampGraphemeOffset(state.value, state.cursor, 'forward')
  return vimView(engine)
}
