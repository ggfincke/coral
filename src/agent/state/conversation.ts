// src/agent/state/conversation.ts
// conversation state and revision-checked history transitions

import {
  alignToolRoundStart,
  buildCompactedMessages,
  buildTurnSummaryMessage,
  clearStaleGitContexts,
  countFrozenPrefix,
  countRemovedContent,
  estimateMessageTokens,
  estimateTotalTokens,
  MAX_COMPACT_FAILURES,
  MAX_FROZEN_SUMMARIES,
  pruneToolResults as buildPrunedMessages,
  pruneToolResultsToTarget as buildPrunedMessagesToTarget,
  shortenNewestResults,
  splitActiveTurn,
  splitForCompaction,
  splitTurnsForDrop,
  type ActiveTurnSplitLimits,
  type CompactionConfig,
} from './compaction.js'
import {
  cloneMessages,
  cloneUndoTodoChange,
  cloneUndoTurn,
  findUserTurnStarts,
  isUndoTurnAligned,
  MAX_UNDO_TURNS,
  type UndoFileChange,
  type UndoTodoChange,
  type UndoTurn,
} from '../../types/undo.js'
import {
  cloneAttachmentReport,
  type AttachmentReport,
} from '../../types/attachments.js'
import type { OllamaMessage } from '../../types/inference.js'
import { syntheticKindOf } from '../../types/synthetic-messages.js'

export const DEFAULT_MAX_HISTORY = 100
// messages kept while the window is mostly empty, where a trim would only
// make the model read its history again
export const MAX_ROOMY_HISTORY = 300
// a count trim drops to this many messages so the next one waits for real growth
export const HISTORY_TRIM_WATERMARK = 70

declare const messageAnchorBrand: unique symbol

// identify the accepted user message owned by this state
export interface ConversationMessageAnchor
{
  readonly [messageAnchorBrand]: true
}

declare const summaryPlanBrand: unique symbol

// validate a summary commit after its awaited request
export interface ConversationSummaryPlan
{
  readonly [summaryPlanBrand]: true
}

declare const replayPlanBrand: unique symbol

// validate a file-replay commit after its awaited I/O
export interface ConversationReplayPlan<
  Kind extends ConversationReplayKind = ConversationReplayKind,
>
{
  readonly [replayPlanBrand]: Kind
}

// hard-fit replaces the history before the active turn; in-turn replaces the
// older rounds of the active turn and leaves everything before it alone
export type ConversationSummaryMode =
  'automatic' | 'manual' | 'hard-fit' | 'in-turn'
export type ConversationReplayKind = 'undo' | 'redo'

export interface ConversationCompactionMetrics
{
  failureCount: number
  successfulCount: number
  lastCompactedAt: string | null
}

// stored-token counts exclude Agent-owned tools and request framing
export interface ConversationTransition
{
  type: 'pruned' | 'summarized' | 'trimmed'
  beforeStoredTokens: number
  afterStoredTokens: number
  beforeMessages: number
  afterMessages: number
  removedToolResults?: number
  removedReasoning?: number
}

export type PrepareConversationSummaryOptions =
  | {
      mode: 'automatic'
      config: CompactionConfig
    }
  | {
      mode: 'manual'
      config: CompactionConfig
    }
  | {
      mode: 'hard-fit'
      // set to drop only the oldest turns; frozen summaries stay unless asked
      drop?: Pick<
        ActiveTurnSplitLimits,
        'targetTokens' | 'replacementTokens'
      > & { frozen: boolean }
    }
  | {
      mode: 'in-turn'
      limits: ActiveTurnSplitLimits
    }

export interface PreparedConversationSummary
{
  plan: ConversationSummaryPlan
  messages: OllamaMessage[]
  // stored tokens an in-turn plan frees after its replacement allowance
  savedTokens: number
  // stored tokens that leave before a summary is added; a Git snapshot that
  // moves to a kept turn is not one of them
  replacedTokens: number
}

export interface ConversationFinalizeResult
{
  recorded: boolean
  warningAdded: boolean
}

export type ConversationSummaryCommit =
  | {
      status: 'committed'
      transition: ConversationTransition
    }
  | {
      status: 'stale'
    }

export type ConversationSummaryFailure =
  | {
      status: 'recorded'
      failureCount: number
    }
  | {
      status: 'stale'
    }

export type PreparedConversationReplay<
  Kind extends ConversationReplayKind = ConversationReplayKind,
> =
  | {
      status: 'empty'
      kind: Kind
    }
  | {
      status: 'misaligned'
      kind: Kind
    }
  | {
      status: 'ready'
      kind: Kind
      plan: ConversationReplayPlan<Kind>
      turn: UndoTurn
    }

export type ConversationReplayCommit<
  Kind extends ConversationReplayKind = ConversationReplayKind,
> =
  | (Kind extends 'undo'
      ? {
          status: 'committed'
          kind: 'undo'
          removedMessages: number
        }
      : {
          status: 'committed'
          kind: 'redo'
          restoredMessages: number
        })
  | { status: 'stale' }

