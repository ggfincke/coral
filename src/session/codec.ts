// src/session/codec.ts
// persisted session schema validation and transformation

import {
  isAttachmentSkipReason,
  MAX_ATTACHMENT_OMITTED_OVER_BUDGET,
  MAX_ATTACHMENT_REPORT_ITEMS,
  MAX_ATTACHMENT_REPORT_PATH_CHARS,
} from '../types/attachments.js'
import { validReplyPhases, type OllamaMessage } from '../types/inference.js'
import type { SessionCostSnapshot } from '../types/session-cost.js'
import type { SyntheticKind } from '../types/synthetic-messages.js'
import { isTodoStatus, type TodoItem } from '../types/todo.js'
import { isPlainObject } from '../utils/guards.js'
import {
  hydrateUndoState,
  serializeUndoStateWithReport,
  UNDO_CAP_DROPPED_NOTICE,
  type PersistedUndoTurn,
} from './undo-state.js'
import {
  isValidSessionId,
  type SessionData,
  type SessionMeta,
} from './types.js'

const SESSION_FORMAT_VERSION = 1
const MESSAGE_ROLES = new Set(['system', 'user', 'assistant', 'tool'])
const SYNTHETIC_KINDS: ReadonlySet<unknown> = new Set<SyntheticKind>([
  'handoff',
  'summary',
  'retry',
])

interface SessionFileData
{
  meta: SessionMeta
  messages: OllamaMessage[]
  sessionCost?: SessionCostSnapshot
  todos?: TodoItem[]
  undo?: PersistedUndoTurn[]
  redo?: PersistedUndoTurn[]
}

function isNonNegativeInteger(value: unknown): boolean
{
  return Number.isInteger(value) && Number(value) >= 0
}

function isToolCall(value: unknown): boolean
{
  if (!isPlainObject(value)) return false
  if (value.id !== undefined && typeof value.id !== 'string') return false
  if (value.type !== undefined && value.type !== 'function') return false

  const fn = value.function
  if (!isPlainObject(fn)) return false
  if (fn.index !== undefined && !Number.isInteger(fn.index)) return false
  if (typeof fn.name !== 'string') return false
  return isPlainObject(fn.arguments)
}

function isAttachmentReport(value: unknown): boolean
{
  if (!isPlainObject(value)) return false
  if (
    !Array.isArray(value.attached) ||
    !value.attached.every(
      (entry) =>
        isPlainObject(entry) &&
        typeof entry.path === 'string' &&
        entry.path.length > 0 &&
        entry.path.length <= MAX_ATTACHMENT_REPORT_PATH_CHARS &&
        typeof entry.truncated === 'boolean'
    )
  )
  {
    return false
  }
  if (
    !Array.isArray(value.skipped) ||
    !value.skipped.every(
      (entry) =>
        isPlainObject(entry) &&
        typeof entry.path === 'string' &&
        entry.path.length > 0 &&
        entry.path.length <= MAX_ATTACHMENT_REPORT_PATH_CHARS &&
        isAttachmentSkipReason(entry.reason)
    )
  )
  {
    return false
  }
  if (
    value.attached.length + value.skipped.length >
    MAX_ATTACHMENT_REPORT_ITEMS
  )
  {
    return false
  }
  return (
    value.omittedOverBudget === undefined ||
    (Number.isSafeInteger(value.omittedOverBudget) &&
      Number(value.omittedOverBudget) >= 0 &&
      Number(value.omittedOverBudget) <= MAX_ATTACHMENT_OMITTED_OVER_BUDGET)
  )
}

// drop optional metadata this build cannot read instead of the whole session
function withReadableMetadata(message: OllamaMessage): OllamaMessage
{
  const { syntheticKind, providerState } = message
  const phases: unknown = providerState?.phases
  const kindOk =
    syntheticKind === undefined || SYNTHETIC_KINDS.has(syntheticKind)
  const phasesOk = phases === undefined || validReplyPhases(message)
  if (kindOk && phasesOk) return message

  const cleaned = { ...message }
  if (!kindOk) delete cleaned.syntheticKind
  if (!phasesOk && providerState)
  {
    cleaned.providerState = { ...providerState }
    delete cleaned.providerState.phases
  }
  return cleaned
}

// replay items stay opaque; only the routing envelope is validated
function isProviderState(value: unknown): boolean
{
  return (
    isPlainObject(value) &&
    typeof value.provider === 'string' &&
    typeof value.model === 'string' &&
    Array.isArray(value.items)
  )
}

