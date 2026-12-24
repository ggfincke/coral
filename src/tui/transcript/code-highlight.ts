// src/tui/transcript/code-highlight.ts
// bounded reuse of successful terminal code highlighting

import chalk from 'chalk'
import highlighter, { type Theme } from 'cli-highlight'
import { getThemeGeneration, style } from '../theme.js'

const MAX_ENTRIES = 32
const MAX_PAYLOAD_BYTES = 4 * 1_024 * 1_024
// untagged fences run highlight.js auto-detect over every grammar, which grows
// quadratically on short repeated tokens; past ~1k chars one block costs over
// ~50 ms on the ui thread, so larger untagged blocks render plain
const AUTO_DETECT_MAX_CHARS = 1_000
const cache = new Map<string, { output: string; bytes: number }>()
let payloadBytes = 0
let presentation = ''

// the library fills every missing token from its own palette, so start w/ all
// of them plain & color only what has a role
function codeTheme(): Theme
{
  const plain = (text: string): string => text
  const [call, value] = [style('user'), style('warning')]
  const note = style('muted')
  return {
    ...Object.fromEntries(
      Object.keys(highlighter.DEFAULT_THEME).map((token) => [token, plain])
    ),
    keyword: style('primary'),
    name: style('primary'),
    function: call,
    built_in: call,
    class: call,
    type: call,
    attr: call,
    string: style('success'),
    regexp: style('success'),
    addition: style('success'),
    deletion: style('error'),
    number: value,
    literal: value,
    comment: note,
    quote: note,
    doctag: note,
    meta: note,
    emphasis: chalk.italic,
    strong: chalk.bold,
    link: chalk.underline,
  }
}

export function highlightCode(text: string, language?: string): string
{
  const trimmed = text.replace(/\n$/, '')
  if (!trimmed) return ''
  if (!language && trimmed.length > AUTO_DETECT_MAX_CHARS) return trimmed

  const currentPresentation = `${getThemeGeneration()}:${chalk.level}`
  if (presentation !== currentPresentation)
  {
    cache.clear()
    payloadBytes = 0
    presentation = currentPresentation
  }
  const key = JSON.stringify([language ?? null, text])
  const cached = cache.get(key)
  if (cached)
  {
    cache.delete(key)
    cache.set(key, cached)
    return cached.output
  }

  try
  {
    if (language && !highlighter.supportsLanguage(language)) return trimmed
    const output = highlighter.highlight(trimmed, {
      ...(language ? { language } : {}),
      ignoreIllegals: true,
      theme: codeTheme(),
    })
    const bytes = (key.length + output.length) * 2
    if (bytes <= MAX_PAYLOAD_BYTES)
    {
      while (
        cache.size >= MAX_ENTRIES ||
        payloadBytes + bytes > MAX_PAYLOAD_BYTES
      )
      {
        const oldest = cache.keys().next().value!
        payloadBytes -= cache.get(oldest)!.bytes
        cache.delete(oldest)
      }
      cache.set(key, { output, bytes })
      payloadBytes += bytes
    }
    return output
  }
  catch
  {
    return trimmed
  }
}
