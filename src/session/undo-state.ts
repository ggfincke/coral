// src/session/undo-state.ts
// persisted undo and redo stack shaping

import type { OllamaMessage } from '../types/inference.js'
import {
  cloneMessages,
  cloneUndoTodoChange,
  isUndoTurnAligned,
  MAX_UNDO_TURNS,
  type UndoFileChange,
  type UndoTodoChange,
  type UndoTurn,
} from '../types/undo.js'

// bound the live stack by count and persisted snapshots by bytes
export { MAX_UNDO_TURNS } from '../types/undo.js'
const DEFAULT_PERSISTED_UNDO_BYTE_CAP = 8 * 1024 * 1024
export const UNDO_CAP_DROPPED_NOTICE =
  'This turn is too large to undo after a restart.'

export interface PersistedUndoTurn
{
  startIndex: number
  endIndex: number
  userMessage: string
  messages?: OllamaMessage[]
  changes: UndoFileChange[]
  todoChange?: UndoTodoChange
}

export interface PersistedUndoState
{
  undo: PersistedUndoTurn[]
  redo: PersistedUndoTurn[]
}

export interface SerializedUndoResult
{
  state: PersistedUndoState
  // true when capping emptied a non-empty undo stack, dropping the newest turn
  droppedNewestUndo: boolean
}

export interface HydratedUndoState
{
  undo: UndoTurn[]
  redo: UndoTurn[]
}

interface SerializeOptions
{
  byteCap?: number
}

function cloneChanges(changes: UndoFileChange[]): UndoFileChange[]
{
  return changes.map((change) => ({ ...change }))
}

function serializeTurn(
  turn: UndoTurn,
  includeMessages: boolean
): PersistedUndoTurn
{
  const persisted: PersistedUndoTurn = {
    startIndex: turn.startIndex,
    endIndex: turn.endIndex,
    userMessage: turn.userMessage,
    changes: cloneChanges(turn.changes),
  }

  if (includeMessages) persisted.messages = cloneMessages(turn.messages)
  if (turn.todoChange)
    persisted.todoChange = cloneUndoTodoChange(turn.todoChange)
  return persisted
}

function stateBytes(state: PersistedUndoState): number
{
  return Buffer.byteLength(JSON.stringify(state), 'utf-8')
}

function dropOldestTurn(state: PersistedUndoState): boolean
{
  if (state.undo.length === 0 && state.redo.length === 0) return false
  if (state.redo.length === 0 || state.undo.length >= state.redo.length)
  {
    state.undo.shift()
    return true
  }

  state.redo.shift()
  return true
}

function capState(
  state: PersistedUndoState,
  byteCap: number
): PersistedUndoState
{
  if (!Number.isFinite(byteCap) || byteCap < 0) return state

  while (stateBytes(state) > byteCap)
  {
    if (!dropOldestTurn(state)) break
  }

  return state
}

function sliceNewestTurns(turns: UndoTurn[], maxTurns: number): UndoTurn[]
{
  if (!Number.isFinite(maxTurns) || maxTurns < 0) return turns
  return turns.slice(-maxTurns)
}

export function serializeUndoStateWithReport(
  messages: OllamaMessage[],
  undo: UndoTurn[],
  redo: UndoTurn[],
  options: SerializeOptions = {}
): SerializedUndoResult
{
  const cappedUndo = sliceNewestTurns(undo, MAX_UNDO_TURNS)
  const cappedRedo = sliceNewestTurns(redo, MAX_UNDO_TURNS)

  const state: PersistedUndoState = {
    undo: cappedUndo.map((turn) =>
      serializeTurn(turn, !isUndoTurnAligned(messages, turn))
    ),
    redo: cappedRedo.map((turn) => serializeTurn(turn, true)),
  }

  const hadUndo = state.undo.length > 0
  capState(state, options.byteCap ?? DEFAULT_PERSISTED_UNDO_BYTE_CAP)
  return {
    state,
    droppedNewestUndo: hadUndo && state.undo.length === 0,
  }
}

export function serializeUndoState(
  messages: OllamaMessage[],
  undo: UndoTurn[],
  redo: UndoTurn[],
  options: SerializeOptions = {}
): PersistedUndoState
{
  return serializeUndoStateWithReport(messages, undo, redo, options).state
}

function hydrateUndoTurn(
  messages: OllamaMessage[],
  turn: PersistedUndoTurn,
  requirePersistedMessages: boolean
): UndoTurn | undefined
{
  if (turn.messages)
  {
    const hydrated: UndoTurn = {
      ...turn,
      messages: cloneMessages(turn.messages),
      changes: cloneChanges(turn.changes),
    }
    if (turn.todoChange)
      hydrated.todoChange = cloneUndoTodoChange(turn.todoChange)
    return hydrated
  }

  if (requirePersistedMessages) return undefined
  if (!isUndoTurnAligned(messages, turn)) return undefined

  const hydrated: UndoTurn = {
    ...turn,
    messages: cloneMessages(messages.slice(turn.startIndex, turn.endIndex)),
    changes: cloneChanges(turn.changes),
  }
  if (turn.todoChange)
    hydrated.todoChange = cloneUndoTodoChange(turn.todoChange)
  return hydrated
}

export function hydrateUndoState(
  messages: OllamaMessage[],
  undo: PersistedUndoTurn[] = [],
  redo: PersistedUndoTurn[] = []
): HydratedUndoState
{
  return {
    undo: undo
      .map((turn) => hydrateUndoTurn(messages, turn, false))
      .filter((turn): turn is UndoTurn => turn !== undefined),
    redo: redo
      .map((turn) => hydrateUndoTurn(messages, turn, true))
      .filter((turn): turn is UndoTurn => turn !== undefined),
  }
}
