// src/tui/input/terminal-input.ts
// tokenize terminal packets and normalize keyboard and wheel input

import { parseKeypress, nonAlphanumericKeys } from './keypress.js'

const ESC = '\u001b'
const SGR_MOUSE_PACKET_RE = new RegExp(`^${ESC}\\[<(\\d+);\\d+;\\d+[Mm]$`)
const SGR_MOUSE_PREFIX_RE = new RegExp(`^${ESC}\\[<\\d+;\\d+;\\d+[Mm]`)
const SGR_MOUSE_FRAGMENT_RE = new RegExp(`^${ESC}\\[<[0-9;]*$`)
const SGR_MOUSE_START_RE = new RegExp(`^${ESC}\\[<[0-9;]*`)
const BRACKETED_PASTE_PACKET_RE = new RegExp(`^${ESC}\\[(?:200|201)~$`)
const BRACKETED_PASTE_PREFIX_RE = new RegExp(`^${ESC}\\[(?:200|201)~`)
const BRACKETED_PASTE_FRAGMENT_RE = new RegExp(`^${ESC}\\[(?:2|20|200|201)?$`)
const FOCUS_PACKET_RE = new RegExp(`^${ESC}\\[[IO]$`)
const FOCUS_PREFIX_RE = new RegExp(`^${ESC}\\[[IO]`)
const FOCUS_FRAGMENT_RE = new RegExp(`^${ESC}\\[$`)
/* eslint-disable no-control-regex */
// complete OSC (ESC ] ... BEL/ST), DCS (ESC P ... ST), or APC (ESC _ ... ST)
const TERMINAL_REPLY_PACKET_RE =
  /^\x1b(?:\][^\x07\x1b]*(?:\x07|\x1b\\)|[P_][^\x1b]*\x1b\\)$/
/* eslint-enable no-control-regex */
// how long a lone reply opener waits before flushing as Alt+]/P/_
const REPLY_OPENER_TIMEOUT_MS = 25
// how long an unterminated reply body waits before being discarded
const REPLY_BODY_TIMEOUT_MS = 100
// fixed control-sequence anchors must stay in sync w/ the prefix, packet, and
// fragment regexes; add each new control type to every corresponding list
const CONTROL_PREFIXES = [
  '\x1b[<',
  '\x1b[200~',
  '\x1b[201~',
  '\x1b[I',
  '\x1b[O',
]
// how long a held tail & the next read count as one sequence cut in transit
const HELD_TAIL_MS = 50
// key & mouse packets nobody types after `ESC[`, so they join a tail of any age
const LATE_PACKET_RE = new RegExp(
  `^${ESC}\\[(?:\\d+(?:(?:;\\d+)*~|(?:;\\d+)+[A-Za-z])|<\\d+;\\d+;\\d+[Mm])`
)
const WHEEL_UP = 0x40
const WHEEL_DOWN = 0x41
const WHEEL_MASK = 0x43

export interface CoralKey
{
  upArrow: boolean
  downArrow: boolean
  leftArrow: boolean
  rightArrow: boolean
  home: boolean
  end: boolean
  pageDown: boolean
  pageUp: boolean
  return: boolean
  escape: boolean
  ctrl: boolean
  shift: boolean
  tab: boolean
  backspace: boolean
  delete: boolean
  meta: boolean
  wheelUp: boolean
  wheelDown: boolean
  functionKey?: string
}

export interface ParsedInputEvent
{
  input: string
  key: CoralKey
}

export interface TokenizedChunk
{
  tokens: string[]
  pending: string
}

export function buildKey(overrides: Partial<CoralKey> = {}): CoralKey
{
  return {
    upArrow: false,
    downArrow: false,
    leftArrow: false,
    rightArrow: false,
    home: false,
    end: false,
    pageDown: false,
    pageUp: false,
    return: false,
    escape: false,
    ctrl: false,
    shift: false,
    tab: false,
    backspace: false,
    delete: false,
    meta: false,
    wheelUp: false,
    wheelDown: false,
    ...overrides,
  }
}

function parseMouseWheelPacket(input: string): 'up' | 'down' | 'other' | null
{
  const match = input.match(SGR_MOUSE_PACKET_RE)
  if (!match) return null

  const button = Number.parseInt(match[1]!, 10) & WHEEL_MASK
  if (button === WHEEL_UP) return 'up'
  if (button === WHEEL_DOWN) return 'down'
  return 'other'
}

function isControlFragment(input: string): boolean
{
  return (
    SGR_MOUSE_FRAGMENT_RE.test(input) ||
    BRACKETED_PASTE_FRAGMENT_RE.test(input) ||
    FOCUS_FRAGMENT_RE.test(input)
  )
}

function isIgnoredControlPacket(input: string): boolean
{
  return (
    BRACKETED_PASTE_PACKET_RE.test(input) ||
    FOCUS_PACKET_RE.test(input) ||
    TERMINAL_REPLY_PACKET_RE.test(input)
  )
}

type ReplyKind = 'osc' | 'dcs' | 'apc'

interface ReplyState
{
  kind: ReplyKind
  opener: string
  hasBody: boolean
  sawEsc: boolean
}

