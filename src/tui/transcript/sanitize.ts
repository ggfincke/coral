// src/tui/transcript/sanitize.ts
// strip terminal control payloads from untrusted display text

import { isUnsafeTerminalControl } from '../../utils/untrusted-text.js'

export { sanitizeUntrustedText } from '../../utils/untrusted-text.js'

const SGR_PARAMS = /^[0-9;:]*$/

// true when an SGR parameter list turns on conceal (code 8); skips the color
// arguments of 38/48/58 so 256-color index 8 & RGB channel 8 stay intact
function hasConcealSgr(params: string): boolean
{
  if (!params) return false
  const parts = params.split(';')
  for (let k = 0; k < parts.length; k++)
  {
    const part = parts[k]!
    // colon-separated subparams belong to one attribute (e.g. 38:2::8:8:8)
    const lead = part.includes(':') ? part.slice(0, part.indexOf(':')) : part
    const code = lead === '' ? 0 : Number(lead)
    if (code === 8) return true
    if (!part.includes(':') && (code === 38 || code === 48 || code === 58))
    {
      const mode = Number(parts[k + 1])
      if (mode === 5) k += 2
      else if (mode === 2) k += 4
    }
  }
  return false
}

// strip dangerous terminal controls while preserving safe SGR color/style codes
// for app-built text that mixes trusted chalk styling w/ untrusted fragments
export function sanitizeStyledText(text: string): string
{
  let result = ''
  let i = 0
  while (i < text.length)
  {
    const point = text.codePointAt(i)!
    const char = String.fromCodePoint(point)

    if (point === 0x1b)
    {
      // CSI: ESC [ params/intermediates final; keep only plain SGR w/o conceal
      if (text[i + 1] === '[')
      {
        let j = i + 2
        while (j < text.length)
        {
          const byte = text.charCodeAt(j)
          if (byte < 0x20 || byte > 0x3f) break
          j++
        }
        if (text[j] === 'm')
        {
          const params = text.slice(i + 2, j)
          if (SGR_PARAMS.test(params) && !hasConcealSgr(params))
          {
            result += text.slice(i, j + 1)
          }
        }
        if (j >= text.length) break
        i = j + (text.codePointAt(j)! > 0xffff ? 2 : 1)
        continue
      }

      // OSC: ESC ] ... terminated by BEL, C1 ST (0x9c), or ST (ESC \)
      if (text[i + 1] === ']')
      {
        let j = i + 2
        while (j < text.length)
        {
          const ch = text.charCodeAt(j)
          if (ch === 0x07 || ch === 0x9c)
          {
            j++
            break
          }
          if (ch === 0x1b && text[j + 1] === '\\')
          {
            j += 2
            break
          }
          j++
        }
        i = j
        continue
      }

      // any other escape sequence: drop ESC & the following full code point
      const next = text.codePointAt(i + 1)
      i += next === undefined ? 1 : 1 + (next > 0xffff ? 2 : 1)
      continue
    }

    // drop dangerous C0/C1 controls but keep tabs and newlines
    if (isUnsafeTerminalControl(point) && char !== '\n' && char !== '\t')
    {
      i += char.length
      continue
    }

    result += char
    i += char.length
  }
  return result
}
