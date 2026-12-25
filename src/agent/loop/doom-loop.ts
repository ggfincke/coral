// src/agent/loop/doom-loop.ts
// repeated tool-call and error detection

import { createHash } from 'node:crypto'
import type { OllamaMessage } from '../../types/inference.js'
import { excerpt } from '../../utils/ellipsize.js'

// repeated observations required before a trip fires
const DEFAULT_DOOM_LOOP_THRESHOLD = 3
// recent calls considered for repeat detection
const DEFAULT_DOOM_LOOP_WINDOW = 12

// repeats of results that left the context get this many times the threshold
// over this many times the window: the same density, so a loop still ends
const HIDDEN_REPEAT_FACTOR = 2

// opens the marker that replaces a pruned tool result in state/compaction.ts
const PRUNED_RESULT_PREFIX = '[tool result pruned'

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
  error: string
  // compaction removed this call's result, so repeating it is not a loop
  hidden: boolean
  // invalidated by a later workspace mutation or an error -> success recovery
  stale: boolean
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

    if (mutated)
    {
      // workspace mutations supersede prior calls w/ other signatures, while
      // repeating the exact same mutating call still counts
      for (const record of this.records)
      {
        if (record.signature !== signature) record.stale = true
      }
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
      error: errorKey,
      hidden: false,
      stale: false,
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
    const visible = visibleResultCounts(messages)
    for (const record of this.records.toReversed())
    {
      const left = visible.get(record.signature) ?? 0
      if (left > 0) visible.set(record.signature, left - 1)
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

// count each call in history whose result is still there in full
function visibleResultCounts(
  messages: readonly OllamaMessage[]
): Map<string, number>
{
  const counts = new Map<string, number>()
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
    if (message.content.startsWith(PRUNED_RESULT_PREFIX)) continue
    counts.set(signature, (counts.get(signature) ?? 0) + 1)
  }
  return counts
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
