// src/utils/transport-errors.ts
// read proxy error pages & the causes nested in failed fetches

import { ellipsize } from './ellipsize.js'
import { sanitizeUntrustedLine } from './untrusted-text.js'

const MAX_HTML_TITLE_CHARS = 200
const HTML_START_RE = /^\s*(?:<!doctype\s+html\b|<html[\s>])/i
const HTML_TITLE_RE = /<title[^>]*>([\s\S]*?)<\/title>/i
const HTML_CONTENT_TYPE_RE = /(?:text\/html|application\/xhtml\+xml)/i
// what fetch & undici say when the reason sits in the cause
const GENERIC_MESSAGES = new Set(['fetch failed', 'terminated'])
const TLS_ERROR_CODE_RE =
  /^(?:ERR_SSL_|ERR_TLS_|CERT_|UNABLE_TO_|DEPTH_ZERO_SELF_|SELF_SIGNED_)/

export function isHtmlBody(body: string, contentType?: string | null): boolean
{
  return (
    HTML_CONTENT_TYPE_RE.test(contentType ?? '') || HTML_START_RE.test(body)
  )
}

function decodeHtmlEntities(text: string): string
{
  return text
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&#39;', "'")
    .replaceAll('&apos;', "'")
    .replaceAll('&amp;', '&')
}

export function htmlTitle(body: string): string
{
  const title = HTML_TITLE_RE.exec(body)?.[1] ?? ''
  return ellipsize(
    sanitizeUntrustedLine(decodeHtmlEntities(title)),
    MAX_HTML_TITLE_CHARS,
    '...'
  )
}

// name an HTML error page by its title, w/o the status a caller already shows
export function htmlErrorSummary(body: string, status?: number): string
{
  const title = htmlTitle(body)
  if (!title) return 'HTML error page'
  const prefix = `${status} `
  const text = title.startsWith(prefix) ? title.slice(prefix.length) : title
  return `${text} (HTML response)`
}

function errorCause(err: unknown): unknown
{
  if (!err || typeof err !== 'object') return undefined
  const cause = (err as { cause?: unknown }).cause
  if (cause !== undefined) return cause
  return err instanceof AggregateError ? err.errors[0] : undefined
}

function errorCode(err: unknown): string | undefined
{
  if (!err || typeof err !== 'object') return undefined
  const code = (err as { code?: unknown }).code
  return typeof code === 'string' && code ? code : undefined
}

// the first cause that says more than the generic fetch/terminated wrappers
export function transportCause(err: unknown): {
  code?: string
  detail?: string
}
{
  let current = errorCause(err)
  let fallbackCode: string | undefined
  let fallbackDetail: string | undefined
  for (let depth = 0; depth < 5 && current !== undefined; depth++)
  {
    const code = errorCode(current)
    fallbackCode ??= code
    const message =
      current instanceof Error
        ? sanitizeUntrustedLine(current.message)
        : typeof current === 'string'
          ? sanitizeUntrustedLine(current)
          : ''
    if (message && !GENERIC_MESSAGES.has(message))
    {
      const detail =
        code && !message.includes(code) ? `${code}: ${message}` : message
      return { code: code ?? fallbackCode, detail }
    }
    if (message) fallbackDetail ??= message
    current = errorCause(current)
  }
  return { code: fallbackCode, detail: fallbackDetail ?? fallbackCode }
}

export function isTlsErrorCode(code: string): boolean
{
  return TLS_ERROR_CODE_RE.test(code)
}
