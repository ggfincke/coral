// src/tui/transcript/code-highlight.ts
// bounded reuse of successful terminal code highlighting

import { createRequire } from 'node:module'
import chalk from 'chalk'
import type highlighter from 'cli-highlight'
import type { Theme } from 'cli-highlight'
import { getThemeGeneration, style } from '../theme.js'

const require = createRequire(import.meta.url)

// the grammars cost ~50 ms to load, so startup does not wait for them; a sync
// load keeps rendering sync
export const loadHighlighter = (): typeof highlighter =>
  require('cli-highlight') as typeof highlighter

// a long reply renders all of its blocks again at each paragraph, so the byte
// cap has to be the one that evicts
const MAX_ENTRIES = 256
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
function codeTheme(defaults: Theme): Theme
{
  const plain = (text: string): string => text
  const [call, value] = [style('user'), style('warning')]
  const note = style('muted')
  return {
    ...Object.fromEntries(Object.keys(defaults).map((token) => [token, plain])),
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
    const library = loadHighlighter()
    if (language && !library.supportsLanguage(language)) return trimmed
    const output = library.highlight(trimmed, {
      ...(language ? { language } : {}),
      ignoreIllegals: true,
      theme: codeTheme(library.DEFAULT_THEME),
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