interface MessageAnchorRecord
{
  owner: ConversationState
  message: OllamaMessage
  userGoal?: string
}

interface SummaryPlanRecord
{
  owner: ConversationState
  revision: number
  mode: ConversationSummaryMode
  // messages kept ahead of the summary; frozen for every mode but in-turn
  prefix: OllamaMessage[]
  toKeep: OllamaMessage[]
  // surviving frozen summaries at the head of toKeep after a partial drop
  keptFrozenCount: number
  // rounds an in-turn summary replaces
  droppedRounds: OllamaMessage[]
  activeMessage?: OllamaMessage
  beforeStoredTokens: number
  beforeMessages: number
  removedToolResults: number
  removedReasoning: number
}

interface ReplayPlanRecord
{
  owner: ConversationState
  revision: number
  kind: ConversationReplayKind
  turn: UndoTurn
}

const messageAnchors = new WeakMap<
  ConversationMessageAnchor,
  MessageAnchorRecord
>()
const summaryPlans = new WeakMap<ConversationSummaryPlan, SummaryPlanRecord>()
const replayPlans = new WeakMap<ConversationReplayPlan, ReplayPlanRecord>()

function cloneUndoStack(turns: readonly UndoTurn[]): UndoTurn[]
{
  return turns.map((turn) => cloneUndoTurn(turn))
}

/** Mutable conversation state with revision-checked transitions. */
export class ConversationState
{
  private messages: OllamaMessage[]
  private estimatedTokenCount: number
  private frozenPrefixLength = 1
  private activeAnchor?: ConversationMessageAnchor
  private compactFailureCount = 0
  // stored tokens when repeated failures paused automatic summaries
  private summariesPausedAt: number | null = null
  private compactionCount = 0
  private lastCompactedAt: string | null = null
  private undoStack: UndoTurn[] = []
  private redoStack: UndoTurn[] = []
  private revision = 0

  constructor(system: string | OllamaMessage)
  {
    const systemMessage: OllamaMessage =
      typeof system === 'string'
        ? { role: 'system', content: system }
        : cloneMessages([system])[0]!
    if (systemMessage.role !== 'system')
    {
      throw new Error('ConversationState requires a system message')
    }

    this.messages = [systemMessage]
    this.estimatedTokenCount = estimateMessageTokens(systemMessage)
  }

  getMessages(): OllamaMessage[]
  {
    return cloneMessages(this.messages)
  }

  getSystemContent(): string
  {
    return this.messages[0]!.content
  }

  getEstimatedTokens(): number
  {
    return this.estimatedTokenCount
  }

  getMessageCount(): number
  {
    return this.messages.length
  }

  getFrozenPrefixLength(): number
  {
    return this.frozenPrefixLength
  }

  getFrozenPrefix(): OllamaMessage[]
  {
    return cloneMessages(this.messages.slice(0, this.frozenPrefixLength))
  }

  getCompactionMetrics(): ConversationCompactionMetrics
  {
    return {
      failureCount: this.compactFailureCount,
      successfulCount: this.compactionCount,
      lastCompactedAt: this.lastCompactedAt,
    }
  }

  getUndoStack(): UndoTurn[]
  {
    return cloneUndoStack(this.undoStack)
  }

  getRedoStack(): UndoTurn[]
  {
    return cloneUndoStack(this.redoStack)
  }

  exportUndoState(): { undo: UndoTurn[]; redo: UndoTurn[] }
  {
    return {
      undo: cloneUndoStack(this.undoStack),
      redo: cloneUndoStack(this.redoStack),
    }
  }

  getMessage(anchor: ConversationMessageAnchor): OllamaMessage | undefined
  {
    const message = this.resolveAnchor(anchor)
    return message ? cloneMessages([message])[0] : undefined
  }

  getActiveUserGoal(anchor: ConversationMessageAnchor): string | undefined
  {
    if (!this.resolveActiveAnchor(anchor)) return undefined
    return messageAnchors.get(anchor)?.userGoal
  }

  indexOf(anchor: ConversationMessageAnchor): number
  {
    const record = messageAnchors.get(anchor)
    if (record?.owner !== this) return -1
    return this.messages.indexOf(record.message)
  }

  appendMessage(message: OllamaMessage): void
  {
    this.appendMessages([message])
  }

  appendMessages(messages: readonly OllamaMessage[]): void
  {
    if (messages.length === 0) return
    const copies = cloneMessages([...messages])
    this.messages.push(...copies)
    this.estimatedTokenCount += estimateTotalTokens(copies)
    this.touch()
  }

  replaceSystemMessage(content: string): void
  {
    const replacement: OllamaMessage = { role: 'system', content }
    const previous = this.messages[0]
    if (previous?.role === 'system')
    {
      // an unchanged prompt must not make a prepared undo or summary stale
      if (previous.content === content) return
      this.messages[0] = replacement
      this.estimatedTokenCount +=
        estimateMessageTokens(replacement) - estimateMessageTokens(previous)
    }
    else
    {
      this.messages.unshift(replacement)
      this.frozenPrefixLength++
      this.rebuildTokenEstimate()
    }
    this.touch()
  }

