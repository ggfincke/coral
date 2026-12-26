// src/mcp/output.ts
// sanitize & bound MCP tool output for model consumption

import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import type { JsonSchemaValidator } from '@modelcontextprotocol/sdk/validation'
import stripAnsi from 'strip-ansi'
import type { ToolResult } from '../tools/tool.js'
import { ellipsize, trimTrailingHighSurrogate } from '../utils/ellipsize.js'
import { isPlainObject } from '../utils/guards.js'
import { MAX_TOOL_OUTPUT_CHARS } from '../utils/limits.js'
import { truncationFooter } from '../utils/truncate-output.js'
import { isUnsafeTerminalControl } from '../utils/untrusted-text.js'

const MAX_STRUCTURED_CONTENT_CHARS = 80_000
const MAX_STRUCTURED_CONTENT_DEPTH = 20
const MAX_STRUCTURED_COLLECTION_ITEMS = 200
const MAX_TOOL_RESULT_ERROR_CHARS = 2_000
const MCP_OUTPUT_SCAN_CHARS = 16_384
// shorter forwarded values only redact as whole tokens
export const MIN_SUBSTRING_SECRET_CHARS = 4

// unsafe controls become U+FFFD rather than vanishing; CR survives so CRLF
// protocol text keeps its line ends
function sanitizeDiagnostic(text: string): string
{
  const clean = stripAnsi(text)
  const parts: string[] = []
  let chunk = ''
  for (const character of clean)
  {
    const code = character.codePointAt(0) ?? 0
    chunk +=
      isUnsafeTerminalControl(code) && code !== 0x0d ? '\ufffd' : character
    if (chunk.length >= 4_096)
    {
      parts.push(chunk)
      chunk = ''
    }
  }
  if (chunk) parts.push(chunk)
  return parts.join('')
}

function serializedSecret(value: string): string
{
  const json = JSON.stringify(value)
  return json.length >= 2 ? json.slice(1, -1) : ''
}

function normalizedSecrets(secretValues: readonly string[]): string[]
{
  const values = new Set<string>()
  for (const value of secretValues)
  {
    if (!value) continue
    const clean = sanitizeDiagnostic(value)
    for (const candidate of [value, clean, serializedSecret(value)])
    {
      if (candidate) values.add(candidate)
    }
  }
  return [...values].sort((left, right) => right.length - left.length)
}

// retain enough raw text to match a forwarded value across stderr chunks
export function prepareDiagnosticRedactor(secretValues: readonly string[])
{
  const secrets = normalizedSecrets(secretValues)
  return {
    longestSecret: secrets[0]?.length ?? 0,
    redact: (text: string) => redactSecrets(sanitizeDiagnostic(text), secrets),
  }
}

export function redactDiagnostic(
  text: string,
  secretValues: readonly string[]
): string
{
  return prepareDiagnosticRedactor(secretValues).redact(text)
}

// replace each pre-normalized secret; short values only match as whole tokens
function redactSecrets(text: string, secrets: readonly string[]): string
{
  let result = text
  for (const value of secrets)
  {
    result =
      value.length >= MIN_SUBSTRING_SECRET_CHARS
        ? result.replaceAll(value, '[redacted]')
        : redactShortValue(result, value)
  }
  return result
}

function isTokenCharacter(value: string | undefined): boolean
{
  if (!value) return false
  const code = value.codePointAt(0) ?? 0
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122)
  )
}

function redactShortValue(text: string, value: string): string
{
  let result = ''
  let cursor = 0
  while (cursor < text.length)
  {
    const index = text.indexOf(value, cursor)
    if (index < 0)
    {
      result += text.slice(cursor)
      break
    }

    const before = index > 0 ? text[index - 1] : undefined
    const after = text[index + value.length]
    if (!isTokenCharacter(before) && !isTokenCharacter(after))
    {
      result += text.slice(cursor, index) + '[redacted]'
    }
    else
    {
      result += text.slice(cursor, index + value.length)
    }
    cursor = index + value.length
  }
  return result
}

const ESC = 0x1b
const C1_CSI = 0x9b
const C1_ST = 0x9c
// DCS, SOS, OSC, PM & APC, which run until a terminator
const ESC_STRING_INTRODUCERS = 'PX]^_'
const C1_STRING_INTRODUCERS = [0x90, 0x98, 0x9d, 0x9e, 0x9f]

// false past the end of the text, where the code is NaN
function isCodeInRange(code: number, low: number, high: number): boolean
{
  return code >= low && code <= high
}

