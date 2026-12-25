// src/tui/run/message-queue.ts
// pure FIFO queue for prompts typed while a run is active

import { ellipsize } from '../../utils/ellipsize.js'

export interface QueuedMessage
{
  readonly id: number
  readonly text: string
}

export interface MessageQueueState
{
  readonly entries: readonly QueuedMessage[]
  readonly nextId: number
  readonly paused: boolean
  // set by /queue pause, so it holds the next message of an empty queue too
  readonly pausedByUser: boolean
}

// bound the visible backlog; each entry still carries full text
export const MAX_QUEUED_MESSAGES = 10
const MAX_QUEUE_LINE_CHARS = 120

export function emptyMessageQueue(): MessageQueueState
{
  return { entries: [], nextId: 1, paused: false, pausedByUser: false }
}

// a pause Coral set after an interrupt ends w/ the last message it held, or the
// next follow-up would wait behind it
function withEntries(
  state: MessageQueueState,
  entries: readonly QueuedMessage[],
  paused = state.paused
): MessageQueueState
{
  return {
    ...state,
    entries,
    paused: state.pausedByUser || (paused && entries.length > 0),
  }
}

// hold what is waiting after an interrupt or a failure
export function holdWaitingMessages(
  state: MessageQueueState
): MessageQueueState
{
  return withEntries(state, state.entries, true)
}

export function pauseMessageQueue(state: MessageQueueState): MessageQueueState
{
  return { ...state, paused: true, pausedByUser: true }
}

export function resumeMessageQueue(
  state: MessageQueueState
): MessageQueueState
{
  return { ...state, paused: false, pausedByUser: false }
}

export function clearQueuedMessages(
  state: MessageQueueState
): MessageQueueState
{
  return withEntries(state, [])
}

export function enqueueMessage(
  state: MessageQueueState,
  rawText: string
): MessageQueueState
{
  const text = rawText.trim()
  if (!text) return state
  if (state.entries.length >= MAX_QUEUED_MESSAGES) return state

  return {
    ...state,
    entries: [...state.entries, { id: state.nextId, text }],
    nextId: state.nextId + 1,
  }
}

export function removeQueuedMessage(
  state: MessageQueueState,
  id: number
): MessageQueueState
{
  return withEntries(
    state,
    state.entries.filter((entry) => entry.id !== id)
  )
}

export function editQueuedMessage(
  state: MessageQueueState,
  id: number,
  rawText: string
): MessageQueueState
{
  const text = rawText.trim()
  if (!text) return removeQueuedMessage(state, id)

  return {
    ...state,
    entries: state.entries.map((entry) =>
      entry.id === id ? { ...entry, text } : entry
    ),
  }
}

export interface DequeuedMessage
{
  readonly state: MessageQueueState
  readonly message: QueuedMessage
}

// pop the oldest entry for autosend; null when nothing is waiting
export function dequeueOldestMessage(
  state: MessageQueueState
): DequeuedMessage | null
{
  if (state.paused) return null
  const oldest = state.entries[0]
  if (!oldest) return null

  return {
    state: {
      ...state,
      entries: state.entries.slice(1),
    },
    message: oldest,
  }
}

// take the newest entry back into the composer for editing
export function promoteNewestForEdit(
  state: MessageQueueState
): DequeuedMessage | null
{
  const newest = state.entries[state.entries.length - 1]
  if (!newest) return null

  return {
    state: withEntries(state, state.entries.slice(0, -1), true),
    message: newest,
  }
}

// single-line preview rows for the composer area
export function formatQueueLines(entries: readonly QueuedMessage[]): string[]
{
  return entries.map((entry) =>
  {
    const flat = entry.text.replace(/\s+/g, ' ')
    return `queued #${entry.id}: ${ellipsize(flat, MAX_QUEUE_LINE_CHARS)}`
  })
}