function isOllamaMessage(value: unknown): value is OllamaMessage
{
  if (!isPlainObject(value)) return false
  if (typeof value.role !== 'string' || !MESSAGE_ROLES.has(value.role))
  {
    return false
  }
  if (typeof value.content !== 'string') return false
  if (
    value.displayContent !== undefined &&
    typeof value.displayContent !== 'string'
  )
  {
    return false
  }
  if (
    value.attachmentReport !== undefined &&
    !isAttachmentReport(value.attachmentReport)
  )
  {
    return false
  }
  if (value.thinking !== undefined && typeof value.thinking !== 'string')
  {
    return false
  }
  if (value.gitContext !== undefined && typeof value.gitContext !== 'string')
  {
    return false
  }
  if (value.tool_name !== undefined && typeof value.tool_name !== 'string')
  {
    return false
  }
  if (
    value.tool_calls !== undefined &&
    (!Array.isArray(value.tool_calls) || !value.tool_calls.every(isToolCall))
  )
  {
    return false
  }
  if (
    value.providerState !== undefined &&
    !isProviderState(value.providerState)
  )
  {
    return false
  }

  return true
}

function isTodoItem(value: unknown): value is TodoItem
{
  if (!isPlainObject(value)) return false
  if (typeof value.content !== 'string' || !value.content.trim()) return false
  return typeof value.status === 'string' && isTodoStatus(value.status)
}

function isUndoFileChange(value: unknown): boolean
{
  if (!isPlainObject(value)) return false
  if (typeof value.path !== 'string' || !value.path) return false
  if (value.before !== null && typeof value.before !== 'string') return false
  return typeof value.after === 'string'
}

function isUndoTodoChange(value: unknown): boolean
{
  if (!isPlainObject(value)) return false
  return (
    Array.isArray(value.before) &&
    value.before.every(isTodoItem) &&
    Array.isArray(value.after) &&
    value.after.every(isTodoItem)
  )
}

function isPersistedUndoTurn(value: unknown): value is PersistedUndoTurn
{
  if (!isPlainObject(value)) return false
  if (!isNonNegativeInteger(value.startIndex)) return false
  if (!isNonNegativeInteger(value.endIndex)) return false
  if (Number(value.endIndex) < Number(value.startIndex)) return false
  if (typeof value.userMessage !== 'string') return false
  if (value.messages !== undefined)
  {
    if (
      !Array.isArray(value.messages) ||
      !value.messages.every(isOllamaMessage)
    )
    {
      return false
    }
  }
  if (!Array.isArray(value.changes) || !value.changes.every(isUndoFileChange))
  {
    return false
  }
  return value.todoChange === undefined || isUndoTodoChange(value.todoChange)
}

function isSessionMeta(value: unknown): value is SessionMeta
{
  if (!isPlainObject(value)) return false
  if (typeof value.id !== 'string' || !isValidSessionId(value.id)) return false
  if (typeof value.model !== 'string') return false
  if (typeof value.cwd !== 'string') return false
  if (typeof value.createdAt !== 'string') return false
  if (typeof value.updatedAt !== 'string') return false
  if (typeof value.title !== 'string') return false
  if (!isNonNegativeInteger(value.messageCount)) return false
  if (
    value.compactionCount !== undefined &&
    !isNonNegativeInteger(value.compactionCount)
  )
  {
    return false
  }
  if (
    value.lastCompactedAt !== undefined &&
    typeof value.lastCompactedAt !== 'string'
  )
  {
    return false
  }

  return true
}

function isSessionCost(value: unknown): boolean
{
  if (
    !isPlainObject(value) ||
    value.version !== 1 ||
    value.currency !== 'USD' ||
    typeof value.trackingStartedAt !== 'string' ||
    !Number.isFinite(Date.parse(value.trackingStartedAt)) ||
    typeof value.historicalUsageUnknown !== 'boolean' ||
    !Array.isArray(value.entries)
  )
    return false
  const keys = new Set<string>()
  return value.entries.every((entry: unknown) =>
  {
    if (
      !isPlainObject(entry) ||
      typeof entry.model !== 'string' ||
      !/^(anthropic|google|openai)\/.+/.test(entry.model) ||
      typeof entry.serviceTier !== 'string' ||
      typeof entry.usd !== 'number' ||
      !Number.isFinite(entry.usd) ||
      entry.usd < 0 ||
      !isPlainObject(entry.tokens)
    )
      return false
    for (const field of [
      'requests',
      'unpricedRequests',
      'missingUsageRequests',
    ])
    {
      if (!Number.isSafeInteger(entry[field]) || Number(entry[field]) < 0)
        return false
    }
    if (
      Number(entry.unpricedRequests) +
        Number(entry.missingUsageRequests) +
        Number(entry.partialRequests ?? 0) >
      Number(entry.requests)
    )
      return false
    // absent in sessions saved before partial replies were counted
    if (
      entry.partialRequests !== undefined &&
      (!Number.isSafeInteger(entry.partialRequests) ||
        Number(entry.partialRequests) < 0 ||
        Number(entry.partialRequests) > Number(entry.requests))
    )
      return false
    for (const field of [
      'inputTokens',
      'cacheReadTokens',
      'cacheWriteShortTokens',
      'cacheWriteLongTokens',
      'outputTokens',
    ])
    {
      if (
        !Number.isSafeInteger(entry.tokens[field]) ||
        Number(entry.tokens[field]) < 0
      )
        return false
    }
    const key = JSON.stringify([entry.model, entry.serviceTier])
    if (keys.has(key)) return false
    keys.add(key)
    return true
  })
}

