// src/tui/prompt/paste.ts
// pure bracketed-paste handling for Coral's inline prompt

import {
  trimLeadingLowSurrogate,
  trimTrailingHighSurrogate,
} from '../../utils/ellipsize.js'
import { sanitizeUntrustedText } from '../../utils/untrusted-text.js'

/* eslint-disable no-control-regex */
// OSC, DCS, SOS, PM & APC strings w/ their payload; one that never ends stops
// at the line break. only ESC opens one: a bare C1 byte is mostly garbled text
const CONTROL_STRING_RE =
  /\x1b[\]PX^_](?:[^\x07\x1b\x9c]*(?:\x07|\x1b\\|\x9c)|[^\x07\x1b\x9c\n]*)/g
// any CSI, private forms like `ESC[>4;1m` & paste markers included
const CSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]/g
/* eslint-enable no-control-regex */

// pasted content can carry terminal styling from the source app; strip it so
// a paste can never inject escape sequences into the composer
export function sanitizePastedText(raw: string): string
{
  return sanitizeUntrustedText(
    raw
      .replace(/\r\n?/g, '\n')
      .replace(CONTROL_STRING_RE, '')
      .replace(CSI_RE, '')
  )
}

// short pastes stay inline; confirmation is independent of this display choice
export const PLACEHOLDER_MIN_CHARS = 1_000

export function shouldPlaceholderize(text: string): boolean
{
  return text.length > PLACEHOLDER_MIN_CHARS
}

// newline count + 1, matching how terminals number pasted lines
export function countPastedLines(text: string): number
{
  let lines = 1
  for (let i = 0; i < text.length; i += 1)
  {
    if (text[i] === '\n') lines += 1
  }
  return lines
}

export function buildPastePlaceholder(id: number, text: string): string
{
  return `[Pasted text #${id} +${countPastedLines(text)} lines]`
}

export const PASTE_STORE_LIMIT = 100_000
export const MAX_STORED_PASTES = 32
const PASTE_KEEP_HEAD = 50_000
const PASTE_KEEP_TAIL = 50_000

export interface BoundedPaste
{
  text: string
  truncatedChars: number
}

// cap what we retain for send-time expansion; beyond the limit only a bounded
// head/tail survives, matching the session persistence ceiling's spirit
export function boundPastedText(text: string): BoundedPaste
{
  if (text.length <= PASTE_STORE_LIMIT)
  {
    return { text, truncatedChars: 0 }
  }

  // a cut inside an emoji drops the emoji, never half of it
  const head = trimTrailingHighSurrogate(text.slice(0, PASTE_KEEP_HEAD))
  const tail = trimLeadingLowSurrogate(text.slice(-PASTE_KEEP_TAIL))
  const truncatedChars = text.length - head.length - tail.length
  return {
    text: `${head}\n[Pasted text truncated: ${truncatedChars} chars dropped]\n${tail}`,
    truncatedChars,
  }
}

const PLACEHOLDER_PATTERN = /\[Pasted text #(\d+) \+\d+ lines\]/g

// splice stored full texts in place of their tokens at send time; unknown or
// hand-typed lookalikes stay literal so user prose is never rewritten
export function expandPastePlaceholders(
  value: string,
  resolve: (id: number) => string | undefined
): string
{
  return value.replace(PLACEHOLDER_PATTERN, (token, rawId) =>
  {
    const id = Number.parseInt(rawId, 10)
    if (!Number.isFinite(id)) return token
    return resolve(id) ?? token
  })
}

// payload ids still reachable from any retained editor text
export function referencedPasteIds(texts: Iterable<string>): Set<number>
{
  const ids = new Set<number>()
  for (const text of texts)
  {
    for (const match of text.matchAll(PLACEHOLDER_PATTERN))
    {
      ids.add(Number.parseInt(match[1]!, 10))
    }
  }
  return ids
}