  restoreMessages(savedMessages: readonly OllamaMessage[]): void
  {
    const currentSystem = this.messages[0]!
    const nonSystem = cloneMessages(
      savedMessages.filter((message) => message.role !== 'system')
    )
    this.messages = [currentSystem, ...nonSystem]
    this.frozenPrefixLength = countFrozenPrefix(this.messages)
    this.summariesPausedAt = null
    this.clearUndoRedoStacks()
    this.rebuildTokenEstimate()
    this.touch()
  }

  // restore session-validated history metrics without importing runtime failures
  restoreSuccessfulCompactionMetrics(metrics: {
    successfulCount?: number
    lastCompactedAt?: string
  }): void
  {
    this.compactionCount = metrics.successfulCount ?? 0
    this.lastCompactedAt = metrics.lastCompactedAt ?? null
    this.touch()
  }

  clearHistory(): number
  {
    const systemMessage = this.messages[0]!
    const cleared = Math.max(this.messages.length - 1, 0)
    this.messages = [systemMessage]
    this.frozenPrefixLength = 1
    this.summariesPausedAt = null
    this.clearUndoRedoStacks()
    this.rebuildTokenEstimate()
    this.touch()
    return cleared
  }

  // drop stored messages from a user-turn start onward; mirrors the
  // misaligned-replay invalidation idiom because an arbitrary cut destroys
  // redo granularity (returns removed count, or null when refused)
  truncateToTurn(startIndex: number): number | null
  {
    if (this.activeAnchor) return null
    if (
      !Number.isInteger(startIndex) ||
      startIndex < this.frozenPrefixLength ||
      startIndex >= this.messages.length ||
      !findUserTurnStarts(this.messages, this.undoStack).includes(startIndex)
    )
    {
      return null
    }

    const removedMessages = this.messages.length - startIndex
    this.messages = this.messages.slice(0, startIndex)
    this.clearUndoRedoStacks()
    this.rebuildTokenEstimate()
    this.touch()
    return removedMessages
  }

  resetCompactionMetrics(): void
  {
    this.compactFailureCount = 0
    this.summariesPausedAt = null
    this.compactionCount = 0
    this.lastCompactedAt = null
    this.touch()
  }

  restoreUndoStack(
    undoStack: readonly UndoTurn[] = [],
    redoStack: readonly UndoTurn[] = []
  ): void
  {
    this.undoStack = cloneUndoStack(undoStack).slice(-MAX_UNDO_TURNS)
    this.redoStack = cloneUndoStack(redoStack).slice(-MAX_UNDO_TURNS)
    for (const turn of [...this.undoStack, ...this.redoStack])
    {
      const first = turn.messages[0]
      if (
        first &&
        !first.syntheticKind &&
        first.content === turn.userMessage &&
        syntheticKindOf(first) === 'handoff'
      )
        first.displayContent = first.content
    }
    // a recorded turn opens w/ a typed prompt, so an untagged one that quotes a
    // handoff was wrongly counted as frozen
    for (const turn of this.undoStack)
    {
      if (
        isUndoTurnAligned(this.messages, turn) &&
        !this.messages[turn.startIndex]!.syntheticKind
      )
      {
        const first = this.messages[turn.startIndex]!
        if (syntheticKindOf(first) === 'handoff')
          this.messages[turn.startIndex] = {
            ...first,
            displayContent: first.content,
          }
        this.frozenPrefixLength = Math.min(
          this.frozenPrefixLength,
          Math.max(turn.startIndex, 1)
        )
      }
    }
    this.touch()
  }

  acceptUserMessage(
    content: string,
    displayContent?: string,
    userGoal?: string
  ): ConversationMessageAnchor
  {
    if (this.activeAnchor)
    {
      throw new Error('ConversationState already has an active turn')
    }

    const message: OllamaMessage = { role: 'user', content }
    if (displayContent !== undefined) message.displayContent = displayContent
    // generated handoffs never carry display text, so this keeps a typed one apart
    else if (syntheticKindOf(message)) message.displayContent = content
    const anchor = Object.freeze({}) as ConversationMessageAnchor
    messageAnchors.set(anchor, { owner: this, message, userGoal })
    this.activeAnchor = anchor
    // a new turn gives the summarizer another chance
    this.compactFailureCount = 0
    this.summariesPausedAt = null
    this.messages.push(message)
    this.estimatedTokenCount += estimateMessageTokens(message)
    this.touch()
    return anchor
  }

  // drop an accepted user message whose turn never ran; the turn produced no
  // other messages, so removing just this one restores the prior history
  discardActiveUserMessage(anchor: ConversationMessageAnchor): boolean
  {
    if (this.activeAnchor !== anchor) return false
    const message = this.resolveAnchor(anchor)
    this.releaseActiveAnchor()
    const index = message ? this.messages.lastIndexOf(message) : -1
    if (!message || index < this.frozenPrefixLength) return false
    this.messages.splice(index, 1)
    this.estimatedTokenCount -= estimateMessageTokens(message)
    this.touch()
    return true
  }