function isSessionFileData(value: unknown): value is SessionFileData
{
  if (!isPlainObject(value)) return false
  // no Coral writes a version yet; one from a newer build marks a format that
  // this one would trim on its next save
  if (value.version !== undefined && value.version !== SESSION_FORMAT_VERSION)
    return false
  if (!isSessionMeta(value.meta)) return false
  if (value.sessionCost !== undefined && !isSessionCost(value.sessionCost))
    return false
  if (
    !Array.isArray(value.messages) ||
    !value.messages.every(isOllamaMessage)
  )
  {
    return false
  }
  if (value.todos !== undefined)
  {
    if (!Array.isArray(value.todos) || !value.todos.every(isTodoItem))
    {
      return false
    }
  }
  if (value.undo !== undefined)
  {
    if (!Array.isArray(value.undo) || !value.undo.every(isPersistedUndoTurn))
    {
      return false
    }
  }
  if (value.redo !== undefined)
  {
    if (!Array.isArray(value.redo) || !value.redo.every(isPersistedUndoTurn))
    {
      return false
    }
  }

  return true
}

function readSessionFile(value: unknown): SessionFileData | undefined
{
  if (!isSessionFileData(value)) return undefined
  const readTurn = (turn: PersistedUndoTurn): PersistedUndoTurn =>
    turn.messages
      ? { ...turn, messages: turn.messages.map(withReadableMetadata) }
      : turn
  return {
    ...value,
    messages: value.messages.map(withReadableMetadata),
    undo: value.undo?.map(readTurn),
    redo: value.redo?.map(readTurn),
  }
}

export function decodeSessionData(value: unknown): SessionData | undefined
{
  const file = readSessionFile(value)
  if (!file) return undefined

  const undoState = hydrateUndoState(file.messages, file.undo, file.redo)
  return {
    meta: file.meta,
    messages: file.messages,
    sessionCost: file.sessionCost,
    todos: file.todos,
    undo: file.undo === undefined ? undefined : undoState.undo,
    redo: file.redo === undefined ? undefined : undoState.redo,
  }
}

// validate the complete snapshot without rebuilding undo state for discovery
export function decodeSessionPreview(
  value: unknown
): Pick<SessionData, 'meta' | 'messages'> | undefined
{
  const file = readSessionFile(value)
  return file && { meta: file.meta, messages: file.messages }
}

// picker previews also need undo intervals to hide internal corrective
// prompts; uncloned message slices suffice because previews only read them
export function decodeSessionPreviewWithUndo(
  value: unknown
): Pick<SessionData, 'meta' | 'messages' | 'undo'> | undefined
{
  const file = readSessionFile(value)
  if (!file) return undefined
  const messages = file.messages
  return {
    meta: file.meta,
    messages,
    undo: file.undo?.map((turn) => ({
      ...turn,
      messages: turn.messages ?? messages.slice(turn.startIndex, turn.endIndex),
    })),
  }
}

export interface EncodedSessionSnapshot
{
  data: object
  notices: string[]
}

export function encodeSessionSnapshot(
  session: SessionData
): EncodedSessionSnapshot
{
  const { state: undoState, droppedNewestUndo } = serializeUndoStateWithReport(
    session.messages,
    session.undo ?? [],
    session.redo ?? []
  )
  const file: SessionFileData = {
    meta: session.meta,
    messages: session.messages,
    sessionCost: session.sessionCost,
    todos: session.todos,
    undo: session.undo === undefined ? undefined : undoState.undo,
    redo: session.redo === undefined ? undefined : undoState.redo,
  }
  return {
    data: file,
    notices:
      session.undo !== undefined && droppedNewestUndo
        ? [UNDO_CAP_DROPPED_NOTICE]
        : [],
  }
}

export function encodeSessionData(session: SessionData): object
{
  return encodeSessionSnapshot(session).data
}
