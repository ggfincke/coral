// src/utils/ellipsize.ts
// string shorteners: cap with ellipsis, by UTF-8 bytes, and first-line excerpt

const GRAPHEME_SEGMENTER = new Intl.Segmenter(undefined, {
  granularity: 'grapheme',
})

// drop a trailing lone high surrogate left by code-unit slicing
export function trimTrailingHighSurrogate(text: string): string
{
  const last = text.charCodeAt(text.length - 1)
  return last >= 0xd800 && last <= 0xdbff ? text.slice(0, -1) : text
}

// drop a leading lone low surrogate left by code-unit tail slicing
export function trimLeadingLowSurrogate(text: string): string
{
  const first = text.charCodeAt(0)
  return first >= 0xdc00 && first <= 0xdfff ? text.slice(1) : text
}

function isAsciiPrefix(text: string, count: number): boolean
{
  const limit = Math.min(text.length, count)
  for (let i = 0; i < limit; i++)
  {
    if (text.charCodeAt(i) > 0x7f) return false
  }
  return true
}

// back off by one if an ASCII cut lands between CR and LF (one grapheme)
function safeAsciiCut(text: string, limit: number): number
{
  return text.charCodeAt(limit - 1) === 0x0d && text.charCodeAt(limit) === 0x0a
    ? limit - 1
    : limit
}

// prefix of text within maxChars code units that never splits a grapheme
function sliceGraphemes(text: string, maxChars: number): string
{
  const limit = Math.floor(maxChars)
  if (!(limit > 0)) return ''
  if (text.length <= limit) return text
  // an ASCII char at limit cannot join backward onto the prefix except CR+LF
  if (isAsciiPrefix(text, limit + 1))
  {
    return text.slice(0, safeAsciiCut(text, limit))
  }
  let end = 0
  for (const { segment } of GRAPHEME_SEGMENTER.segment(text))
  {
    if (end + segment.length > limit) break
    end += segment.length
  }
  return text.slice(0, end)
}

// cap text to max chars, appending the glyph so the result never exceeds max
export function ellipsize(text: string, max: number, glyph = '…'): string
{
  if (text.length <= max) return text
  // when max can't fit text + glyph, return as much of the glyph as fits
  if (max <= glyph.length) return sliceGraphemes(glyph, Math.max(max, 0))
  return sliceGraphemes(text, max - glyph.length) + glyph
}

// first non-blank line, trimmed
function firstLine(text: string): string
{
  const lines = text.split('\n')
  return (lines.find((line) => line.trim().length > 0) ?? '').trim()
}

// first line of text, capped to max chars with an ellipsis
export function excerpt(text: string, max: number): string
{
  return ellipsize(firstLine(text), max)
}

// cap text to max UTF-8 bytes without splitting a grapheme cluster
export function truncateUtf8(text: string, maxBytes: number): string
{
  const limit = Math.floor(maxBytes)
  if (!(limit > 0)) return ''
  if (Buffer.byteLength(text, 'utf-8') <= limit) return text
  if (text.length > limit && isAsciiPrefix(text, limit + 1))
  {
    return text.slice(0, safeAsciiCut(text, limit))
  }
  let end = 0
  let used = 0
  for (const { segment } of GRAPHEME_SEGMENTER.segment(text))
  {
    const bytes = Buffer.byteLength(segment, 'utf-8')
    if (used + bytes > limit) break
    used += bytes
    end += segment.length
  }
  return text.slice(0, end)
}