  commitActiveUserMessage(
    anchor: ConversationMessageAnchor,
    content: string,
    attachmentReport?: AttachmentReport
  ): boolean
  {
    const message = this.resolveActiveAnchor(anchor)
    if (!message) return false

    const before = estimateMessageTokens(message)
    message.content = content
    if (attachmentReport)
    {
      message.attachmentReport = cloneAttachmentReport(attachmentReport)
    }
    else
    {
      delete message.attachmentReport
    }
    this.estimatedTokenCount += estimateMessageTokens(message) - before
    this.touch()
    return true
  }

  // newest Git snapshot still stored, so a turn can skip an unchanged one
  newestGitContext(): string | undefined
  {
    for (let i = this.messages.length - 1; i >= 0; i--)
    {
      const gitContext = this.messages[i]!.gitContext
      if (gitContext !== undefined) return gitContext
    }
    return undefined
  }

  // store the exact snapshot text the active turn sends; null removes it
  setActiveGitContext(
    anchor: ConversationMessageAnchor,
    gitContext: string | null
  ): boolean
  {
    const message = this.resolveActiveAnchor(anchor)
    if (!message) return false
    if ((message.gitContext ?? null) === gitContext) return true

    const before = estimateMessageTokens(message)
    if (gitContext === null) delete message.gitContext
    else message.gitContext = gitContext
    this.estimatedTokenCount += estimateMessageTokens(message) - before
    this.touch()
    return true
  }

  finalizeActiveTurn(
    anchor: ConversationMessageAnchor,
    changes: readonly UndoFileChange[] = [],
    todoChange?: UndoTodoChange
  ): ConversationFinalizeResult
  {
    if (this.activeAnchor !== anchor)
    {
      return { recorded: false, warningAdded: false }
    }
    const message = this.resolveActiveAnchor(anchor)
    this.releaseActiveAnchor()
    if (!message)
    {
      const warningAdded = this.appendMissingUndoWarning(changes)
      this.touch()
      return { recorded: false, warningAdded }
    }

    const startIndex = this.messages.indexOf(message)
    if (
      startIndex < this.frozenPrefixLength ||
      startIndex < 0 ||
      startIndex >= this.messages.length
    )
    {
      const warningAdded = this.appendMissingUndoWarning(changes)
      this.touch()
      return { recorded: false, warningAdded }
    }

    const turn: UndoTurn = {
      startIndex,
      endIndex: this.messages.length,
      userMessage: message.content,
      messages: cloneMessages(this.messages.slice(startIndex)),
      changes: changes.map((change) => ({ ...change })),
    }
    if (todoChange) turn.todoChange = cloneUndoTodoChange(todoChange)
    this.undoStack.push(turn)
    this.undoStack = this.undoStack.slice(-MAX_UNDO_TURNS)
    this.redoStack = []
    this.touch()
    return { recorded: true, warningAdded: false }
  }

