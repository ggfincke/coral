// src/agent/loop/response-repair.ts
// recover text-emitted tool calls and stalled turns

import type { OllamaToolCall } from '../../types/inference.js'
import { tryParseJson } from '../../utils/json.js'
import { isPlainObject } from '../../utils/guards.js'
import { normalizeToolName } from '../../utils/tool-name.js'

// inject when a turn ends without a tool call, content, or thinking
export const STALL_NUDGE_MESSAGE =
  'Your last turn was empty. Call a tool to make progress, or give your final answer as plain text.'

// inject when a turn ends empty and the active catalog offers no tools
export const TOOL_FREE_STALL_NUDGE_MESSAGE =
  'Your last turn was empty. Give your final answer as plain text.'

export function stallNudgeMessage(hasTools: boolean): string
{
  return hasTools ? STALL_NUDGE_MESSAGE : TOOL_FREE_STALL_NUDGE_MESSAGE
}

export const ACTION_NUDGE_MESSAGE =
  'Your last response ended by announcing an action without calling a tool. ' +
  'Carry out that action with a tool now, or give your final answer if the task is complete. ' +
  'If you need user input or permission, explain what is missing instead.'

// a trailing colon after a concrete first-person action is a handoff, not a result
export function looksLikeUnfinishedAction(content: string): boolean
{
  const lastParagraph =
    content
      .trim()
      .split(/\n\s*\n/)
      .at(-1) ?? ''
  return (
    lastParagraph.endsWith(':') &&
    /\bI(?:['’]ll| will)\s+(?:(?:now|also|independently|first|next)\s+)*(?:read|check|verify|run|execute|search|inspect|review|write|edit|fix|test|enumerate)\b/i.test(
      lastParagraph
    )
  )
}

// cap nudges before accepting an empty turn as final
export const MAX_STALL_NUDGES = 2

// cap corrective reprompts for unparseable call-shaped turns
export const MAX_REPROMPTS = 1

// inject when repair cannot recover a botched tool call
export const REPROMPT_MESSAGE =
  "That looked like a tool call, but it wasn't valid. Re-emit it as a proper " +
  'tool call with correct JSON, or give your final answer as plain text.'

// template tokens that some models print around text tool calls
const WRAPPER_TOKEN_PROBE = /<\|?\/?tool_call\|?>/i

// require a call-shaped key before treating broken JSON as a tool call
const CALL_KEY_PROBE = /"(?:name|arguments|parameters|args|input)"\s*:/

// keys that models use for the tool of a call
const TOOL_KEY_PATTERN = /"(?:name|tool|function)"\s*:\s*"([^"]+)"/g

