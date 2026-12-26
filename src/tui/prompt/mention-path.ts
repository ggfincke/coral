// src/tui/prompt/mention-path.ts
// encode and decode @-mention path tokens

export const MENTION_BOUNDARY = String.raw`(?:^|[\s(])@`
export const QUOTED_BODY = String.raw`(?:\\.|[^"\\])*`
export const UNQUOTED_RUN = String.raw`\S`

const NEEDS_QUOTING = /[\s"\\]/

const TRAILING_PUNCTUATION = '.,;:!?'

// walk back over trailing sentence punctuation in linear time so `..` segments
// stay whole and long punctuation runs never backtrack
function trimTrailingPunctuationEnd(token: string, end: number): number
{
  let start = end
  while (start > 0 && TRAILING_PUNCTUATION.includes(token[start - 1]!))
  {
    start -= 1
  }
  if (start === end) return end
  for (let index = start; index < end; index += 1)
  {
    if (index === 0) continue
    const before = token[index - 1]!
    if (before !== '.' && before !== '/') return index
  }
  return end
}

// an unquoted mention ends before sentence punctuation (`@a.ts.`, `@a.ts,`) and
// before a closer it never opened (`(see @a.ts)`); `..` segments stay whole
export function trimUnquotedMention(token: string): string
{
  let openParen = 0
  let closeParen = 0
  let openBracket = 0
  let closeBracket = 0
  for (let index = 0; index < token.length; index += 1)
  {
    const ch = token[index]
    if (ch === '(') openParen += 1
    else if (ch === ')') closeParen += 1
    else if (ch === '[') openBracket += 1
    else if (ch === ']') closeBracket += 1
  }

  let end = token.length
  for (;;)
  {
    const trimmedEnd = trimTrailingPunctuationEnd(token, end)
    let nextEnd = trimmedEnd
    const closer = trimmedEnd > 0 ? token[trimmedEnd - 1] : ''
    if (closer === ')' && closeParen > openParen)
    {
      nextEnd = trimmedEnd - 1
    }
    else if (closer === ']' && closeBracket > openBracket)
    {
      nextEnd = trimmedEnd - 1
    }
    if (nextEnd === end || nextEnd === 0) return token.slice(0, end)
    if (nextEnd < trimmedEnd)
    {
      if (closer === ')') closeParen -= 1
      else closeBracket -= 1
    }
    end = nextEnd
  }
}

// quote whatever an unquoted mention could not carry back intact
export function encodeMentionPath(path: string): string
{
  if (!NEEDS_QUOTING.test(path) && trimUnquotedMention(path) === path)
    return path

  return `"${path.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
}

export function decodeMentionPath(token: string): string
{
  return token.replace(/\\(.)/g, '$1')
}