  prepareSummary(
    options: PrepareConversationSummaryOptions
  ): PreparedConversationSummary | null
  {
    let prefix: OllamaMessage[]
    let toSummarize: OllamaMessage[]
    let toKeep: OllamaMessage[]
    let savedTokens = 0
    let keptFrozenCount = 0

    if (options.mode === 'hard-fit')
    {
      if (!this.activeAnchor) return null
      const activeMessage = this.resolveAnchor(this.activeAnchor)
      if (!activeMessage) return null
      const activeIndex = this.messages.indexOf(activeMessage)
      if (activeIndex <= 1) return null
      let from = 1
      let keepFrom = activeIndex
      if (options.drop)
      {
        if (!options.drop.frozen) from = this.frozenPrefixLength
        const split = splitTurnsForDrop(
          this.messages,
          from,
          activeIndex,
          options.drop
        )
        if (!split) return null
        ;({ keepFrom, savedTokens } = split)
      }
      keptFrozenCount = Math.max(this.frozenPrefixLength - keepFrom, 0)
      prefix = this.messages.slice(0, from)
      toSummarize = this.messages.slice(from, keepFrom)
      toKeep = this.messages.slice(keepFrom)
    }
    else if (options.mode === 'in-turn')
    {
      const activeIndex = this.activeAnchor
        ? this.indexOf(this.activeAnchor)
        : -1
      if (activeIndex < 0) return null
      const split = splitActiveTurn(this.messages, activeIndex, options.limits)
      if (!split) return null
      prefix = this.messages.slice(0, activeIndex + 1)
      toSummarize = this.messages.slice(activeIndex + 1, split.keepFrom)
      toKeep = this.messages.slice(split.keepFrom)
      savedTokens = split.savedTokens
    }
    else if (options.mode === 'manual')
    {
      if (this.messages.length < 4) return null
      const relaxedConfig: CompactionConfig = {
        ...options.config,
        minMessagesForCompaction: 4,
        minRecentMessages: Math.min(
          options.config.minRecentMessages,
          Math.max(Math.floor((this.messages.length - 1) / 2), 2)
        ),
      }
      ;({ toSummarize, toKeep } = splitForCompaction(
        this.messages,
        relaxedConfig,
        1
      ))
      // re-summarizing a lone frozen summary with zero live messages is a no-op
      if (
        toSummarize.length === 1 &&
        this.frozenPrefixLength > 1 &&
        toSummarize[0] === this.messages[1]
      )
      {
        return null
      }
      prefix = [this.messages[0]!]
    }
    else
    {
      const consolidate = this.frozenPrefixLength - 1 >= MAX_FROZEN_SUMMARIES
      const splitFrom = consolidate ? 1 : this.frozenPrefixLength
      ;({ toSummarize, toKeep } = splitForCompaction(
        this.messages,
        options.config,
        splitFrom
      ))
      const activeMessage = this.activeAnchor
        ? this.resolveAnchor(this.activeAnchor)
        : undefined
      const activeIndex = activeMessage
        ? this.messages.indexOf(activeMessage)
        : -1
      if (
        activeMessage &&
        activeIndex >= splitFrom &&
        toSummarize.includes(activeMessage)
      )
      {
        toSummarize = this.messages.slice(splitFrom, activeIndex)
        toKeep = this.messages.slice(activeIndex)
      }
      prefix = this.messages.slice(0, splitFrom)
    }

    if (toSummarize.length === 0) return null

    const removed = countRemovedContent(toSummarize)
    const plan = Object.freeze({}) as ConversationSummaryPlan
    summaryPlans.set(plan, {
      owner: this,
      revision: this.revision,
      mode: options.mode,
      prefix,
      toKeep,
      keptFrozenCount,
      droppedRounds: options.mode === 'in-turn' ? toSummarize : [],
      activeMessage: this.activeAnchor
        ? this.resolveAnchor(this.activeAnchor)
        : undefined,
      beforeStoredTokens: this.estimatedTokenCount,
      beforeMessages: this.messages.length,
      removedToolResults: removed.removedToolResults,
      removedReasoning: removed.removedReasoning,
    })
    return {
      plan,
      messages: cloneMessages(toSummarize),
      savedTokens,
      replacedTokens: this.replacedTokens(toSummarize),
    }
  }

  private replacedTokens(messages: OllamaMessage[]): number
  {
    const newest = this.messages.findLast(
      (message) => message.gitContext !== undefined
    )
    return estimateTotalTokens(
      messages.map((message) =>
        message === newest ? { ...message, gitContext: undefined } : message
      )
    )
  }

  // a manual summary replaces these arrays and clears undo before the
  // session store can commit it. never roll back across a subsequent edit
  guardManualSummary(): () => boolean
  {
    const revision = this.revision
    const messages = this.messages
    const frozen = this.frozenPrefixLength
    const undo = this.undoStack
    const redo = this.redoStack
    const count = this.compactionCount
    const last = this.lastCompactedAt
    return () =>
    {
      if (this.revision !== revision + 1 || this.compactionCount !== count + 1)
        return false
      this.messages = messages
      this.frozenPrefixLength = frozen
      this.undoStack = undo
      this.redoStack = redo
      this.compactionCount = count
      this.lastCompactedAt = last
      this.rebuildTokenEstimate()
      this.touch()
      return true
    }
  }

  // replace planned messages w/ their summary. one inside the active turn
  // leaves earlier turns in place, so their undo records survive
  commitSummary(
    plan: ConversationSummaryPlan,
    summary: string,
    compactedAt: string
  ): ConversationSummaryCommit
  {
    if (!summary.trim())
    {
      throw new Error('Conversation summary cannot be empty')
    }

    const record = this.consumeCurrentSummaryPlan(plan)
    if (!record) return { status: 'stale' }

    this.applySummary(record, summary)
    if (record.mode !== 'in-turn') this.clearUndoRedoStacks()
    if (record.mode !== 'manual') this.compactFailureCount = 0
    this.summariesPausedAt = null
    this.recordSuccessfulCompaction(compactedAt)
    this.touch()

    return {
      status: 'committed',
      transition: this.makeTransition(
        'summarized',
        record.beforeStoredTokens,
        record.beforeMessages,
        {
          removedToolResults: record.removedToolResults,
          removedReasoning: record.removedReasoning,
        }
      ),
    }
  }

