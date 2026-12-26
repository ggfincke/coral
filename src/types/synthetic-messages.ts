// src/types/synthetic-messages.ts
// tell user-role messages Coral wrote from prompts the user typed

import type { OllamaMessage } from './inference.js'

export type SyntheticKind = NonNullable<OllamaMessage['syntheticKind']>

export const FROZEN_SUMMARY_MARKER = '[Conversation handoff'

// * saved sessions from before syntheticKind are recognized by these exact
// headers, so a new wording must keep matching the old one
export const HANDOFF_HEADER = `${FROZEN_SUMMARY_MARKER} — you are continuing a prior session. Use this context to inform your work, but do not respond to it directly.]\n\n`
export const TURN_SUMMARY_HEADER =
  '[Earlier steps of this turn were compacted to fit the context window. Continue the request above from this record of them.]\n\n'

// transcript text for a turn summary; the model-facing text stays hidden
export const TURN_SUMMARY_DISPLAY = 'Earlier steps of this turn were compacted'

// kind of one generated message, or undefined for a typed prompt. an untagged
// handoff also needs its place in history, which findSyntheticMessages checks
export function syntheticKindOf(
  message: OllamaMessage
): SyntheticKind | undefined
{
  if (message.role !== 'user') return undefined
  if (message.syntheticKind) return message.syntheticKind
  if (
    message.displayContent === undefined &&
    message.content.startsWith(HANDOFF_HEADER)
  )
    return 'handoff'
  if (
    message.displayContent === TURN_SUMMARY_DISPLAY &&
    message.content.startsWith(TURN_SUMMARY_HEADER)
  )
    return 'summary'
  return undefined
}

// generated messages by index. an untagged handoff counts only in the leading
// run, where compaction puts it; untagged retries are not recognized
export function findSyntheticMessages(
  messages: readonly OllamaMessage[]
): Map<number, SyntheticKind>
{
  const found = new Map<number, SyntheticKind>()
  let leading = true
  for (const [index, message] of messages.entries())
  {
    if (message.role === 'system') continue
    const kind = syntheticKindOf(message)
    if (kind !== 'handoff') leading = false
    if (kind && (message.syntheticKind || kind !== 'handoff' || leading))
    {
      found.set(index, kind)
    }
  }
  return found
}