function isStringSequence(text: string, start: number): boolean
{
  const code = text.charCodeAt(start)
  if (code !== ESC) return C1_STRING_INTRODUCERS.includes(code)
  const next = text[start + 1]
  return next !== undefined && ESC_STRING_INTRODUCERS.includes(next)
}

// end (exclusive) of a string sequence body, or -1 when nothing closes it
function stringSequenceEnd(text: string, from: number): number
{
  for (let index = from; index < text.length; index++)
  {
    const code = text.charCodeAt(index)
    if (code === 0x07 || code === C1_ST) return index + 1
    if (code === ESC && text[index + 1] === '\\') return index + 2
  }
  return -1
}

// end (exclusive) of a CSI, two-character, or nF escape, or -1 if incomplete
function shortSequenceEnd(text: string, start: number): number
{
  const isEscape = text.charCodeAt(start) === ESC
  if (!isEscape && text.charCodeAt(start) !== C1_CSI) return -1
  if (isEscape && text[start + 1] !== '[')
  {
    // skip ECMA-48 intermediate bytes (e.g. ESC ( B) before the final byte
    let index = start + 1
    while (isCodeInRange(text.charCodeAt(index), 0x20, 0x2f)) index++
    return isCodeInRange(text.charCodeAt(index), 0x30, 0x7e) ? index + 1 : -1
  }
  let index = isEscape ? start + 2 : start + 1
  while (isCodeInRange(text.charCodeAt(index), 0x20, 0x3f)) index++
  return isCodeInRange(text.charCodeAt(index), 0x40, 0x7e) ? index + 1 : -1
}

// bound model output while scanning for ANSI controls and forwarded secrets
class McpOutputAccumulator
{
  private readonly secrets: string[]
  private readonly redactionLookbehind: number
  private redactionTail = ''
  private previousSourceCharacter: string | undefined
  private outputParts: string[] = []
  private outputHeadLength = 0
  private totalOutputLength = 0
  private lastNewline = -1
  private started = false

  constructor(secretValues: readonly string[])
  {
    this.secrets = normalizedSecrets(secretValues)
    this.redactionLookbehind = Math.max(
      ...this.secrets.map((value) => value.length + 1),
      1
    )
  }

  addPart(...segments: string[]): void
  {
    if (segments.every((segment) => segment.length === 0)) return
    if (this.started) this.writeSegment('\n\n')
    this.started = true
    for (const segment of segments)
    {
      this.writeSegment(segment)
    }
  }

  finish(): string
  {
    this.redactSanitized('', true)
    if (this.totalOutputLength === 0)
    {
      this.appendOutput('(MCP tool returned no supported content)')
    }

    const retained = this.outputParts.join('')
    if (this.totalOutputLength <= MAX_TOOL_OUTPUT_CHARS) return retained

    // back off to the last newline only when that keeps at least half the budget
    const boundary =
      this.lastNewline > 0 && this.lastNewline >= retained.length / 2
        ? this.lastNewline
        : retained.length
    const head = trimTrailingHighSurrogate(retained.slice(0, boundary))
    const omitted = this.totalOutputLength - head.length
    return `${head}\n\n${truncationFooter(omitted, this.totalOutputLength)}`
  }

  // drop complete ANSI sequences & replace other controls. a segment is scanned
  // whole, so one that is never closed stays visible instead of hiding the rest
  private writeSegment(text: string): void
  {
    let plain = ''
    let start = 0
    let index = 0
    let hasTerminator = true
    while (index < text.length)
    {
      if (plain.length + index - start >= MCP_OUTPUT_SCAN_CHARS)
      {
        this.redactSanitized(plain + text.slice(start, index), false)
        plain = ''
        start = index
        if (this.outputHeadLength >= MAX_TOOL_OUTPUT_CHARS)
        {
          // nothing past the cap is shown, so only its length still counts
          this.totalOutputLength += text.length - index
          return
        }
      }

      const code = text.charCodeAt(index)
      if (!isUnsafeTerminalControl(code) || code === 0x0d)
      {
        index++
        continue
      }

      plain += text.slice(start, index)
      let end = -1
      if (isStringSequence(text, index))
      {
        // one failed search holds for the rest of the segment
        if (hasTerminator) end = stringSequenceEnd(text, index + 1)
        hasTerminator = end !== -1
      }
      else end = shortSequenceEnd(text, index)
      if (end === -1) plain += '\ufffd'
      index = end === -1 ? index + 1 : end
      start = index
    }
    this.redactSanitized(plain + text.slice(start), false)
  }