  // commit a request-fitting plan w/o a model summary. rounds dropped from the
  // active turn leave earlier turns in place, so their undo records survive
  commitDrop(
    plan: ConversationSummaryPlan,
    note: string
  ): ConversationSummaryCommit
  {
    const record = this.consumeCurrentSummaryPlan(plan)
    if (!record) return { status: 'stale' }
    if (record.mode !== 'hard-fit' && record.mode !== 'in-turn')
    {
      throw new Error('Only request-fitting plans drop history w/o a summary')
    }

    this.applySummary(record, note)
    if (record.mode === 'hard-fit') this.clearUndoRedoStacks()
    this.summariesPausedAt = null
    this.touch()
    return {
      status: 'committed',
      transition: this.makeTransition(
        'trimmed',
        record.beforeStoredTokens,
        record.beforeMessages,
        {
          removedToolResults: record.removedToolResults,
          removedReasoning: record.removedReasoning,
        }
      ),
    }
  }

  // true until history grows by growthTokens past the last repeated failure
  automaticSummariesPaused(growthTokens: number): boolean
  {
    return (
      this.summariesPausedAt !== null &&
      this.estimatedTokenCount < this.summariesPausedAt + growthTokens
    )
  }

  recordAutomaticSummaryFailure(
    plan: ConversationSummaryPlan
  ): ConversationSummaryFailure
  {
    const record = this.consumeCurrentSummaryPlan(plan)
    if (!record) return { status: 'stale' }
    if (record.mode !== 'automatic')
    {
      throw new Error('Only automatic summaries record compaction failures')
    }

    this.compactFailureCount++
    if (this.compactFailureCount >= MAX_COMPACT_FAILURES)
    {
      this.summariesPausedAt = this.estimatedTokenCount
    }
    this.touch()
    return { status: 'recorded', failureCount: this.compactFailureCount }
  }

  pruneToolResults(
    compactedAt: string,
    protectCount?: number
  ): ConversationTransition | null
  {
    return this.commitPrune(compactedAt, (messages, activeIndex) =>
      buildPrunedMessages(
        messages,
        protectCount,
        this.frozenPrefixLength,
        activeIndex
      )
    )
  }

  // shorten the results of the newest round after the server refused them;
  // false changes nothing, since no cut would free enough
  shortenNewestResults(freeTokens: number): boolean
  {
    const shortened = shortenNewestResults(
      this.messages,
      freeTokens,
      this.frozenPrefixLength
    )
    if (!shortened) return false
    this.messages = shortened
    this.rebuildTokenEstimate()
    this.touch()
    return true
  }

  // prune one batch down to a stored-token target so the next prune waits for
  // real growth instead of rewriting mid-history every round
  pruneToolResultsToTarget(
    compactedAt: string,
    targetStoredTokens: number,
    minFreedTokens = 0
  ): ConversationTransition | null
  {
    return this.commitPrune(
      compactedAt,
      (messages, activeIndex) =>
        buildPrunedMessagesToTarget(
          messages,
          targetStoredTokens,
          this.frozenPrefixLength,
          activeIndex
        ),
      minFreedTokens
    )
  }

  private commitPrune(
    compactedAt: string,
    build: (
      messages: OllamaMessage[],
      activeIndex: number
    ) => ReturnType<typeof buildPrunedMessages>,
    minFreedTokens = 0
  ): ConversationTransition | null
  {
    const beforeStoredTokens = this.estimatedTokenCount
    const beforeMessages = this.messages.length
    const activeMessage = this.activeAnchor
      ? this.resolveAnchor(this.activeAnchor)
      : undefined
    const activeIndex = activeMessage
      ? this.messages.indexOf(activeMessage)
      : this.messages.length
    // stale snapshots go in the same rewrite so the target sees their savings
    const { prunedMessages, prunedCount, prunedThinking } = build(
      clearStaleGitContexts(this.messages, this.frozenPrefixLength),
      activeIndex
    )
    if (prunedCount === 0 && prunedThinking === 0) return null
    const freed = beforeStoredTokens - estimateTotalTokens(prunedMessages)
    if (freed < minFreedTokens) return null

    this.messages = prunedMessages
    this.rebuildTokenEstimate()
    this.recordSuccessfulCompaction(compactedAt)
    this.touch()
    return this.makeTransition('pruned', beforeStoredTokens, beforeMessages, {
      removedToolResults: prunedCount,
      removedReasoning: prunedThinking,
    })
  }

  // drop the oldest live turns down to maxHistory, cutting at a turn start;
  // the transition shows no change when nothing could be dropped
  trimToMax(maxHistory = DEFAULT_MAX_HISTORY): ConversationTransition
  {
    const beforeStoredTokens = this.estimatedTokenCount
    const beforeMessages = this.messages.length
    const activeMessage = this.activeAnchor
      ? this.resolveAnchor(this.activeAnchor)
      : undefined
    const trimmed = this.trimInternal(maxHistory, activeMessage)
    if (trimmed.removedCount > 0) this.touch()
    return this.makeTransition(
      'trimmed',
      beforeStoredTokens,
      beforeMessages,
      trimmed.removedCount > 0
        ? {
            removedToolResults: trimmed.removedToolResults,
            removedReasoning: trimmed.removedReasoning,
          }
        : undefined
    )
  }

