// src/agent/loop/doom-loop.ts
// repeated tool-call and error detection

import { createHash } from 'node:crypto'
import type { OllamaMessage } from '../../types/inference.js'
import { excerpt } from '../../utils/ellipsize.js'
import { estimateUtf8Tokens } from '../../utils/limits.js'
import { isPruneMarker } from '../state/compaction.js'

// repeated observations required before a trip fires
const DEFAULT_DOOM_LOOP_THRESHOLD = 3
// recent calls considered for repeat detection
const DEFAULT_DOOM_LOOP_WINDOW = 12

// repeats of results that left the context get this many times the threshold
// over this many times the window: the same density, so a loop still ends
const HIDDEN_REPEAT_FACTOR = 2

// bound echoed arguments without changing the full invocation sent to tools
export const MAX_STORED_TOOL_ARGUMENT_TOKENS = 2_048

// stored tool errors from refused/denied calls; counted separately from normal
// results so an unpruned refusal cannot mask a pruned prior read
const DENIED_POLICY_RESULT =
  /^Error: Tool [^\n]+ is denied by permission policy$/
const REJECTED_BY_USER_RESULT = 'Error: Tool call rejected by user'
// shared message for non-interactive runs where no user can approve a call
export const NON_INTERACTIVE_APPROVAL_ERROR =
  'Tool call requires approval, which is unavailable in non-interactive mode'
const NON_INTERACTIVE_APPROVAL_RESULT = `Error: ${NON_INTERACTIVE_APPROVAL_ERROR}`
const INTERRUPTED_RESULT = 'Error: Tool call interrupted'
const APPROVAL_FAILED_PREFIX = 'Error: Tool approval failed for '

// stub large tool arguments the same way history stores them so noteCompaction
// matches recorded calls against stored calls
export function storedToolArguments(
  args: Record<string, unknown>
): Record<string, unknown>
{
  const serialized = JSON.stringify(args)
  if (
    estimateUtf8Tokens(serialized).tokens <= MAX_STORED_TOOL_ARGUMENT_TOKENS
  )
  {
    return args
  }
  return {
    _coral_notice:
      'tool arguments omitted from history after execution to fit context',
    keys: Object.keys(args),
  }
}

// a failure that gives only its exit status, as bash (maybe w/ its note on a
// background process) and as a background task word it; it names no cause, so
// different calls may share it by chance
const SILENT_FAILURE =
  /^(?:\[exit code \d+\](?:\n\[a background process is still running;[^\]]*\])?|Command failed\nCommand exited with status \w+\.)$/

export interface DoomLoopConfig
{
  threshold: number
  window: number
}

const DEFAULT_DOOM_LOOP_CONFIG: DoomLoopConfig = {
  threshold: DEFAULT_DOOM_LOOP_THRESHOLD,
  window: DEFAULT_DOOM_LOOP_WINDOW,
}

// reason the loop tripped
export interface DoomLoopTrip
{
  kind: 'repeat-call' | 'repeat-error'
  // tool name for repeat-call or error excerpt for repeat-error
  detail: string
  count: number
}

// extra outcome context that separates progress from a stuck loop
export interface DoomLoopRecordOptions
{
  // true when the call changed workspace or git state
  mutated?: boolean
  // tool stdout/body; disambiguates generic errors like '[exit code 1]'
  output?: string
  // true when the call was refused, by policy or by the user, & never ran
  denied?: boolean
}

interface CallRecord
{
  signature: string
  // matches how the call is stored in history when large args are stubbed
  historySignature: string
  error: string
  // compaction removed this call's result, so repeating it is not a loop
  hidden: boolean
  // invalidated by a later workspace mutation or an error -> success recovery
  stale: boolean
  // refused by policy or user; matched only against denied results in history
  denied: boolean
}

// * Track recent tool calls and flag a stuck loop
export class DoomLoopDetector
{
  private records: CallRecord[] = []
  private readonly threshold: number
  private readonly window: number

  constructor(config: DoomLoopConfig = DEFAULT_DOOM_LOOP_CONFIG)
  {
    this.threshold = config.threshold
    this.window = config.window
  }