  private redactSanitized(text: string, final: boolean): void
  {
    const combined = this.redactionTail + text
    const processBefore = final
      ? combined.length
      : Math.max(combined.length - this.redactionLookbehind, 0)
    let cursor = 0
    // next position of each secret, searched again only once the cursor passes it
    const positions = this.secrets.map(() => -1)

    while (cursor < processBefore)
    {
      const match = this.nextSecretMatch(
        combined,
        cursor,
        processBefore,
        positions
      )
      if (!match) break
      this.appendOutput(combined.slice(cursor, match.index))
      this.appendOutput('[redacted]')
      cursor = match.index + match.secret.length
    }

    const processed = Math.max(cursor, processBefore)
    this.appendOutput(combined.slice(cursor, processed))
    if (processed > 0)
    {
      this.previousSourceCharacter = combined[processed - 1]
    }
    this.redactionTail = combined.slice(processed)
  }

  private nextSecretMatch(
    text: string,
    start: number,
    processBefore: number,
    positions: number[]
  ): { index: number; secret: string } | undefined
  {
    let best: { index: number; secret: string } | undefined
    for (const [order, secret] of this.secrets.entries())
    {
      if (positions[order]! < start)
      {
        positions[order] = this.findSecret(text, secret, start)
      }
      const index = positions[order]!
      if (index < processBefore && (!best || index < best.index))
      {
        best = { index, secret }
      }
    }
    return best
  }

  // position of the next occurrence that counts as the secret, or Infinity
  private findSecret(text: string, secret: string, start: number): number
  {
    let index = text.indexOf(secret, start)
    while (index >= 0)
    {
      const before = index > 0 ? text[index - 1] : this.previousSourceCharacter
      const after = text[index + secret.length]
      if (
        secret.length >= MIN_SUBSTRING_SECRET_CHARS ||
        (!isTokenCharacter(before) && !isTokenCharacter(after))
      )
      {
        return index
      }
      index = text.indexOf(secret, index + 1)
    }
    return Number.POSITIVE_INFINITY
  }

  private appendOutput(text: string): void
  {
    if (!text) return
    this.totalOutputLength += text.length
    const remaining = MAX_TOOL_OUTPUT_CHARS - this.outputHeadLength
    if (remaining <= 0) return

    const retained = text.slice(0, remaining)
    const newline = retained.lastIndexOf('\n')
    if (newline >= 0) this.lastNewline = this.outputHeadLength + newline
    this.outputParts.push(retained)
    this.outputHeadLength += retained.length
  }
}

interface JsonBudget
{
  remaining: number
  truncated: boolean
  // normalized secrets redacted before truncation can split one
  secrets: readonly string[]
}

const TRUNCATION_MARKER_COST = '"[truncated]"'.length

// account for the indentation and separators emitted for each pretty-printed item
function serializedItemOverhead(depth: number): number
{
  return 2 * (depth + 1) + 4
}

// charge serialization overhead alongside scalar contents so deep nesting stays
// within MAX_STRUCTURED_CONTENT_CHARS
function boundedJsonValue(
  value: unknown,
  budget: JsonBudget,
  depth = 0
): unknown
{
  if (budget.remaining <= 0 || depth > MAX_STRUCTURED_CONTENT_DEPTH)
  {
    budget.truncated = true
    budget.remaining -= TRUNCATION_MARKER_COST
    return '[truncated]'
  }

  if (typeof value === 'string')
  {
    const clean = redactSecrets(value, budget.secrets)
    const length = Math.min(clean.length, budget.remaining)
    budget.remaining -= length + 2
    if (length < clean.length) budget.truncated = true
    return ellipsize(clean, length)
  }
  if (
    value === null ||
    typeof value === 'boolean' ||
    typeof value === 'number'
  )
  {
    budget.remaining -= String(value).length
    return value
  }
  if (Array.isArray(value))
  {
    // account for bracket lines and indentation
    budget.remaining -= 2 * depth + 4
    const result: unknown[] = []
    for (const item of value.slice(0, MAX_STRUCTURED_COLLECTION_ITEMS))
    {
      if (budget.remaining <= 0) break
      budget.remaining -= serializedItemOverhead(depth)
      result.push(boundedJsonValue(item, budget, depth + 1))
    }
    if (result.length < value.length) budget.truncated = true
    return result
  }
  if (typeof value === 'object')
  {
    const object = value as Record<string, unknown>
    budget.remaining -= 2 * depth + 4
    const result: Record<string, unknown> = Object.create(null)
    let items = 0
    for (const key in object)
    {
      if (!Object.hasOwn(object, key)) continue
      if (items >= MAX_STRUCTURED_COLLECTION_ITEMS || budget.remaining <= 0)
      {
        budget.truncated = true
        break
      }
      const cleanKey = redactSecrets(key, budget.secrets)
      const keyLength = Math.min(cleanKey.length, budget.remaining)
      const boundedKey = ellipsize(cleanKey, keyLength)
      // include key quotes and the ': ' separator in item overhead
      budget.remaining -= keyLength + serializedItemOverhead(depth) + 3
      if (keyLength < cleanKey.length) budget.truncated = true
      result[boundedKey] = boundedJsonValue(object[key], budget, depth + 1)
      items += 1
    }
    return result
  }

  budget.truncated = true
  return `[unsupported ${typeof value}]`
}