export interface TerminalReplyFilter
{
  push: (raw: string) => string[]
  reset: () => void
}

function replyKindForOpener(raw: string): ReplyKind | null
{
  if (raw === '\x1b]') return 'osc'
  if (raw === '\x1bP') return 'dcs'
  if (raw === '\x1b_') return 'apc'
  return null
}

function findReplyEnd(
  kind: ReplyKind,
  raw: string
): { index: number; length: number } | null
{
  const st = raw.indexOf('\x1b\\')
  const bel = kind === 'osc' ? raw.indexOf('\x07') : -1
  if (bel >= 0 && (st < 0 || bel < st)) return { index: bel, length: 1 }
  if (st >= 0) return { index: st, length: 2 }
  return null
}

// how the replies terminals send begin: `]11;rgb:`, `P>|name`, `P1$r`, `_Gi=1`
const REPLY_BODY_START_RE: Record<ReplyKind, RegExp> = {
  osc: /^\d/,
  dcs: /^[\d>!$+]/,
  apc: /^G/,
}

// filter Ink-split OSC/DCS/APC replies while still delivering a lone
// meta+], meta+shift+P, or meta+_ keypress after a brief pause
export function createTerminalReplyFilter(
  onFlush: (raw: string) => void
): TerminalReplyFilter
{
  let state: ReplyState | null = null
  let timer: ReturnType<typeof setTimeout> | null = null

  const clearTimer = () =>
  {
    if (!timer) return
    clearTimeout(timer)
    timer = null
  }

  const reset = () =>
  {
    clearTimer()
    state = null
  }

  const armTimer = (delayMs: number) =>
  {
    clearTimer()
    timer = setTimeout(() =>
    {
      timer = null
      if (!state) return
      const flush = !state.hasBody ? state.opener : null
      state = null
      if (flush) onFlush(flush)
    }, delayMs)
    timer.unref?.()
  }

  const pushInReply = (active: ReplyState, raw: string): string[] =>
  {
    if (active.sawEsc)
    {
      reset()
      if (raw.startsWith('\\')) return raw.length > 1 ? push(raw.slice(1)) : []
      return active.hasBody ? push(raw) : [active.opener, ESC, ...push(raw)]
    }

    const end = findReplyEnd(active.kind, raw)
    if (end)
    {
      reset()
      const tail = raw.slice(end.index + end.length)
      return tail ? push(tail) : []
    }

    // ctrl+c always aborts immediately
    if (raw === '\x03')
    {
      reset()
      return [raw]
    }
    if (raw === ESC && active.hasBody)
    {
      active.sawEsc = true
      armTimer(REPLY_OPENER_TIMEOUT_MS)
      return []
    }
    if (raw.startsWith(ESC))
    {
      reset()
      return active.hasBody ? push(raw) : [active.opener, ...push(raw)]
    }
    // anything else right after an opener was typed after Alt+]/P/_
    if (!active.hasBody && !REPLY_BODY_START_RE[active.kind].test(raw))
    {
      reset()
      return [active.opener, raw]
    }
    if (active.hasBody && (raw.includes('\x18') || raw.includes('\x1a')))
    {
      reset()
      return raw === '\x1a' ? [raw] : []
    }

    active.hasBody = true
    armTimer(REPLY_BODY_TIMEOUT_MS)
    return []
  }

  const push = (raw: string): string[] =>
  {
    if (!raw) return []
    if (state) return pushInReply(state, raw)
    const kind = replyKindForOpener(raw.slice(0, 2))
    if (!kind) return [raw]
    state = { kind, opener: raw.slice(0, 2), hasBody: false, sawEsc: false }
    armTimer(REPLY_OPENER_TIMEOUT_MS)
    return raw.length > 2 ? push(raw.slice(2)) : []
  }

  return { push, reset }
}

// the complete packets Ink 8 drops; see tapTerminalControls in control-tap.ts
export function isMouseOrFocusPacket(packet: string): boolean
{
  return SGR_MOUSE_PACKET_RE.test(packet) || FOCUS_PACKET_RE.test(packet)
}

// * Alt+[ sends a bare `ESC[` that nothing completes, so a stale tail is
// dropped unless the next read really finishes its packet
export function joinHeldTail(
  held: string,
  input: string,
  heldAt: number
): string
{
  // a new ESC starts its own sequence
  if (!held || input.startsWith(ESC)) return input
  const joined = held + input
  return Date.now() - heldAt <= HELD_TAIL_MS || LATE_PACKET_RE.test(joined)
    ? joined
    : input
}

function findNextControlIndex(input: string): number
{
  const indexes = CONTROL_PREFIXES.map((p) => input.indexOf(p)).filter(
    (index) => index >= 0
  )

  return indexes.length > 0 ? Math.min(...indexes) : -1
}

// C0 controls & DEL except ESC: Enter, Tab, and ctrl keys typed in a burst
function isControlByte(code: number): boolean
{
  return (code < 0x20 && code !== 0x1b) || code === 0x7f
}

