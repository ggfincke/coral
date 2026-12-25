// src/tui/input/keypress.ts
// parse terminal keypresses for Coral's shared input layer

const ESC = '\u001b'
/* eslint-disable no-control-regex */
const META_KEY_CODE_RE = /^(?:\x1b)([^\p{C}[])$/u
const LEGACY_SPACE_RE = /^\x1b?[ \x00]$/
const LEGACY_CTRL_RE = /^\x1b?[\x00-\x1f]$/
// kitty CSI-u: ESC [ cp (:shifted (:base)?)? (;mods (:eventType)? (;text)?)? u
const CSI_U_RE =
  /^\x1b\[(\d+)(?::(\d*)(?::(\d+))?)?(?:;(\d*)(?::(\d+))?(?:;([\d:]+))?)?u$/
// kitty-enhanced CSI special keys with optional modifiers & :eventType
const KITTY_SPECIAL_RE = /^\x1b\[(\d+)(?:;(\d+)(?::(\d+))?)?([A-Za-z~])$/
/* eslint-enable no-control-regex */
// functional codepoints from the kitty keyboard protocol
const CSI_U_KEY_NAMES: Record<number, string> = {
  9: 'tab',
  13: 'return',
  27: 'escape',
  32: 'space',
  127: 'backspace',
  57414: 'return',
  57417: 'left',
  57418: 'right',
  57419: 'up',
  57420: 'down',
  57421: 'pageup',
  57422: 'pagedown',
  57423: 'home',
  57424: 'end',
  57425: 'insert',
  57426: 'delete',
  57427: 'clear',
}
// numpad printable PUA keys sent under kitty disambiguate mode
const CSI_U_KEYPAD_CHARS: Record<number, string> = {
  57399: '0',
  57400: '1',
  57401: '2',
  57402: '3',
  57403: '4',
  57404: '5',
  57405: '6',
  57406: '7',
  57407: '8',
  57408: '9',
  57409: '.',
  57410: '/',
  57411: '*',
  57412: '-',
  57413: '+',
  57415: '=',
  57416: ',',
}
// letter-terminated kitty special keys; R is left to FN_KEY_RE to avoid CPR
const KITTY_SPECIAL_LETTER_KEYS: Record<string, string> = {
  A: 'up',
  B: 'down',
  C: 'right',
  D: 'left',
  E: 'clear',
  F: 'end',
  H: 'home',
  P: 'f1',
  Q: 'f2',
  S: 'f4',
}
const KITTY_SPECIAL_NUMBER_KEYS: Record<number, string> = {
  2: 'insert',
  3: 'delete',
  5: 'pageup',
  6: 'pagedown',
  7: 'home',
  8: 'end',
  11: 'f1',
  12: 'f2',
  13: 'f3',
  14: 'f4',
  15: 'f5',
  17: 'f6',
  18: 'f7',
  19: 'f8',
  20: 'f9',
  21: 'f10',
  23: 'f11',
  24: 'f12',
  57427: 'clear',
}
const MAX_CODEPOINT = 0x10ffff
const FN_KEY_RE = new RegExp(
  `^(?:${ESC}+)(O|N|\\[|\\[\\[)(?:(\\d+)(?:;(\\d+))?([~^$])|(?:1;)?(\\d+)?([a-zA-Z]))`
)
const KEY_NAME: Record<string, string> = {
  OP: 'f1',
  OQ: 'f2',
  OR: 'f3',
  OS: 'f4',
  '[P': 'f1',
  '[Q': 'f2',
  '[R': 'f3',
  '[S': 'f4',
  '[11~': 'f1',
  '[12~': 'f2',
  '[13~': 'f3',
  '[14~': 'f4',
  '[[A': 'f1',
  '[[B': 'f2',
  '[[C': 'f3',
  '[[D': 'f4',
  '[[E': 'f5',
  '[15~': 'f5',
  '[17~': 'f6',
  '[18~': 'f7',
  '[19~': 'f8',
  '[20~': 'f9',
  '[21~': 'f10',
  '[23~': 'f11',
  '[24~': 'f12',
  '[A': 'up',
  '[B': 'down',
  '[C': 'right',
  '[D': 'left',
  '[E': 'clear',
  '[F': 'end',
  '[H': 'home',
  OA: 'up',
  OB: 'down',
  OC: 'right',
  OD: 'left',
  OE: 'clear',
  OF: 'end',
  OH: 'home',
  '[1~': 'home',
  '[2~': 'insert',
  '[3~': 'delete',
  '[4~': 'end',
  '[5~': 'pageup',
  '[6~': 'pagedown',
  '[[5~': 'pageup',
  '[[6~': 'pagedown',
  '[7~': 'home',
  '[8~': 'end',
  '[a': 'up',
  '[b': 'down',
  '[c': 'right',
  '[d': 'left',
  '[e': 'clear',
  '[2$': 'insert',
  '[3$': 'delete',
  '[5$': 'pageup',
  '[6$': 'pagedown',
  '[7$': 'home',
  '[8$': 'end',
  Oa: 'up',
  Ob: 'down',
  Oc: 'right',
  Od: 'left',
  Oe: 'clear',
  '[2^': 'insert',
  '[3^': 'delete',
  '[5^': 'pageup',
  '[6^': 'pagedown',
  '[7^': 'home',
  '[8^': 'end',
  '[Z': 'tab',
}

export const nonAlphanumericKeys = [
  ...Object.values(KEY_NAME),
  'backspace',
  'escape',
  'return',
]
const SHIFT_CODES = new Set([
  '[a',
  '[b',
  '[c',
  '[d',
  '[e',
  '[2$',
  '[3$',
  '[5$',
  '[6$',
  '[7$',
  '[8$',
  '[Z',
])
const CTRL_CODES = new Set([
  'Oa',
  'Ob',
  'Oc',
  'Od',
  'Oe',
  '[2^',
  '[3^',
  '[5^',
  '[6^',
  '[7^',
  '[8^',
])

export interface ParsedKey
{
  name: string
  ctrl: boolean
  meta: boolean
  shift: boolean
  option: boolean
  super?: boolean
  hyper?: boolean
  eventType?: 'press' | 'repeat' | 'release'
  isKittyProtocol?: boolean
  isPrintable?: boolean
  sequence: string
  raw?: string
}

function isShiftKey(code: string): boolean
{
  return SHIFT_CODES.has(code)
}

function isCtrlKey(code: string): boolean
{
  return CTRL_CODES.has(code)
}

function isValidCodepoint(cp: number): boolean
{
  return (
    Number.isInteger(cp) &&
    cp >= 0 &&
    cp <= MAX_CODEPOINT &&
    !(cp >= 0xd800 && cp <= 0xdfff)
  )
}

function isPrintableCodepoint(cp: number): boolean
{
  return (
    isValidCodepoint(cp) &&
    cp >= 32 &&
    !(cp >= 127 && cp <= 159) &&
    !(cp >= 57344 && cp <= 63743)
  )
}

function resolveEventType(raw?: string): 'press' | 'repeat' | 'release'
{
  if (raw === '3') return 'release'
  if (raw === '2') return 'repeat'
  return 'press'
}

function applyKittyModifiers(key: ParsedKey, rawMods?: string): void
{
  const modsParam = rawMods ? Number.parseInt(rawMods, 10) : 0
  const mods = modsParam >= 1 ? modsParam - 1 : 0
  key.shift = !!(mods & 1)
  // fold both kitty alt (bit 1) and kitty meta (bit 5) into meta
  key.meta = !!(mods & (2 | 32))
  key.ctrl = !!(mods & 4)
  if (mods & 8) key.super = true
  if (mods & 16) key.hyper = true
}

function parseKittyText(raw?: string): string
{
  if (!raw) return ''
  let text = ''
  for (const part of raw.split(':'))
  {
    if (!part) continue
    const cp = Number.parseInt(part, 10)
    if (isPrintableCodepoint(cp)) text += String.fromCodePoint(cp)
  }
  return text
}

function parseKittyCsiU(value: string, key: ParsedKey): boolean
{
  const parts = CSI_U_RE.exec(value)
  if (!parts) return false

  const codepoint = Number.parseInt(parts[1]!, 10)
  key.isKittyProtocol = true
  key.isPrintable = false
  if (!isValidCodepoint(codepoint)) return true

  applyKittyModifiers(key, parts[4])
  key.eventType = resolveEventType(parts[5])

  const named = CSI_U_KEY_NAMES[codepoint]
  if (named)
  {
    key.name = named
    if (codepoint === 32)
    {
      key.sequence = ' '
      key.isPrintable = true
    }
    return true
  }

  const keypadChar = CSI_U_KEYPAD_CHARS[codepoint]
  if (keypadChar)
  {
    key.sequence = keypadChar
    key.isPrintable = true
    return true
  }

  const text = parseKittyText(parts[6])
  if (text && !key.ctrl && !key.meta)
  {
    key.sequence = text
    key.isPrintable = true
    return true
  }

  const shifted = parts[2] ? Number.parseInt(parts[2], 10) : Number.NaN
  // use the alternate shifted codepoint only when shift is held
  const resolvedCp =
    key.shift && isPrintableCodepoint(shifted) ? shifted : codepoint
  if (isPrintableCodepoint(resolvedCp))
  {
    key.sequence = String.fromCodePoint(resolvedCp)
    key.isPrintable = true
  }
  return true
}

function parseKittySpecial(value: string, key: ParsedKey): boolean
{
  const parts = KITTY_SPECIAL_RE.exec(value)
  if (!parts) return false

  const number = Number.parseInt(parts[1]!, 10)
  const terminator = parts[4]!
  if (terminator !== '~' && number !== 1) return false

  const name =
    terminator === '~'
      ? KITTY_SPECIAL_NUMBER_KEYS[number]
      : KITTY_SPECIAL_LETTER_KEYS[terminator]
  if (!name) return false

  key.isKittyProtocol = true
  key.isPrintable = false
  applyKittyModifiers(key, parts[2])
  // w/o an event type this is also xterm's form, where bit 8 means meta
  // (iTerm2 sends option+up as `1;9A`)
  if (parts[3] === undefined && key.super)
  {
    key.super = false
    key.meta = true
  }
  key.eventType = resolveEventType(parts[3])
  key.name = name
  return true
}

function parseLegacyKeypress(value: string, key: ParsedKey): void
{
  let parts: RegExpExecArray | null

  if (value === '\r')
  {
    key.raw = undefined
    key.name = 'return'
  }
  // meta+enter arrives as esc-prefixed CR (some terminals send LF)
  else if (value === '\x1b\r' || value === '\x1b\n')
  {
    key.raw = undefined
    key.name = 'return'
    key.meta = true
  }
  // keep a bare '\n' (pasted newline) as literal input; otherwise it falls
  // through to the ctrl-letter path as Ctrl+J. Enter arrives as '\r'.
  else if (value === '\n')
  {
    key.name = ''
  }
  else if (value === '\t' || value === '\x1b\t')
  {
    key.name = 'tab'
    key.meta = value.length === 2
  }
  else if (value === '\b' || value === '\x1b\b')
  {
    key.name = 'backspace'
    key.meta = value.charAt(0) === '\x1b'
    // map the mac Delete key to backward-delete semantics
  }
  else if (value === '\x7f' || value === '\x1b\x7f')
  {
    key.name = 'backspace'
    key.meta = value.charAt(0) === '\x1b'
  }
  else if (value === '\x1b' || value === '\x1b\x1b')
  {
    key.name = 'escape'
    key.meta = value.length === 2
  }
  else if (LEGACY_SPACE_RE.test(value))
  {
    key.name = 'space'
    key.ctrl = value.endsWith('\x00')
    key.meta = value.length === 2
  }
  else if (LEGACY_CTRL_RE.test(value))
  {
    const codepoint = value.charCodeAt(value.length - 1)
    key.name = String.fromCharCode(codepoint + (codepoint <= 26 ? 96 : 64))
    key.ctrl = true
    key.meta = value.length === 2
  }
  else if (value.length === 1 && value >= '0' && value <= '9')
  {
    key.name = 'number'
  }
  else if (value.length === 1 && value >= 'a' && value <= 'z')
  {
    key.name = value
  }
  else if (value.length === 1 && value >= 'A' && value <= 'Z')
  {
    key.name = value.toLowerCase()
    key.shift = true
  }
  else if ((parts = META_KEY_CODE_RE.exec(value)))
  {
    key.meta = true
    key.shift = /^[A-Z]$/.test(parts[1]!)
  }
  else if ((parts = FN_KEY_RE.exec(value)))
  {
    const segments = [...value]
    if (segments[0] === '\u001b' && segments[1] === '\u001b')
    {
      key.option = true
    }

    const code = [parts[1], parts[2], parts[4], parts[6]]
      .filter(Boolean)
      .join('')
    const modifier = Number(parts[3] || parts[5] || 1) - 1

    key.ctrl = !!(modifier & 4)
    key.meta = !!(modifier & 10)
    key.shift = !!(modifier & 1)
    key.name = KEY_NAME[code] ?? ''
    key.shift = isShiftKey(code) || key.shift
    key.ctrl = isCtrlKey(code) || key.ctrl
  }
}

export function parseKeypress(input: string = ''): ParsedKey
{
  const value = input
  const key: ParsedKey = {
    name: '',
    ctrl: false,
    meta: false,
    shift: false,
    option: false,
    sequence: value,
    raw: value,
  }

  // kitty parsers run first so CSI-u & :eventType sequences never fall through
  if (!parseKittyCsiU(value, key) && !parseKittySpecial(value, key))
  {
    parseLegacyKeypress(value, key)
  }

  const kittyWordMove =
    key.isKittyProtocol &&
    key.meta &&
    !key.ctrl &&
    !key.shift &&
    !key.super &&
    !key.hyper
  // handle iTerm & kitty natural word movement (Alt+b / Alt+f)
  if (key.raw === '\x1Bb' || (kittyWordMove && key.sequence === 'b'))
  {
    key.meta = true
    key.name = 'left'
    key.isPrintable = false
  }
  else if (key.raw === '\x1Bf' || (kittyWordMove && key.sequence === 'f'))
  {
    key.meta = true
    key.name = 'right'
    key.isPrintable = false
  }

  return key
}