  // record a call and return a trip when the recent window repeats it
  record(
    toolName: string,
    args: Record<string, unknown>,
    error?: string,
    options?: DoomLoopRecordOptions
  ): DoomLoopTrip | null
  {
    const signature = callSignature(toolName, args)
    const errorText = error?.trim() ?? ''
    const outputText = options?.output?.trim() ?? ''
    // a refusal or a silent failure says nothing about the next call, so only
    // the same call can repeat it
    const errorKey =
      options?.denied || isSilentFailure(errorText, outputText)
        ? `${errorText}\0${signature}`
        : errorIdentity(errorText, outputText)
    const mutated = options?.mutated === true && !errorText

    // a change is progress the first time, so earlier calls may repeat after
    // it. making it again is not, or two edits undoing each other never stop
    const repeated = this.records
      .slice(-this.window)
      .some((record) => record.signature === signature && !record.error)
    if (mutated && !repeated)
    {
      for (const record of this.records) record.stale = true
    }

    if (!errorText)
    {
      // succeeding after earlier failures of the same call is progress
      for (const record of this.records)
      {
        if (record.signature === signature && record.error) record.stale = true
      }
    }

    this.records.push({
      signature,
      historySignature: callSignature(toolName, storedToolArguments(args)),
      error: errorKey,
      hidden: false,
      stale: false,
      denied: options?.denied === true,
    })
    if (this.records.length > this.window * HIDDEN_REPEAT_FACTOR)
    {
      this.records.shift()
    }
    const recent = this.records.slice(-this.window)

    const sameCalls = this.records.filter(
      (r) => r.signature === signature && !r.stale
    )
    const seen = recent.filter(
      (r) => r.signature === signature && !r.hidden && !r.stale
    ).length
    if (
      seen >= this.threshold ||
      sameCalls.length >= this.threshold * HIDDEN_REPEAT_FACTOR
    )
    {
      // report the streak that tripped, not older calls outside its window
      const count =
        seen >= this.threshold
          ? recent.filter((r) => r.signature === signature && !r.stale).length
          : sameCalls.length
      return { kind: 'repeat-call', detail: toolName, count }
    }

    if (errorText)
    {
      const sameError = recent.filter(
        (r) => r.error === errorKey && !r.stale
      ).length
      if (sameError >= this.threshold)
      {
        return {
          kind: 'repeat-error',
          detail: excerpt(errorText, 80),
          count: sameError,
        }
      }
    }

    return null
  }

  // after history was compacted, hide the calls whose results the model can no
  // longer read; the newest calls own whatever results remain
  noteCompaction(messages: readonly OllamaMessage[]): void
  {
    const { normal, denied } = visibleResultCounts(messages)
    for (const record of this.records.toReversed())
    {
      const bucket = record.denied ? denied : normal
      const left = bucket.get(record.historySignature) ?? 0
      if (left > 0) bucket.set(record.historySignature, left - 1)
      else record.hidden = true
    }
  }

  // require a fresh streak after the user chooses to continue
  reset(): void
  {
    this.records = []
  }
}

function callSignature(name: string, args: Record<string, unknown>): string
{
  return `${name}:${stableStringify(args)}`
}

function isSilentFailure(errorText: string, outputText: string): boolean
{
  return SILENT_FAILURE.test(
    outputText ? `${errorText}\n${outputText}` : errorText
  )
}

// hash non-empty tool output into error keys so distinct stdout failures
// sharing a generic exit-code error do not collapse into one streak
function errorIdentity(errorText: string, outputText: string): string
{
  if (!errorText) return ''
  if (!outputText) return errorText
  const digest = createHash('sha256').update(outputText).digest('hex')
  return `${errorText}\0${digest}`
}

function isDeniedResult(content: string): boolean
{
  return (
    content === REJECTED_BY_USER_RESULT ||
    content.startsWith(`${REJECTED_BY_USER_RESULT}: "`) ||
    content === NON_INTERACTIVE_APPROVAL_RESULT ||
    content.startsWith(`${NON_INTERACTIVE_APPROVAL_RESULT}: "`) ||
    DENIED_POLICY_RESULT.test(content)
  )
}

function isUntrackedResult(content: string): boolean
{
  return (
    content === INTERRUPTED_RESULT || content.startsWith(APPROVAL_FAILED_PREFIX)
  )
}

// count each call in history whose result is still there in full, keeping
// denied/rejected results apart from normal ones & skipping untracked errors
function visibleResultCounts(messages: readonly OllamaMessage[]): {
  normal: Map<string, number>
  denied: Map<string, number>
}
{
  const normal = new Map<string, number>()
  const denied = new Map<string, number>()
  let pending: string[] = []
  for (const message of messages)
  {
    if (message.role !== 'tool')
    {
      pending = (message.tool_calls ?? []).map((call) =>
        callSignature(call.function.name, call.function.arguments)
      )
      continue
    }
    const signature = pending.shift()
    if (signature === undefined) continue
    if (isPruneMarker(message.content)) continue
    if (isUntrackedResult(message.content)) continue
    const target = isDeniedResult(message.content) ? denied : normal
    target.set(signature, (target.get(signature) ?? 0) + 1)
  }
  return { normal, denied }
}

// format a trip for the pause prompt
export function describeDoomLoop(trip: DoomLoopTrip): string
{
  if (trip.kind === 'repeat-call')
  {
    return `Coral called ${trip.detail} with identical arguments ${trip.count} times.`
  }
  return `Coral hit the same error ${trip.count} times: ${trip.detail}`
}

// serialize arguments with sorted keys so object order does not change signatures
function stableStringify(value: unknown): string
{
  if (value === null || typeof value !== 'object')
  {
    return JSON.stringify(value) ?? 'null'
  }
  if (Array.isArray(value))
  {
    return `[${value.map(stableStringify).join(',')}]`
  }
  const obj = value as Record<string, unknown>
  const entries = Object.keys(obj)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stableStringify(obj[key])}`)
  return `{${entries.join(',')}}`
}
