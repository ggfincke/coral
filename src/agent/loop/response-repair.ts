// src/agent/loop/response-repair.ts
// recover text-emitted tool calls and stalled turns

import type { OllamaToolCall } from '../../types/inference.js'
import { tryParseJson } from '../../utils/json.js'
import { isPlainObject } from '../../utils/guards.js'
import { normalizeToolName } from '../../utils/tool-name.js'

// inject when a turn ends without a tool call, content, or thinking
export const STALL_NUDGE_MESSAGE =
  'Your last turn was empty. Call a tool to make progress, or give your final answer as plain text.'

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

// where a run of JSON values can begin: an opening token, an object or a list
const RUN_START_PATTERN = /<\|?tool_call\|?>|\{(?=\s*["}])|\[(?=\s*[[{])/gi

// what may stand between two calls: space, template tokens & code fences
const SEPARATOR_PATTERN = /(?:\s|<\|?\/?tool_call\|?>|```[\w-]*)+/iy

// a code fence, w/ or w/o a language tag, that ends the text
const TRAILING_FENCE_PATTERN = /```[\w-]*\s*$/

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
  // start offset of each value in the original text
  starts: number[]
  // characters read after the run in search of one more value
  failedChars: number
  // a template token stands around or between the values
  tagged: boolean
}

// detect likely tool-call content without treating ordinary prose as a call
export function looksLikeAttemptedToolCall(
  content: string,
  toolNames: readonly string[]
): boolean
{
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
  toolNames: readonly string[]
): OllamaToolCall[] | null
{
  return findTrailingToolCalls(content, toolNames)?.calls ?? null
}

// remove a trailing text tool call that parseToolCallsFromContent recovered,
// keeping any prose or findings written ahead of it
export function stripTrailingToolCallsFromContent(
  content: string,
  toolNames: readonly string[]
): string
{
  const found = findTrailingToolCalls(content, toolNames)
  if (!found) return content
  // also drop an opening code fence that belonged only to the call block
  return content
    .slice(0, found.start)
    .replace(/(?:^|\n)```[\w-]*[ \t]*\n?\s*$/, '')
    .trimEnd()
}

function findTrailingToolCalls(
  content: string,
  toolNames: readonly string[]
): { calls: OllamaToolCall[]; start: number } | null
{
  const known = knownNames(toolNames)
  const run = readJsonRuns(content).at(-1)
  if (!run || run.end < content.length) return null

  const found = runCallsWithStart(run, known)
  // an earlier call w/ text after it may be an example or a real one
  if (!found || attemptsCall(content.slice(0, run.start), known)) return null
  return found
}

function knownNames(toolNames: readonly string[]): ReadonlySet<string>
{
  return new Set(toolNames.map(normalizeToolName))
}

// a fenced block w/ prose on both sides shows a call instead of making it
function isQuotedExample(content: string, run: JsonRun): boolean
{
  if (run.end === content.length) return false
  const before = content.slice(0, run.start).trimEnd()
  const lastLine = before.lastIndexOf('\n') + 1
  const fence = TRAILING_FENCE_PATTERN.exec(before.slice(lastLine))
  return (
    fence !== null &&
    before.slice(0, lastLine + fence.index).trim() !== '' &&
    TRAILING_FENCE_PATTERN.test(content.slice(run.start, run.end))
  )
}

// find a call in the text, whether its JSON is valid or broken
function attemptsCall(text: string, known: ReadonlySet<string>): boolean
{
  let rest = ''
  let from = 0
  for (const run of readJsonRuns(text))
  {
    if (run.tagged) return true
    if (
      !isNameList(run.values) &&
      run.values.some((v) => holdsCall(v, known))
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
  }
  while (true)
  {
    SEPARATOR_PATTERN.lastIndex = run.end
    const separator = SEPARATOR_PATTERN.exec(text)?.[0] ?? ''
    run.end += separator.length
    run.tagged ||= WRAPPER_TOKEN_PROBE.test(separator)

    const valueStart = run.end
    const { end, closed } = jsonEnd(text, valueStart)
    const value = closed ? tryParseJson(text.slice(valueStart, end)) : undefined
    if (value === undefined)
    {
      run.failedChars = end - valueStart
      return run
    }
    run.values.push(value)
    run.starts.push(valueStart)
    run.end = end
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
  known: ReadonlySet<string>
): { calls: OllamaToolCall[]; start: number } | null
{
  if (run.tagged)
  {
    const calls = normalizeCalls(run.values, known)
    return calls ? { calls, start: run.start } : null
  }
  if (isNameList(run.values)) return null

  // plain data may stand right before the first call
  const first = run.values.findIndex((value) => holdsCall(value, known))
  if (first === -1) return null
  const calls = normalizeCalls(run.values.slice(first), known)
  return calls ? { calls, start: run.starts[first] ?? run.start } : null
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
