// src/lsp/format.ts
// compact TypeScript LSP response formatting

import { relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isPlainObject } from '../utils/guards.js'
import { truncateToLineBoundary } from '../utils/truncate-output.js'

const MAX_LOCATIONS = 100
const MAX_DIAGNOSTICS = 100
const MAX_HOVER_CHARS = 8_000
const REFERENCES_NOTE =
  'Note: this covers only the projects the language server has loaded. Use grep for a workspace-wide check.'
const INFERRED_PROJECT_NOTE =
  'Note: no tsconfig.json or jsconfig.json in this workspace includes this file, so it was checked with default options. Module and type errors below may be false.'
const LINE_NOTE =
  'Note: this file has line breaks (a lone CR, U+2028 or U+2029) that count as new lines here but not in read_file or grep, so line numbers after them are higher here.'

interface Position
{
  line: number
  character: number
}

interface Location
{
  uri: string
  start: Position
}

export interface LspDiagnostic
{
  range?: {
    start?: Position
  }
  severity?: number
  code?: string | number
  source?: string
  message?: string
}

function position(value: unknown): Position | null
{
  if (!isPlainObject(value)) return null
  if (typeof value.line !== 'number') return null
  if (typeof value.character !== 'number') return null
  return { line: value.line, character: value.character }
}

function location(value: unknown): Location | null
{
  if (!isPlainObject(value)) return null

  const uri =
    typeof value.uri === 'string'
      ? value.uri
      : typeof value.targetUri === 'string'
        ? value.targetUri
        : null
  if (!uri) return null

  const range = isPlainObject(value.targetSelectionRange)
    ? value.targetSelectionRange
    : isPlainObject(value.targetRange)
      ? value.targetRange
      : isPlainObject(value.range)
        ? value.range
        : null
  const start = position(range?.start)
  if (!start) return null
  return { uri, start }
}

// a path outside the workspace keeps its folders, as in ../shared/index.ts
function displayPath(cwd: string, path: string): string
{
  return relative(cwd, path).split(sep).join('/') || '.'
}

// say so when read_file & grep number the lines of this text differently
export function withLineNote(output: string, content: string): string
{
  return /\r(?!\n)|[\u2028\u2029]/.test(content)
    ? `${output}\n${LINE_NOTE}`
    : output
}

function locationPath(cwd: string, uri: string): string
{
  try
  {
    return displayPath(cwd, fileURLToPath(uri))
  }
  catch
  {
    return '[external]'
  }
}

function formatPositionedPath(cwd: string, item: Location): string
{
  const path = locationPath(cwd, item.uri)
  return `${path}:${item.start.line + 1}:${item.start.character + 1}`
}

export function formatLocationResult(
  result: unknown,
  cwd: string,
  label: 'definition' | 'references'
): string
{
  const values =
    result === null || result === undefined
      ? []
      : Array.isArray(result)
        ? result
        : [result]
  const locations = values.map(location).filter((item) => item !== null)

  if (locations.length === 0)
  {
    return label === 'definition'
      ? 'No definition found for that position.'
      : `No references found for that position.\n${REFERENCES_NOTE}`
  }

  const shown = locations.slice(0, MAX_LOCATIONS)
  const lines = shown.map((item) => formatPositionedPath(cwd, item))
  if (locations.length > shown.length)
  {
    lines.push(`... ${locations.length - shown.length} more omitted`)
  }
  if (label === 'references') lines.push(REFERENCES_NOTE)
  return lines.join('\n')
}

function hoverPart(value: unknown): string
{
  if (typeof value === 'string') return value
  if (!isPlainObject(value) || typeof value.value !== 'string') return ''

  if (typeof value.language === 'string')
  {
    return `\`\`\`${value.language}\n${value.value}\n\`\`\``
  }
  return value.value
}

export function formatHoverResult(result: unknown): string
{
  if (!isPlainObject(result)) return 'No hover information found.'
  const contents = result.contents
  const parts = Array.isArray(contents)
    ? contents.map(hoverPart).filter(Boolean)
    : [hoverPart(contents)].filter(Boolean)
  const text = parts.join('\n\n').trim()
  if (!text) return 'No hover information found.'

  const truncated = truncateToLineBoundary(text, MAX_HOVER_CHARS)
  if (!truncated.truncated) return text
  return `${truncated.head}\n\n[hover truncated: ${truncated.omitted} chars omitted]`
}

function diagnosticSeverity(value: number | undefined): string
{
  if (value === 1) return 'ERROR'
  if (value === 2) return 'WARN'
  if (value === 3) return 'INFO'
  if (value === 4) return 'HINT'
  return 'DIAGNOSTIC'
}

function diagnosticSuffix(item: LspDiagnostic): string
{
  const details = [item.source, item.code].filter(
    (value) => typeof value === 'string' || typeof value === 'number'
  )
  return details.length > 0 ? ` [${details.join(' ')}]` : ''
}

export function formatDiagnostics(
  diagnostics: LspDiagnostic[],
  cwd: string,
  path: string,
  inferredProject: boolean
): string
{
  if (diagnostics.length === 0) return 'No diagnostics reported for this file.'

  const shownPath = displayPath(cwd, path)
  const shown = diagnostics.slice(0, MAX_DIAGNOSTICS)
  const lines = shown.map((item) =>
  {
    const range = isPlainObject(item.range) ? item.range : undefined
    const start = isPlainObject(range?.start) ? range.start : undefined
    const line = typeof start?.line === 'number' ? start.line + 1 : 1
    const character =
      typeof start?.character === 'number' ? start.character + 1 : 1
    const message = (
      typeof item.message === 'string' ? item.message : 'Unknown diagnostic'
    )
      .replace(/\s+/g, ' ')
      .trim()
    return (
      `${diagnosticSeverity(item.severity)} ${shownPath}:${line}:${character}` +
      `${diagnosticSuffix(item)} ${message}`
    )
  })

  if (diagnostics.length > shown.length)
  {
    lines.push(`... ${diagnostics.length - shown.length} more omitted`)
  }
  if (inferredProject) lines.unshift(INFERRED_PROJECT_NOTE)
  return lines.join('\n')
}