  prepareUndo(): PreparedConversationReplay<'undo'>
  {
    const turn = this.undoStack.at(-1)
    if (!turn) return { status: 'empty', kind: 'undo' }
    if (
      !isUndoTurnAligned(this.messages, turn, {
        requireLiveTail: true,
        frozenPrefixLength: this.frozenPrefixLength,
      })
    )
    {
      this.clearUndoRedoStacks()
      this.touch()
      return { status: 'misaligned', kind: 'undo' }
    }
    return this.prepareReplay('undo', turn)
  }

  prepareRedo(): PreparedConversationReplay<'redo'>
  {
    const turn = this.redoStack.at(-1)
    if (!turn) return { status: 'empty', kind: 'redo' }
    if (
      turn.startIndex !== this.messages.length ||
      turn.startIndex < this.frozenPrefixLength
    )
    {
      this.clearUndoRedoStacks()
      this.touch()
      return { status: 'misaligned', kind: 'redo' }
    }
    return this.prepareReplay('redo', turn)
  }

  commitReplay<Kind extends ConversationReplayKind>(
    plan: ConversationReplayPlan<Kind>
  ): ConversationReplayCommit<Kind>
  {
    const record = replayPlans.get(plan)
    if (record?.owner !== this) return { status: 'stale' }
    replayPlans.delete(plan)
    if (record.revision !== this.revision)
    {
      return { status: 'stale' }
    }

    if (record.kind === 'undo')
    {
      if (this.undoStack.at(-1) !== record.turn) return { status: 'stale' }
      const removed = this.messages.slice(record.turn.startIndex)
      this.messages = this.messages.slice(0, record.turn.startIndex)
      const undone = this.undoStack.pop()!
      // the record still holds what a prune took out of the turn since, so redo
      // restores the messages as they were just now
      const redo = cloneUndoTurn({ ...undone, messages: removed })
      redo.startIndex = this.messages.length
      redo.endIndex = this.messages.length + redo.messages.length
      this.redoStack.push(redo)
      this.redoStack = this.redoStack.slice(-MAX_UNDO_TURNS)
      this.rebuildTokenEstimate()
      this.touch()
      return {
        status: 'committed',
        kind: 'undo',
        removedMessages: removed.length,
      } as ConversationReplayCommit<Kind>
    }

    if (this.redoStack.at(-1) !== record.turn) return { status: 'stale' }
    const startIndex = this.messages.length
    const restored = cloneMessages(record.turn.messages)
    this.messages.push(...restored)
    this.redoStack.pop()
    const undo = cloneUndoTurn(record.turn)
    undo.startIndex = startIndex
    undo.endIndex = this.messages.length
    this.undoStack.push(undo)
    this.undoStack = this.undoStack.slice(-MAX_UNDO_TURNS)
    this.rebuildTokenEstimate()
    this.touch()
    return {
      status: 'committed',
      kind: 'redo',
      restoredMessages: restored.length,
    } as ConversationReplayCommit<Kind>
  }

  private prepareReplay<Kind extends ConversationReplayKind>(
    kind: Kind,
    turn: UndoTurn
  ): PreparedConversationReplay<Kind>
  {
    const plan = Object.freeze({}) as ConversationReplayPlan<Kind>
    replayPlans.set(plan, {
      owner: this,
      revision: this.revision,
      kind,
      turn,
    })
    return {
      status: 'ready',
      kind,
      plan,
      turn: cloneUndoTurn(turn),
    }
  }

  private resolveAnchor(
    anchor: ConversationMessageAnchor
  ): OllamaMessage | undefined
  {
    const record = messageAnchors.get(anchor)
    if (record?.owner !== this) return undefined
    return this.messages.includes(record.message) ? record.message : undefined
  }

  private resolveActiveAnchor(
    anchor: ConversationMessageAnchor
  ): OllamaMessage | undefined
  {
    if (this.activeAnchor !== anchor) return undefined
    return this.resolveAnchor(anchor)
  }

  // finalized anchors can still locate history, but the goal ends with the turn
  private releaseActiveAnchor(): void
  {
    if (!this.activeAnchor) return
    const record = messageAnchors.get(this.activeAnchor)
    if (record?.owner === this) delete record.userGoal
    this.activeAnchor = undefined
  }

  private consumeCurrentSummaryPlan(
    plan: ConversationSummaryPlan
  ): SummaryPlanRecord | undefined
  {
    const record = summaryPlans.get(plan)
    if (record?.owner !== this) return undefined
    summaryPlans.delete(plan)
    if (record.revision !== this.revision)
    {
      return undefined
    }
    return record
  }

  // put one summary between the kept ends of a plan; an in-turn summary sits
  // after the active request & never joins the frozen prefix
  private applySummary(record: SummaryPlanRecord, summary: string): void
  {
    const gitContext = this.newestGitContext()
    if (record.mode === 'in-turn')
    {
      this.messages = [
        ...record.prefix,
        buildTurnSummaryMessage(summary, record.droppedRounds),
        ...record.toKeep,
      ]
    }
    else
    {
      this.messages = buildCompactedMessages(
        record.prefix,
        summary,
        record.toKeep
      )
      // keep surviving frozen summaries inside the protected prefix
      this.frozenPrefixLength =
        record.prefix.length + 1 + record.keptFrozenCount
    }
    this.rehomeGitContext(gitContext)
    this.rebuildTokenEstimate()
  }