// Ink splits only backspace & ctrl+c out of a text run, so `fix it\r` would be
// one event; give each control byte its own token. an ESC-led run stays whole
// (`ESC` + a control byte is a meta chord) unless a later key cut it short
function pushTextRun(tokens: string[], run: string): void
{
  let start = 0
  if (run.startsWith(ESC))
  {
    const cut = run
      .split('')
      .findIndex((char) => isControlByte(char.charCodeAt(0)))
    if (cut < 2)
    {
      tokens.push(run)
      return
    }
    start = cut
  }

  for (let index = start; index < run.length; index++)
  {
    if (!isControlByte(run.charCodeAt(index))) continue
    if (index > start) tokens.push(run.slice(start, index))
    tokens.push(run[index]!)
    start = index + 1
  }
  if (start < run.length) tokens.push(run.slice(start))
}

export function tokenizeTerminalChunk(
  input: string,
  pending = ''
): TokenizedChunk
{
  const tokens: string[] = []
  let remaining = pending + input

  while (remaining.length > 0)
  {
    const mouseMatch = remaining.match(SGR_MOUSE_PREFIX_RE)
    if (mouseMatch)
    {
      tokens.push(mouseMatch[0])
      remaining = remaining.slice(mouseMatch[0].length)
      continue
    }

    const pasteMatch = remaining.match(BRACKETED_PASTE_PREFIX_RE)
    if (pasteMatch)
    {
      tokens.push(pasteMatch[0])
      remaining = remaining.slice(pasteMatch[0].length)
      continue
    }

    const focusMatch = remaining.match(FOCUS_PREFIX_RE)
    if (focusMatch)
    {
      tokens.push(focusMatch[0])
      remaining = remaining.slice(focusMatch[0].length)
      continue
    }

    if (isControlFragment(remaining))
    {
      return { tokens, pending: remaining }
    }

    const nextControlIndex = findNextControlIndex(remaining)
    if (nextControlIndex === -1)
    {
      // a read can end inside the next packet; hold that tail for the next read
      const tailStart = remaining.lastIndexOf(ESC)
      const tail = tailStart > 0 ? remaining.slice(tailStart) : ''
      if (tail && isControlFragment(tail))
      {
        pushTextRun(tokens, remaining.slice(0, tailStart))
        return { tokens, pending: tail }
      }
      pushTextRun(tokens, remaining)
      return { tokens, pending: '' }
    }

    if (nextControlIndex > 0)
    {
      pushTextRun(tokens, remaining.slice(0, nextControlIndex))
      remaining = remaining.slice(nextControlIndex)
      continue
    }

    // a mouse report that broke off is dropped whole, or its ESC would act as
    // the Escape key & its numbers as typed text
    remaining = remaining.replace(SGR_MOUSE_START_RE, '')
  }

  return { tokens, pending: '' }
}

export function toInputEvent(packet: string): ParsedInputEvent | null
{
  const wheel = parseMouseWheelPacket(packet)
  if (wheel === 'up' || wheel === 'down')
  {
    return {
      input: '',
      key: buildKey({
        wheelUp: wheel === 'up',
        wheelDown: wheel === 'down',
      }),
    }
  }

  if (wheel === 'other' || isIgnoredControlPacket(packet))
  {
    return null
  }

  const keypress = parseKeypress(packet)
  // drop key releases, super/hyper chords, and unknown kitty functional keys
  if (
    keypress.eventType === 'release' ||
    keypress.super ||
    keypress.hyper ||
    (keypress.isKittyProtocol && !keypress.isPrintable && !keypress.name)
  )
  {
    return null
  }

  const key = buildKey({
    upArrow: keypress.name === 'up',
    downArrow: keypress.name === 'down',
    leftArrow: keypress.name === 'left',
    rightArrow: keypress.name === 'right',
    home: keypress.name === 'home',
    end: keypress.name === 'end',
    pageDown: keypress.name === 'pagedown',
    pageUp: keypress.name === 'pageup',
    return: keypress.name === 'return',
    escape: keypress.name === 'escape',
    ctrl: keypress.ctrl,
    shift: keypress.shift,
    tab: keypress.name === 'tab',
    backspace: keypress.name === 'backspace',
    delete: keypress.name === 'delete',
    meta: keypress.meta || keypress.option,
  })

  // CSI-u printable keys carry their character in sequence rather than name
  let input = keypress.ctrl
    ? keypress.name === 'space'
      ? ' '
      : keypress.name ||
        (keypress.sequence.startsWith('\u001b')
          ? ''
          : keypress.sequence.toLowerCase())
    : keypress.sequence
  if (/^f(?:[1-9]|1[0-2])$/.test(keypress.name))
  {
    key.functionKey = keypress.name
  }
  if (nonAlphanumericKeys.includes(keypress.name))
  {
    input = ''
  }

  // an escape sequence that names no key (F13+, unmapped CSI) is not text; a
  // meta chord is ESC plus one character
  if (input.startsWith(ESC) && !keypress.name && [...input].length > 2)
  {
    input = ''
  }
  if (input.startsWith('\u001B'))
  {
    input = input.slice(1)
  }

  if (input.length === 1 && /[A-Z]/.test(input[0]!))
  {
    key.shift = true
  }

  return { input, key }
}