function formatStructuredContent(
  value: Record<string, unknown>,
  secretValues: readonly string[]
): string
{
  const budget: JsonBudget = {
    remaining: MAX_STRUCTURED_CONTENT_CHARS,
    truncated: false,
    secrets: normalizedSecrets(secretValues),
  }
  const bounded = boundedJsonValue(value, budget)
  const label = budget.truncated
    ? '[structured content truncated]'
    : '[structured content]'
  return `${label}\n${JSON.stringify(bounded, null, 2)}`
}

function formatUnsupportedContent(content: Record<string, unknown>): string
{
  switch (content.type)
  {
    case 'image':
      return typeof content.mimeType === 'string'
        ? `[unsupported MCP image content: ${content.mimeType}]`
        : '[unsupported MCP content]'
    case 'audio':
      return typeof content.mimeType === 'string'
        ? `[unsupported MCP audio content: ${content.mimeType}]`
        : '[unsupported MCP content]'
    case 'resource':
      return isPlainObject(content.resource) &&
        typeof content.resource.uri === 'string'
        ? `[unsupported MCP binary resource: ${content.resource.uri}]`
        : '[unsupported MCP content]'
    case 'resource_link':
      return typeof content.uri === 'string'
        ? `[unsupported MCP resource link: ${content.uri}]`
        : '[unsupported MCP content]'
    default:
      return '[unsupported MCP content]'
  }
}

function addMcpContent(output: McpOutputAccumulator, content: unknown): void
{
  if (!isPlainObject(content) || typeof content.type !== 'string')
  {
    output.addPart('[unsupported MCP content]')
    return
  }
  if (content.type === 'text' && typeof content.text === 'string')
  {
    output.addPart(content.text)
    return
  }
  if (
    content.type === 'resource' &&
    isPlainObject(content.resource) &&
    typeof content.resource.uri === 'string' &&
    typeof content.resource.text === 'string'
  )
  {
    output.addPart(
      `[MCP embedded resource: ${content.resource.uri}]\n`,
      content.resource.text
    )
    return
  }
  output.addPart(formatUnsupportedContent(content))
}

export type McpOutputValidator = JsonSchemaValidator<Record<string, unknown>>

export function formatToolResult(
  result: unknown,
  validateOutput: McpOutputValidator | undefined,
  secretValues: readonly string[]
): ToolResult
{
  if (
    typeof result !== 'object' ||
    result === null ||
    !('content' in result) ||
    !Array.isArray(result.content)
  )
  {
    return {
      output: '',
      error: 'MCP server returned an unsupported legacy tool result',
    }
  }

  const callResult = result as CallToolResult
  if (validateOutput && !callResult.isError)
  {
    if (!callResult.structuredContent)
    {
      return {
        output: '',
        error:
          'MCP tool declared an output schema but returned no structured content',
      }
    }
    const validation = validateOutput(callResult.structuredContent)
    if (!validation.valid)
    {
      return {
        output: '',
        error: `MCP structured output failed validation: ${ellipsize(redactDiagnostic(validation.errorMessage, secretValues), MAX_TOOL_RESULT_ERROR_CHARS)}`,
      }
    }
  }

  const accumulator = new McpOutputAccumulator(secretValues)
  for (const content of callResult.content)
  {
    addMcpContent(accumulator, content)
  }

  if (callResult.structuredContent)
  {
    accumulator.addPart(
      formatStructuredContent(callResult.structuredContent, secretValues)
    )
  }

  const output = accumulator.finish()
  return callResult.isError
    ? {
        output,
        error: 'MCP server reported a tool error',
      }
    : { output }
}