  private trimInternal(
    maxHistory: number,
    preserve?: OllamaMessage
  ): {
    removedCount: number
    removedToolResults: number
    removedReasoning: number
  }
  {
    if (!Number.isInteger(maxHistory) || maxHistory < 0)
    {
      throw new RangeError('maxHistory must be a non-negative integer')
    }

    const start = this.trimStart(maxHistory, preserve)
    const removed = start - this.frozenPrefixLength
    if (removed <= 0)
    {
      return { removedCount: 0, removedToolResults: 0, removedReasoning: 0 }
    }

    const counts = countRemovedContent(
      this.messages.slice(this.frozenPrefixLength, start)
    )
    const gitContext = this.newestGitContext()
    const frozen = this.messages.slice(0, this.frozenPrefixLength)
    this.messages = [...frozen, ...this.messages.slice(start)]
    this.rehomeGitContext(gitContext)
    // surviving turns keep undo; their indices move w/ the dropped prefix
    const rebase = (turns: UndoTurn[]): UndoTurn[] =>
      turns
        .filter((turn) => turn.startIndex >= start)
        .map((turn) => ({
          ...turn,
          startIndex: turn.startIndex - removed,
          endIndex: turn.endIndex - removed,
        }))
    this.undoStack = rebase(this.undoStack)
    this.redoStack = rebase(this.redoStack)
    this.rebuildTokenEstimate()
    return {
      removedCount: removed,
      removedToolResults: counts.removedToolResults,
      removedReasoning: counts.removedReasoning,
    }
  }

  // first kept index: the oldest turn start that fits the budget, never past
  // the preserved active turn; a single oversized turn falls back to a
  // tool-round boundary
  private trimStart(maxHistory: number, preserve?: OllamaMessage): number
  {
    const liveBudget = Math.max(maxHistory - this.frozenPrefixLength, 0)
    const minStart = Math.max(
      this.frozenPrefixLength,
      this.messages.length - liveBudget
    )
    const preserveIndex = preserve ? this.messages.indexOf(preserve) : -1
    if (preserveIndex >= this.frozenPrefixLength && preserveIndex <= minStart)
    {
      return preserveIndex
    }

    const turnStart = findUserTurnStarts(this.messages, this.undoStack).find(
      (index) => index >= minStart
    )
    if (turnStart !== undefined) return turnStart
    return alignToolRoundStart(this.messages, minStart, this.frozenPrefixLength)
  }

  // keep the newest Git snapshot when the turn that held it was dropped, so
  // later turns that skipped an unchanged snapshot still send one
  private rehomeGitContext(gitContext: string | undefined): void
  {
    if (gitContext === undefined || this.newestGitContext() !== undefined)
    {
      return
    }
    const live = this.messages.slice(this.frozenPrefixLength)
    const holder = live.find(
      (message) => message.role === 'user' && !syntheticKindOf(message)
    )
    if (!holder) return
    // a hard fit can leave the active request as the first live user message.
    // keep its identity while leaving saved manual rollback messages untouched
    if (this.activeAnchor && this.resolveAnchor(this.activeAnchor) === holder)
      holder.gitContext = gitContext
    else
      this.messages[this.messages.indexOf(holder)] = { ...holder, gitContext }
  }

  private makeTransition(
    type: ConversationTransition['type'],
    beforeStoredTokens: number,
    beforeMessages: number,
    removed?: { removedToolResults: number; removedReasoning: number }
  ): ConversationTransition
  {
    return {
      type,
      beforeStoredTokens,
      afterStoredTokens: this.estimatedTokenCount,
      beforeMessages,
      afterMessages: this.messages.length,
      ...(removed
        ? {
            removedToolResults: removed.removedToolResults,
            removedReasoning: removed.removedReasoning,
          }
        : {}),
    }
  }

  private clearUndoRedoStacks(): void
  {
    this.undoStack = []
    this.redoStack = []
  }

  private appendMissingUndoWarning(
    changes: readonly UndoFileChange[]
  ): boolean
  {
    if (changes.length === 0) return false
    const warning: OllamaMessage = {
      role: 'system',
      content:
        "Warning: undo could not record this turn's file changes after history trim",
    }
    this.messages.push(warning)
    this.estimatedTokenCount += estimateMessageTokens(warning)
    return true
  }

  private rebuildTokenEstimate(): void
  {
    this.estimatedTokenCount = estimateTotalTokens(this.messages)
  }

  private recordSuccessfulCompaction(compactedAt: string): void
  {
    this.compactionCount++
    this.lastCompactedAt = compactedAt
  }

  private touch(): void
  {
    this.revision++
  }
}