// where a run of JSON values can begin: a fence, an opening token, or JSON
const RUN_START_PATTERN =
  /(?<!`)`{3,}|(?<!~)~{3,}|<\|?tool_call\|?>|\{(?=\s*["}])|\[(?=\s*[[{])/gi

// what may stand between two calls: whitespace and template wrapper tokens
const SEPARATOR_PATTERN = /(?:\s|<\|?\/?tool_call\|?>)+/iy

// same-line opening fence tag before inline JSON (preserves single-line fences)
const INLINE_FENCE_TAG_PATTERN = /[ \t]*(?:[\w./+-]+)?[ \t]*/y
const FENCE_INFO_PATTERN = /[^\n`]*\n/y

// closing fence tail: only horizontal spaces to end-of-line or end-of-text
const CLOSING_FENCE_TAIL_PATTERN = /^[ \t]*(?:\r?\n|$)/

// line-start CommonMark opening or closing fence
const LINE_FENCE_PATTERN = /^ {0,3}(`{3,}|~{3,})([^\r\n]*)$/

// mid-line unclosed backtick fence at the end of a prefix
const MIDLINE_OPEN_FENCE_PATTERN = /(?<!`)(`{3,})[^\r\n`]*$/

// keys allowed on a standalone call-shaped object (excluding plain data)
const DIRECT_CALL_KEYS = new Set([
  'name',
  'arguments',
  'parameters',
  'type',
  'id',
])
const WRAPPED_CALL_KEYS = new Set(['type', 'id', 'function'])

// how much text failed reads may cover before the search gives up. each opening
// bracket can be read to the end, so a model stuck on `[` would freeze Coral
const MAX_FAILED_READ_CHARS = 20_000_000

// JSON values that follow each other w/ nothing but separators between them
interface JsonRun
{
  start: number
  // first character after the run & its trailing separators
  end: number
  values: unknown[]
  // start offset of each value (or its enclosing opening fence) in the text
  starts: number[]
  // characters read after the run in search of one more value
  failedChars: number
  // a template token stands around or between the values
  tagged: boolean
  // every value in this run was enclosed in a matching code fence
  fenced: boolean
}

// detect likely tool-call content without treating ordinary prose as a call
export function looksLikeAttemptedToolCall(
  content: string,
  toolNames: readonly string[]
): boolean
{
  if (toolNames.length === 0) return false
  let text = ''
  let from = 0
  for (const run of readJsonRuns(content))
  {
    if (!isQuotedExample(content, run)) continue
    text += `${content.slice(from, run.start)}\n`
    from = run.end
  }
  text += content.slice(from)
  return attemptsCall(text, knownNames(toolNames))
}

// parse the calls that end a reply. it is all or nothing: running only some of
// them would hide the lost ones from the model
export function parseToolCallsFromContent(
  content: string,
  toolNames: readonly string[],
  deniedToolNames: readonly string[] = []
): OllamaToolCall[] | null
{
  return (
    findTrailingToolCalls(content, toolNames, deniedToolNames)?.calls ?? null
  )
}

// remove a trailing text tool call that parseToolCallsFromContent recovered,
// keeping any prose or findings written ahead of it
export function stripTrailingToolCallsFromContent(
  content: string,
  toolNames: readonly string[],
  deniedToolNames: readonly string[] = []
): string
{
  const found = findTrailingToolCalls(content, toolNames, deniedToolNames)
  if (!found) return content
  return content.slice(0, found.start).trimEnd()
}

function findTrailingToolCalls(
  content: string,
  toolNames: readonly string[],
  deniedToolNames: readonly string[]
): { calls: OllamaToolCall[]; start: number } | null
{
  if (toolNames.length === 0) return null
  const known = knownNames(toolNames)
  const recognized =
    deniedToolNames.length > 0
      ? knownNames([...toolNames, ...deniedToolNames])
      : known
  const run = readJsonRuns(content).at(-1)
  if (!run || run.end < content.length) return null

  const found = runCallsWithStart(run, known, recognized)
  if (!found) return null

  const prefix = content.slice(0, found.start)
  // reject calls inside an unclosed outer fence or preceded by another call
  if (hasUnclosedFence(prefix) || attemptsCall(prefix, recognized, true))
  {
    return null
  }
  return found
}

function knownNames(toolNames: readonly string[]): ReadonlySet<string>
{
  return new Set(toolNames.map(normalizeToolName))
}

// a fenced block w/ prose on both sides shows a call instead of making it
function isQuotedExample(content: string, run: JsonRun): boolean
{
  return (
    run.fenced &&
    run.end < content.length &&
    content.slice(0, run.start).trim() !== '' &&
    content.slice(run.end).trim() !== ''
  )
}

// true when prefix opens a code fence that is still unclosed at its end
function hasUnclosedFence(prefix: string): boolean
{
  let open: { char: string; len: number } | null = null
  const lines = prefix.trimEnd().split(/\r?\n/)
  for (let i = 0; i < lines.length; i++)
  {
    const line = lines[i]!
    const match = LINE_FENCE_PATTERN.exec(line)
    if (!open)
    {
      if (match)
      {
        const marker = match[1]!
        const info = match[2]!
        if (marker[0] === '~' || !info.includes('`'))
        {
          open = { char: marker[0]!, len: marker.length }
        }
      }
      else if (i === lines.length - 1)
      {
        const mid = MIDLINE_OPEN_FENCE_PATTERN.exec(line)
        if (mid) open = { char: '`', len: mid[1]!.length }
      }
    }
    else if (
      match &&
      match[1]![0] === open.char &&
      match[1]!.length >= open.len &&
      match[2]!.trim() === ''
    )
    {
      open = null
    }
  }
  return open !== null
}

// find a call in the text, whether its JSON is valid or broken
function attemptsCall(
  text: string,
  known: ReadonlySet<string>,
  includeCallShaped = false
): boolean
{
  let rest = ''
  let from = 0
  for (const run of readJsonRuns(text))
  {
    if (run.tagged) return true
    if (
      !isNameList(run.values) &&
      run.values.some(
        (v) => holdsCall(v, known) || (includeCallShaped && isCallShaped(v))
      )
    )
    {
      return true
    }
    rest += `${text.slice(from, run.start)}\n`
    from = run.end
  }
  rest += text.slice(from)

  if (WRAPPER_TOKEN_PROBE.test(rest)) return true
  if (!rest.includes('{') || !CALL_KEY_PROBE.test(rest)) return false
  return [...rest.matchAll(TOOL_KEY_PATTERN)].some((match) =>
    known.has(normalizeToolName(match[1]!))
  )
}

// collect every run of valid JSON values, in order
function readJsonRuns(text: string): JsonRun[]
{
  const runs: JsonRun[] = []
  let from = 0
  let failedChars = 0
  while (failedChars < MAX_FAILED_READ_CHARS)
  {
    RUN_START_PATTERN.lastIndex = from
    const start = RUN_START_PATTERN.exec(text)?.index
    if (start === undefined) break
    const run = readJsonRun(text, start)
    if (run.values.length > 0) runs.push(run)
    failedChars += run.failedChars
    from = Math.max(run.end, start + 1)
  }
  return runs
}

// read values from start up to the first thing that is no value or separator
function readJsonRun(text: string, start: number): JsonRun
{
  const run: JsonRun = {
    start,
    end: start,
    values: [],
    starts: [],
    failedChars: 0,
    tagged: false,
    fenced: true,
  }
  while (true)
  {
    SEPARATOR_PATTERN.lastIndex = run.end
    const separator = SEPARATOR_PATTERN.exec(text)?.[0] ?? ''
    run.end += separator.length
    run.tagged ||= WRAPPER_TOKEN_PROBE.test(separator)

    const valueStart = run.end
    const fenced = readFencedValues(text, valueStart)
    if (fenced)
    {
      if (run.values.length === 0 && !run.tagged) run.start = fenced.start
      run.values.push(...fenced.values)
      run.starts.push(...fenced.starts)
      run.tagged ||= fenced.tagged
      run.end = fenced.end
      continue
    }

    const { end, closed } = jsonEnd(text, valueStart)
    const value = closed ? tryParseJson(text.slice(valueStart, end)) : undefined
    if (value === undefined)
    {
      run.failedChars = end - valueStart
      if (run.values.length === 0) run.fenced = false
      return run
    }
    run.values.push(value)
    run.starts.push(valueStart)
    run.fenced = false
    run.end = end
  }
}

interface FencedValues
{
  start: number
  end: number
  values: unknown[]
  starts: number[]
  tagged: boolean
}

// read one matched fenced block containing only JSON values & wrapper tokens;
// jsonEnd skips inner backticks inside JSON strings so nested fences survive
function readFencedValues(text: string, start: number): FencedValues | null
{
  const char = text[start]
  if (char !== '`' && char !== '~') return null
  if (start > 0 && text[start - 1] === char) return null

  let fenceLen = 0
  while (text[start + fenceLen] === char) fenceLen++
  if (fenceLen < 3) return null

  let lineStart = start
  while (
    lineStart > 0 &&
    (text[lineStart - 1] === ' ' || text[lineStart - 1] === '\t')
  )
    lineStart--
  const atLineStart = lineStart === 0 || text[lineStart - 1] === '\n'
  if (char === '~' && !atLineStart) return null
  const blockStart = atLineStart ? lineStart : start
  const afterFence = start + fenceLen
  // never treat the first inline call as a language tag and execute only its siblings
  INLINE_FENCE_TAG_PATTERN.lastIndex = afterFence
  INLINE_FENCE_TAG_PATTERN.exec(text)
  const inlineStart = INLINE_FENCE_TAG_PATTERN.lastIndex
  if (['{', '[', '<'].includes(text[inlineStart] ?? ''))
  {
    return parseFencedBody(text, blockStart, inlineStart, char, fenceLen)
  }
  FENCE_INFO_PATTERN.lastIndex = afterFence
  const end =
    char === '~'
      ? text.indexOf('\n', afterFence) + 1
      : FENCE_INFO_PATTERN.exec(text) && FENCE_INFO_PATTERN.lastIndex
  return end ? parseFencedBody(text, blockStart, end, char, fenceLen) : null
}

function parseFencedBody(
  text: string,
  blockStart: number,
  bodyStart: number,
  char: string,
  fenceLen: number
): FencedValues | null
{
  let cursor = bodyStart
  const values: unknown[] = []
  const starts: number[] = []
  let tagged = false

  while (true)
  {
    SEPARATOR_PATTERN.lastIndex = cursor
    const sep = SEPARATOR_PATTERN.exec(text)?.[0] ?? ''
    cursor += sep.length
    tagged ||= WRAPPER_TOKEN_PROBE.test(sep)

    const valueStart = cursor
    const { end, closed } = jsonEnd(text, valueStart)
    const value = closed ? tryParseJson(text.slice(valueStart, end)) : undefined
    if (value === undefined) break

    values.push(value)
    starts.push(values.length === 1 ? blockStart : valueStart)
    cursor = end
  }

  if (values.length === 0) return null

  let closeLen = 0
  while (text[cursor + closeLen] === char) closeLen++
  if (closeLen < fenceLen) return null

  const afterClose = cursor + closeLen
  const tail = CLOSING_FENCE_TAIL_PATTERN.exec(text.slice(afterClose))
  if (!tail) return null

  return {
    start: blockStart,
    end: afterClose + tail[0].length,
    values,
    starts,
    tagged,
  }
}

// find where the object or list at start closes, or how far the search went
function jsonEnd(
  text: string,
  start: number
): { end: number; closed: boolean }
{
  if (text[start] !== '{' && text[start] !== '[')
  {
    return { end: start, closed: false }
  }
  let depth = 0
  let inString = false
  for (let i = start; i < text.length; i++)
  {
    const char = text[i]
    if (inString)
    {
      if (char === '\\') i++
      else if (char === '"') inString = false
    }
    else if (char === '"') inString = true
    else if (char === '{' || char === '[') depth++
    else if ((char === '}' || char === ']') && --depth === 0)
    {
      return { end: i + 1, closed: true }
    }
  }
  return { end: text.length, closed: false }
}

// read a whole run as calls, or null when any part of it is something else
function runCallsWithStart(
  run: JsonRun,
  known: ReadonlySet<string>,
  recognized: ReadonlySet<string>
): { calls: OllamaToolCall[]; start: number } | null
{
  if (run.tagged)
  {
    const calls = normalizeCalls(run.values, known)
    return calls ? { calls, start: run.start } : null
  }
  if (isNameList(run.values)) return null

  // plain data may stand right before the first call, but a denied/call-shaped
  // entry must never be skipped to partially execute a later allowed call
  const first = run.values.findIndex(
    (value) => holdsCall(value, recognized) || isCallShaped(value)
  )
  if (first === -1) return null
  const calls = normalizeCalls(run.values.slice(first), known)
  return calls ? { calls, start: run.starts[first] ?? run.start } : null
}

// true for an unmistakable tool-call payload even when its tool name is denied
function isCallShaped(value: unknown): boolean
{
  if (Array.isArray(value))
  {
    return value.length > 0 && value.some(isCallShaped)
  }
  if (!isPlainObject(value) || isToolDefinition(value)) return false
  if (Array.isArray(value.tool_calls))
  {
    return value.tool_calls.some(isCallShaped)
  }
  const wrapped = isPlainObject(value.function) ? value.function : undefined
  const shape = wrapped ?? value
  if (typeof shape.name !== 'string' || !shape.name.trim()) return false
  const hasArgsKey = 'arguments' in shape || 'parameters' in shape
  if (!hasArgsKey) return false
  if (coerceArguments(shape.arguments ?? shape.parameters) === null)
  {
    return false
  }
  const allowedKeys = wrapped ? WRAPPED_CALL_KEYS : DIRECT_CALL_KEYS
  return Object.keys(value).every((key) => allowedKeys.has(key))
}

// a list of bare names is a list of tools, not of calls
function isNameList(values: readonly unknown[]): boolean
{
  const listed = values.length > 1 || Array.isArray(values[0])
  return listed && values.flat().every(isBareName)
}

function isBareName(value: unknown): boolean
{
  return isPlainObject(value) && Object.keys(value).join() === 'name'
}

// a tool definition describes its parameters instead of filling them in
function isToolDefinition(value: Record<string, unknown>): boolean
{
  if ('arguments' in value) return false
  const schema = value.parameters ?? value.input_schema ?? value.inputSchema
  if (!isPlainObject(schema))
  {
    return Object.keys(value).sort().join() === 'description,name'
  }
  return (
    'description' in value ||
    isPlainObject(schema.properties) ||
    schema.type === 'object'
  )
}

// find an object that names a known tool the way a call does, valid or not
function holdsCall(value: unknown, known: ReadonlySet<string>): boolean
{
  if (Array.isArray(value))
  {
    return !value.every(isBareName) && value.some((v) => holdsCall(v, known))
  }
  if (!isPlainObject(value) || isToolDefinition(value)) return false

  // an explicit call list may hold bare names, unlike a plain list
  if (Array.isArray(value.tool_calls))
  {
    return value.tool_calls.some((entry) => holdsCall(entry, known))
  }

  const names = (tool: unknown): boolean =>
    typeof tool === 'string' && known.has(normalizeToolName(tool))
  const hasArgs = ['arguments', 'parameters', 'args', 'input'].some(
    (key) => key in value
  )
  if (names(value.name)) return true
  if (hasArgs && (names(value.tool) || names(value.function))) return true
  return Object.values(value).some((entry) => holdsCall(entry, known))
}

// accept the common tool-call shapes; null when any entry is not a call
function normalizeCalls(
  value: unknown,
  known: ReadonlySet<string>
): OllamaToolCall[] | null
{
  if (Array.isArray(value))
  {
    const calls: OllamaToolCall[] = []
    for (const entry of value)
    {
      const found = normalizeCalls(entry, known)
      if (!found) return null
      calls.push(...found)
    }
    return calls.length > 0 ? calls : null
  }

  if (!isPlainObject(value)) return null

  if (Array.isArray(value.tool_calls))
  {
    return normalizeCalls(value.tool_calls, known)
  }

  const shape = isPlainObject(value.function) ? value.function : value
  const name = shape.name
  if (typeof name !== 'string' || !known.has(normalizeToolName(name)))
  {
    return null
  }
  if (isToolDefinition(shape)) return null

  // a bare {"name"} object is an argument-free call; otherwise require an
  // object arguments key so prose JSON is not mistaken for a call
  const hasArgsKey = 'arguments' in shape || 'parameters' in shape
  if (!hasArgsKey && !isBareName(shape)) return null
  const args = hasArgsKey
    ? coerceArguments(shape.arguments ?? shape.parameters)
    : {}
  if (args === null) return null

  return [{ type: 'function', function: { name, arguments: args } }]
}

// require arguments as an object or an encoded JSON object
function coerceArguments(value: unknown): Record<string, unknown> | null
{
  if (isPlainObject(value)) return value

  if (typeof value === 'string')
  {
    const parsed = tryParseJson(value)
    if (isPlainObject(parsed)) return parsed
  }

  return null
}
