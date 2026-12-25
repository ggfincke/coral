// src/agent/loop/compactor.ts
// coordinate revision-checked conversation compaction

import type { AgentInferenceClient } from '../inference-client.js'
import {
  InferenceConnectionError,
  type ModelRequestMessage,
  type OllamaMessage,
} from '../../types/inference.js'
import {
  buildCompactedMessages,
  buildCompactionPrompt,
  buildTurnSummaryMessage,
  DEFAULT_COMPACTION_CONFIG,
  estimateMessageTokens,
  estimateTotalTokens,
  formatMessagesForSummary,
  hasFitHeadroom,
  pruneMinimumTokens,
  pruneTargetTokens,
  shouldCompactByTotal,
  shouldPrune,
  stripThinkingForCompaction,
  TURN_SUMMARY_MARKER,
  type CompactionCause,
  type CompactionConfig,
  type CompactionResult,
  type CompactionStop,
  type ForceCompactOutcome,
} from '../state/compaction.js'

export type {
  CompactionCause,
  ForceCompactOutcome,
} from '../state/compaction.js'
import {
  DEFAULT_MAX_HISTORY,
  HISTORY_TRIM_WATERMARK,
  type ConversationMessageAnchor,
  type ConversationState,
  type ConversationSummaryCommit,
  type ConversationTransition,
  type PreparedConversationSummary,
} from '../state/conversation.js'
import {
  requestBudgetCapacity,
  type RequestBudgetBreakdown,
} from '../request/budget.js'
import {
  estimateModelRequestMessageTokens,
  estimateRequestFramingTokens,
} from '../request/projection.js'
import { ellipsize } from '../../utils/ellipsize.js'
import { toError } from '../../utils/errors.js'

// in-turn compaction shrinks the turn to this share of the room that fixed
// cost leaves, so the mid-history rewrite happens rarely
const IN_TURN_KEEP_SHARE = 0.5

// history growth that lets a repeatedly failing summarizer try once more
const SUMMARY_RETRY_GROWTH = 0.05

// share of that room one turn summary may take
const IN_TURN_SUMMARY_SHARE = 0.25

// most of that room a tool round may ask to have free before it runs
const RESULT_ROOM_SHARE = 0.25

// an early turn summary folds at least this many rounds, so in a small window
// summaries stay rare & results get shorter instead
const MIN_EARLY_ROUNDS = 2

// cap for the transcript excerpt kept when no summary could be generated
const DROP_NOTE_MAX_TOKENS = 256

// how much of the active request the turn summarizer reads
const REQUEST_EXCERPT_CHARS = 1_000

const COMPACTION_SYSTEM_PROMPT =
  'You are a helpful assistant. Produce a concise structured summary of the conversation.'

// a commit found history changed since its plan was made
const STALE_HISTORY_REASON = 'The conversation changed during compaction'

// a summary request either produced text or failed w/ a reportable cause. the
// reason is fixed wording, since a transport error can quote model output
type SummaryOutcome =
  | { status: 'ok'; summary: string }
  // partial is what a summary cut by the output limit had written
  | { status: 'failed'; error: Error; reason: string; partial?: string }

// internal manual outcome keeps the original Error so forceCompact can rethrow it
type InternalForceCompactOutcome =
  | { status: 'replaced'; result: CompactionResult }
  | { status: 'unchanged' }
  | { status: 'cancelled' }
  | { status: 'stale'; error: string }
  | { status: 'failed'; error: string; cause: Error }

function summaryFailure(
  reason: string,
  cause?: unknown,
  partial?: string
): SummaryOutcome
{
  return {
    status: 'failed',
    error: cause === undefined ? new Error(reason) : toError(cause),
    reason,
    partial,
  }
}

export interface CompactionRuntime
{
  model: string
  contextWindow: number
  numCtx?: number
  // hosted output cap; undefined keeps the local request profile
  hostedOutputTokens?: number
  maxPromptTokens?: number
  // observed over estimated prompt tokens on a local model
  promptScale?: number
  toolDefinitionTokens: number
}

export interface CompactionCallbacks
{
  onStart?: () => void
  onResult?: (result: CompactionResult) => void
  onStop?: (stop: CompactionStop) => void
}

// one operation reports one start and one ending, however many summaries it
// asks for; each history change in between passes straight through
class CompactionOperation implements CompactionCallbacks
{
  private started = false
  private replaced = false
  private settled = false
  private failure = 'The conversation could not be compacted'

  constructor(
    private readonly callbacks?: CompactionCallbacks,
    private readonly signal?: AbortSignal
  )
  {}

  onStart(): void
  {
    if (this.started) return
    this.started = true
    this.callbacks?.onStart?.()
  }

  onResult(result: CompactionResult): void
  {
    if (result.type !== 'pruned') this.replaced = true
    this.callbacks?.onResult?.(result)
  }

  noteFailure(reason: string): void
  {
    this.failure = reason
  }

  // replaced history outranks a later failure or abort
  settle(): void
  {
    if (this.settled) return
    this.settled = true
    if (!this.started && !this.replaced) return
    this.callbacks?.onStop?.(
      this.replaced
        ? { status: 'completed' }
        : this.signal?.aborted
          ? { status: 'cancelled' }
          : { status: 'failed', error: this.failure }
    )
  }
}

export interface AutomaticCompactionOptions
{
  runtime: CompactionRuntime
  volatileTokens?: number
  signal?: AbortSignal
  callbacks?: CompactionCallbacks
}

export interface HardFitCompactionOptions
{
  runtime: CompactionRuntime
  anchor: ConversationMessageAnchor
  // the rejected request; stored history must shrink by its overflow
  budget: RequestBudgetBreakdown
  // the newest stored round holds results the model has not read yet
  keepNewestRound: boolean
  signal?: AbortSignal
  callbacks?: CompactionCallbacks
}

export interface ResultRoomOptions
{
  runtime: CompactionRuntime
  anchor: ConversationMessageAnchor
  // the pending round w/ the shortest results it may store; it fits
  budget: RequestBudgetBreakdown
  // tokens its results want free, & what they have now
  wantedTokens: number
  freeTokens: number
  signal?: AbortSignal
  callbacks?: CompactionCallbacks
}

// one attempt to fit a rejected request
interface HardFitAttempt extends HardFitCompactionOptions
{
  startTokens: number
  // a summarizer that failed once is not asked again in this attempt
  summaryFailed: boolean
  // text of a summary the output limit cut, until a drop uses it as its note
  partialSummary?: string
  operation: CompactionOperation
  // the request fits as it is, so a lost server only ends the attempt
  optional?: boolean
}

// * Coordinate compaction inference, state plans, and event snapshots
export class CompactionCoordinator
{
  private config: CompactionConfig

  constructor(
    private readonly state: ConversationState,
    private readonly client: AgentInferenceClient,
    initialConfig: CompactionConfig = DEFAULT_COMPACTION_CONFIG
  )
  {
    this.config = { ...initialConfig }
  }

  setPromptLimit(promptLimit: number): void
  {
    this.config = { ...this.config, contextWindow: promptLimit }
  }

  estimateContextTokens(
    toolDefinitionTokens: number,
    volatileTokens = 0
  ): number
  {
    return this.contextTokensForStored(
      this.state.getEstimatedTokens(),
      this.state.getMessageCount(),
      toolDefinitionTokens,
      volatileTokens
    )
  }

  async forceCompact(
    runtime: CompactionRuntime,
    signal?: AbortSignal
  ): Promise<CompactionResult | null>
  {
    const outcome = await this.runForceCompact(runtime, signal)
    if (outcome.status === 'failed') throw outcome.cause
    return outcome.status === 'replaced' ? outcome.result : null
  }

  async forceCompactOutcome(
    runtime: CompactionRuntime,
    signal?: AbortSignal
  ): Promise<ForceCompactOutcome>
  {
    const outcome = await this.runForceCompact(runtime, signal)
    return outcome.status === 'failed'
      ? { status: 'failed', error: outcome.error }
      : outcome
  }

  private async runForceCompact(
    runtime: CompactionRuntime,
    signal?: AbortSignal
  ): Promise<InternalForceCompactOutcome>
  {
    if (signal?.aborted) return { status: 'cancelled' }

    const prepared = this.state.prepareSummary({
      mode: 'manual',
      config: this.config,
    })
    if (!prepared) return { status: 'unchanged' }

    const outcome = await this.buildSummary(
      prepared.messages,
      runtime,
      undefined,
      signal
    )
    if (outcome.status === 'failed')
    {
      if (signal?.aborted) return { status: 'cancelled' }
      return { status: 'failed', error: outcome.reason, cause: outcome.error }
    }
    if (signal?.aborted) return { status: 'cancelled' }

    const committed = this.state.commitSummary(
      prepared.plan,
      outcome.summary,
      new Date().toISOString()
    )
    if (committed.status === 'stale')
    {
      return { status: 'stale', error: STALE_HISTORY_REASON }
    }
    return {
      status: 'replaced',
      result: this.resultForTransition(committed.transition, runtime, 'manual'),
    }
  }

  // when the stored count passes the cap, trim once to the watermark,
  // cutting at a turn start, so the request prefix changes only at this crossing
  enforceHistoryLimit(
    runtime: CompactionRuntime,
    callbacks?: CompactionCallbacks
  ): boolean
  {
    if (this.state.getMessageCount() <= DEFAULT_MAX_HISTORY) return false
    const transition = this.state.trimToMax(HISTORY_TRIM_WATERMARK)
    if (transition.afterMessages === transition.beforeMessages) return false
    const operation = new CompactionOperation(callbacks)
    this.resultForTransition(
      transition,
      runtime,
      'message_limit',
      operation,
      'message_limit'
    )
    operation.settle()
    return true
  }

  // report awaited summary work even when it failed or could not commit
  async compactIfNeeded(options: AutomaticCompactionOptions): Promise<boolean>
  {
    const operation = new CompactionOperation(options.callbacks, options.signal)
    try
    {
      return await this.compactAutomatically(options, operation)
    }
    finally
    {
      operation.settle()
    }
  }

  private async compactAutomatically(
    options: AutomaticCompactionOptions,
    operation: CompactionOperation
  ): Promise<boolean>
  {
    const { runtime, volatileTokens = 0, signal } = options
    if (signal?.aborted) return false
    const totalTokens = this.estimateContextTokens(
      runtime.toolDefinitionTokens,
      volatileTokens
    )

    // prune old tool results before spending one model request on a summary
    if (shouldPrune(this.state.getMessageCount(), totalTokens, this.config))
    {
      // tools, framing & volatile context are not prunable, so the stored
      // history carries the whole reduction
      const overheadTokens = totalTokens - this.state.getEstimatedTokens()
      const transition = this.state.pruneToolResultsToTarget(
        new Date().toISOString(),
        pruneTargetTokens(this.config) - overheadTokens,
        pruneMinimumTokens(this.config)
      )
      if (transition)
      {
        // report the already-committed prune before honoring a late abort
        this.resultForTransition(transition, runtime, 'automatic', operation)
        if (signal?.aborted) return false
      }
    }

    const totalAfterPrune = this.estimateContextTokens(
      runtime.toolDefinitionTokens,
      volatileTokens
    )
    if (
      !shouldCompactByTotal(
        this.state.getMessageCount(),
        totalAfterPrune,
        this.config
      )
    )
    {
      return false
    }

    if (
      this.state.automaticSummariesPaused(
        Math.floor(this.config.contextWindow * SUMMARY_RETRY_GROWTH)
      )
    )
    {
      return false
    }

    const prepared = this.state.prepareSummary({
      mode: 'automatic',
      config: this.config,
    })
    if (!prepared) return false

    const outcome = await this.buildSummary(
      prepared.messages,
      runtime,
      operation,
      signal
    )
    if (outcome.status === 'failed')
    {
      operation.noteFailure(outcome.reason)
      // cancellation is not an automatic-compaction failure
      if (signal?.aborted) return true
      this.state.recordAutomaticSummaryFailure(prepared.plan)
      return true
    }

    if (signal?.aborted) return true

    const committed = this.state.commitSummary(
      prepared.plan,
      outcome.summary,
      new Date().toISOString()
    )
    if (committed.status === 'committed')
    {
      this.resultForTransition(
        committed.transition,
        runtime,
        'automatic',
        operation
      )
    }
    else operation.noteFailure(STALE_HISTORY_REASON)
    return true
  }

  // shrink stored history until a rejected request fits: prune, then history
  // before the active turn, then the turn's older rounds. true when changed
  async compactHistoryForHardFit(
    options: HardFitCompactionOptions
  ): Promise<boolean>
  {
    options.signal?.throwIfAborted()
    const operation = new CompactionOperation(options.callbacks, options.signal)
    try
    {
      return await this.fitHistory({
        ...options,
        startTokens: this.state.getEstimatedTokens(),
        summaryFailed: false,
        operation,
      })
    }
    finally
    {
      operation.settle()
    }
  }

  // room a round's results should have: all of them in full, up to a share of
  // what history may use
  wantedResultTokens(
    budget: RequestBudgetBreakdown,
    calls: number,
    maxResultTokens: number
  ): number
  {
    return Math.min(
      calls * maxResultTokens,
      Math.floor(this.historyRoom(budget) * RESULT_ROOM_SHARE)
    )
  }

  // make room for the pending round's results while the request still fits. it
  // only prunes & summarizes: nothing is dropped, & a failure changes nothing
  async makeResultRoom(
    options: ResultRoomOptions
  ): Promise<{ changed: boolean; summaryFailed: boolean }>
  {
    options.signal?.throwIfAborted()
    const operation = new CompactionOperation(options.callbacks, options.signal)
    const attempt: HardFitAttempt = {
      ...options,
      // the pending reply already read every stored result
      keepNewestRound: false,
      optional: true,
      startTokens: this.state.getEstimatedTokens(),
      summaryFailed: false,
      operation,
    }
    // what is still missing once history shrank since the budget was taken
    const missing = () =>
      options.wantedTokens -
      options.freeTokens -
      (attempt.startTokens - this.state.getEstimatedTokens())
    try
    {
      this.pruneForHardFit(attempt, true)
      const steps = [
        () => this.summarizeOlderTurns(attempt, options.wantedTokens / 2),
        () =>
          this.summarizeOlderRounds(
            attempt,
            Math.max(missing(), options.wantedTokens / 2)
          ),
      ]
      for (const step of steps)
      {
        const paused = this.state.automaticSummariesPaused(
          Math.floor(attempt.budget.promptLimit * SUMMARY_RETRY_GROWTH)
        )
        if (missing() <= 0 || paused || attempt.summaryFailed) break
        await step()
      }
      return {
        changed: this.state.getEstimatedTokens() !== attempt.startTokens,
        summaryFailed: attempt.summaryFailed,
      }
    }
    finally
    {
      operation.settle()
    }
  }

  // the automatic plan leaves earlier handoffs alone until there are several
  private async summarizeOlderTurns(
    attempt: HardFitAttempt,
    minFreedTokens: number
  ): Promise<void>
  {
    const prepared = this.state.prepareSummary({
      mode: 'automatic',
      config: this.config,
    })
    const freed =
      estimateTotalTokens(prepared?.messages ?? []) -
      this.turnSummaryTokens(attempt)
    if (!prepared || freed < minFreedTokens) return
    const summary = await this.hardFitSummary(attempt, prepared.messages)
    if (summary === null)
    {
      this.state.recordAutomaticSummaryFailure(prepared.plan)
      return
    }
    this.reportHardFit(
      attempt,
      this.state.commitSummary(
        prepared.plan,
        summary,
        new Date().toISOString()
      ),
      'automatic'
    )
  }

  private async summarizeOlderRounds(
    attempt: HardFitAttempt,
    minFreedTokens: number
  ): Promise<void>
  {
    const summaryTokens = this.turnSummaryTokens(attempt)
    const prepared = this.prepareRounds(attempt, summaryTokens)
    const rounds = prepared?.messages.filter(({ role }) => role === 'assistant')
    if (
      !prepared ||
      prepared.savedTokens < minFreedTokens ||
      rounds!.length < MIN_EARLY_ROUNDS
    )
    {
      return
    }
    await this.commitRoundSummary(attempt, prepared, summaryTokens)
  }

  private async fitHistory(attempt: HardFitAttempt): Promise<boolean>
  {
    let changed = this.pruneForHardFit(attempt)
    if (this.fitsWithHeadroom(attempt)) return changed

    // a lone frozen summary is re-summarized only when rounds cannot give way
    const liveHistory =
      this.state.indexOf(attempt.anchor) > this.state.getFrozenPrefixLength()
    if (liveHistory)
    {
      changed = (await this.compactHistoryBeforeTurn(attempt)) || changed
      if (this.fitsWithHeadroom(attempt)) return changed
    }

    changed = (await this.compactOlderRounds(attempt)) || changed
    // frozen summaries are given up only when nothing else is left
    if (
      (!liveHistory || attempt.summaryFailed) &&
      this.hardFitOverflow(attempt) > 0
    )
    {
      changed = (await this.compactHistoryBeforeTurn(attempt, true)) || changed
    }
    return changed
  }

  // most stored tokens a hard fit could free while the newest round stays:
  // all it may replace, less the note a drop leaves in each place
  freeableTokens(budget: RequestBudgetBreakdown): number
  {
    const noteTokens = this.dropNoteTokens(budget)
    const history = this.state.prepareSummary({ mode: 'hard-fit' })
    const rounds = this.state.prepareSummary({
      mode: 'in-turn',
      limits: {
        requiredTokens: Infinity,
        targetTokens: Infinity,
        replacementTokens: this.roundReplacementTokens(noteTokens),
        keepNewestRound: true,
      },
    })
    const historyTokens = history
      ? estimateTotalTokens(history.messages) -
        estimateTotalTokens(buildCompactedMessages([], '', [])) -
        noteTokens
      : 0
    return Math.max(historyTokens, 0) + (rounds?.savedTokens ?? 0)
  }

  // prompt tokens the rejected request would have w/ the history kept so far
  private hardFitPromptTokens(attempt: HardFitAttempt): number
  {
    const freed = attempt.startTokens - this.state.getEstimatedTokens()
    return attempt.budget.promptTokens - freed
  }

  private hardFitOverflow(attempt: HardFitAttempt): number
  {
    return this.hardFitPromptTokens(attempt) - attempt.budget.promptLimit
  }

  private fitsWithHeadroom(attempt: HardFitAttempt): boolean
  {
    return hasFitHeadroom(
      this.hardFitPromptTokens(attempt),
      attempt.budget.promptLimit
    )
  }

  // old tool results go first because dropping them costs no model request. an
  // optional prune has to be worth the cache it breaks
  private pruneForHardFit(attempt: HardFitAttempt, optional = false): boolean
  {
    const { budget } = attempt
    const limits = { ...this.config, contextWindow: budget.promptLimit }
    const overheadTokens = budget.promptTokens - attempt.startTokens
    const transition = this.state.pruneToolResultsToTarget(
      new Date().toISOString(),
      pruneTargetTokens(limits) - overheadTokens,
      optional ? pruneMinimumTokens(limits) : 0
    )
    if (!transition) return false
    this.resultForTransition(
      transition,
      attempt.runtime,
      optional ? 'automatic' : 'hard_fit',
      attempt.operation
    )
    return true
  }

  private async compactHistoryBeforeTurn(
    attempt: HardFitAttempt,
    lastResort = false
  ): Promise<boolean>
  {
    if (this.state.indexOf(attempt.anchor) <= 1) return false
    const prepared = this.state.prepareSummary({ mode: 'hard-fit' })
    if (!prepared) return false

    const summary = await this.hardFitSummary(attempt, prepared.messages)
    if (summary !== null)
    {
      const committed = this.state.commitSummary(
        prepared.plan,
        summary,
        new Date().toISOString()
      )
      return this.reportHardFit(attempt, committed, 'hard_fit')
    }

    if (this.hardFitOverflow(attempt) <= 0) return false
    // the last resort needs every token, so it leaves the short excerpt
    if (lastResort) attempt.partialSummary = undefined
    const excerptTokens = this.dropNoteTokens(attempt.budget)
    let { note, noteTokens } = this.takeDropNote(attempt)
    const wrapperTokens = estimateTotalTokens(
      buildCompactedMessages([], '', [])
    )
    const prepareDrop = (tokens: number) =>
      this.state.prepareSummary({
        mode: 'hard-fit',
        drop: {
          frozen: lastResort,
          targetTokens: this.targetTokens(attempt),
          replacementTokens: tokens + wrapperTokens,
        },
      })
    let dropped = prepareDrop(noteTokens)
    // a large cut summary must not block dropping live turns before handoffs go
    if (!dropped && note !== null && noteTokens > excerptTokens)
    {
      note = this.fitPrompt(note, excerptTokens)
      noteTokens = excerptTokens
      dropped = prepareDrop(noteTokens)
    }
    if (!dropped) return false
    return this.reportHardFit(
      attempt,
      this.state.commitDrop(
        dropped.plan,
        note ?? this.dropNote(dropped.messages, noteTokens)
      ),
      'hard_fit'
    )
  }

  // a summary cut by the output limit says more than an excerpt, so a drop
  // uses it whenever it fits the summary share
  private takeDropNote(attempt: HardFitAttempt): {
    note: string | null
    noteTokens: number
  }
  {
    const excerptTokens = this.dropNoteTokens(attempt.budget)
    const partial = attempt.partialSummary
    attempt.partialSummary = undefined
    if (partial === undefined) return { note: null, noteTokens: excerptTokens }

    const text = `${partial}\n\n[this summary was cut by the output limit]`
    const room = Math.floor(
      this.historyRoom(attempt.budget) * IN_TURN_SUMMARY_SHARE
    )
    const note = this.fitPrompt(text, room)
    if (note === null) return { note: null, noteTokens: excerptTokens }
    return {
      note,
      noteTokens: estimateMessageTokens({ role: 'user', content: note }),
    }
  }

  // stored tokens to give up so the next compaction waits for real growth
  private targetTokens(attempt: HardFitAttempt): number
  {
    const { budget } = attempt
    const keepTokens = Math.floor(
      budget.promptLimit - this.historyRoom(budget) * (1 - IN_TURN_KEEP_SHARE)
    )
    return this.hardFitPromptTokens(attempt) - keepTokens
  }

  // most tokens a summary of the turn's rounds may take
  private turnSummaryTokens(attempt: HardFitAttempt): number
  {
    const { runtime, budget } = attempt
    return Math.min(
      requestBudgetCapacity(
        runtime.contextWindow,
        runtime.hostedOutputTokens,
        runtime.maxPromptTokens
      ).summaryResponseReserve,
      Math.floor(this.historyRoom(budget) * IN_TURN_SUMMARY_SHARE)
    )
  }

  // replace planned rounds w/ their summary; false leaves them in place
  private async commitRoundSummary(
    attempt: HardFitAttempt,
    prepared: PreparedConversationSummary,
    summaryTokens: number
  ): Promise<boolean>
  {
    // subtract the skill-reload suffix so it cannot push a good summary over
    // the budgeted replacement size and trigger a drop right after
    const bodyLimit =
      summaryTokens - this.turnSummarySkillsTokens(prepared.messages)
    if (bodyLimit <= 0) return false
    const request = this.state.getMessage(attempt.anchor)
    const excerpt = request && {
      role: 'user' as const,
      content: ellipsize(
        request.displayContent ?? request.content,
        REQUEST_EXCERPT_CHARS
      ),
    }
    const summary = await this.hardFitSummary(attempt, [
      ...(excerpt ? [excerpt] : []),
      ...prepared.messages,
    ])
    if (summary === null) return false
    const fitted = this.fitPrompt(summary, bodyLimit)
    if (fitted === null)
    {
      attempt.summaryFailed = true
      return false
    }
    const committed = this.state.commitSummary(
      prepared.plan,
      fitted,
      new Date().toISOString()
    )
    return this.reportHardFit(attempt, committed, 'in_turn')
  }

  // summarize the active turn's older rounds, or drop them when no summary
  // can be generated or fitted
  private async compactOlderRounds(attempt: HardFitAttempt): Promise<boolean>
  {
    const { budget } = attempt
    const summaryTokens = this.turnSummaryTokens(attempt)
    const prepared = this.prepareRounds(attempt, summaryTokens)
    const changed =
      prepared !== null &&
      prepared.savedTokens >= this.hardFitOverflow(attempt) &&
      (await this.commitRoundSummary(attempt, prepared, summaryTokens))

    if (this.hardFitOverflow(attempt) <= 0) return changed
    attempt.signal?.throwIfAborted()
    const excerptTokens = this.dropNoteTokens(budget)
    let { note, noteTokens } = this.takeDropNote(attempt)
    // keep a complete earlier turn summary intact without duplicating it inside
    // a cut summary that already summarized it
    const earlier = this.earlierTurnSummary(attempt)
    const withEarlier = earlier
      ? this.prepareRounds(attempt, excerptTokens + earlier.tokens)
      : null
    const keepsEarlier =
      withEarlier !== null &&
      withEarlier.savedTokens >= this.hardFitOverflow(attempt)
    if (keepsEarlier)
    {
      const dropLimit = Math.max(
        excerptTokens - this.turnSummarySkillsTokens(withEarlier.messages),
        0
      )
      const committed = this.state.commitDrop(
        withEarlier.plan,
        `${earlier!.text}\n\n${this.dropNote(withEarlier.messages.slice(1), dropLimit)}`
      )
      return this.reportHardFit(attempt, committed, 'in_turn') || changed
    }

    let dropped = this.prepareRounds(attempt, noteTokens)
    if (!dropped && note !== null && noteTokens > excerptTokens)
    {
      note = this.fitPrompt(note, excerptTokens)
      noteTokens = excerptTokens
      dropped = this.prepareRounds(attempt, noteTokens)
    }
    if (!dropped) return changed
    const dropLimit = Math.max(
      noteTokens - this.turnSummarySkillsTokens(dropped.messages),
      0
    )
    const dropText =
      (note !== null ? this.fitPrompt(note, dropLimit) : null) ??
      this.dropNote(dropped.messages, dropLimit)
    const committed = this.state.commitDrop(dropped.plan, dropText)
    return this.reportHardFit(attempt, committed, 'in_turn') || changed
  }

  private earlierTurnSummary(
    attempt: HardFitAttempt
  ): { text: string; tokens: number } | null
  {
    const message =
      this.state.getMessages()[this.state.indexOf(attempt.anchor) + 1]
    if (!message?.content.startsWith(TURN_SUMMARY_MARKER)) return null
    const sep = message.content.indexOf('\n\n')
    if (sep === -1) return null
    return {
      text: message.content.slice(sep + 2),
      tokens: estimateMessageTokens(message),
    }
  }

  private prepareRounds(
    attempt: HardFitAttempt,
    textTokens: number
  ): PreparedConversationSummary | null
  {
    return this.state.prepareSummary({
      mode: 'in-turn',
      limits: {
        requiredTokens: this.hardFitOverflow(attempt),
        targetTokens: this.targetTokens(attempt),
        replacementTokens: this.roundReplacementTokens(textTokens),
        keepNewestRound: attempt.keepNewestRound,
      },
    })
  }

  private roundReplacementTokens(textTokens: number): number
  {
    return textTokens + estimateMessageTokens(buildTurnSummaryMessage(''))
  }

  private turnSummarySkillsTokens(dropped: readonly OllamaMessage[]): number
  {
    return Math.max(
      estimateMessageTokens(buildTurnSummaryMessage('', dropped)) -
        estimateMessageTokens(buildTurnSummaryMessage('')),
      0
    )
  }

  // prompt space left for history once everything else in the request is paid
  private historyRoom(budget: RequestBudgetBreakdown): number
  {
    const fixedTokens = budget.promptTokens - budget.categories.storedHistory
    return Math.max(budget.promptLimit - fixedTokens, 0)
  }

  private dropNoteTokens(budget: RequestBudgetBreakdown): number
  {
    return Math.min(
      DROP_NOTE_MAX_TOKENS,
      Math.floor(this.historyRoom(budget) / 8)
    )
  }

  // a dropped stretch leaves the ends of its transcript behind
  private dropNote(messages: OllamaMessage[], maxTokens: number): string
  {
    const transcript = formatMessagesForSummary(
      stripThinkingForCompaction(messages)
    )
    return this.fitPrompt(transcript, maxTokens) ?? ''
  }

  // null covers a failed or empty summary. an abort propagates instead, & so
  // does a lost server: the turn is about to fail on it, so history stays
  private async hardFitSummary(
    attempt: HardFitAttempt,
    messages: OllamaMessage[]
  ): Promise<string | null>
  {
    attempt.signal?.throwIfAborted()
    if (attempt.summaryFailed) return null
    const outcome = await this.buildSummary(
      messages,
      attempt.runtime,
      attempt.operation,
      attempt.signal
    )
    attempt.signal?.throwIfAborted()
    if (outcome.status === 'ok') return outcome.summary
    attempt.summaryFailed = true
    attempt.partialSummary = outcome.partial
    attempt.operation.noteFailure(outcome.reason)
    if (!attempt.optional && outcome.error instanceof InferenceConnectionError)
      throw outcome.error
    return null
  }

  private reportHardFit(
    attempt: HardFitAttempt,
    committed: ConversationSummaryCommit,
    cause: CompactionCause
  ): boolean
  {
    if (committed.status === 'stale')
    {
      attempt.operation.noteFailure(STALE_HISTORY_REASON)
      return false
    }
    this.resultForTransition(
      committed.transition,
      attempt.runtime,
      cause,
      attempt.operation,
      committed.transition.type === 'trimmed' ? 'summary_failed' : undefined
    )
    return true
  }

  private contextTokensForStored(
    storedTokens: number,
    messageCount: number,
    toolDefinitionTokens: number,
    volatileTokens = 0
  ): number
  {
    return (
      storedTokens +
      toolDefinitionTokens +
      estimateRequestFramingTokens(messageCount) +
      volatileTokens
    )
  }

  private resultForTransition(
    transition: ConversationTransition,
    runtime: CompactionRuntime,
    cause: CompactionCause,
    callbacks?: CompactionCallbacks,
    trimReason?: CompactionResult['trimReason']
  ): CompactionResult
  {
    const result: CompactionResult = {
      type: transition.type,
      beforeTokens: this.contextTokensForStored(
        transition.beforeStoredTokens,
        transition.beforeMessages,
        runtime.toolDefinitionTokens
      ),
      afterTokens: this.contextTokensForStored(
        transition.afterStoredTokens,
        transition.afterMessages,
        runtime.toolDefinitionTokens
      ),
      beforeMessages: transition.beforeMessages,
      afterMessages: transition.afterMessages,
      cause,
      ...(transition.prunedResults === undefined
        ? {}
        : { prunedResults: transition.prunedResults }),
      ...(transition.prunedThinking === undefined
        ? {}
        : { prunedThinking: transition.prunedThinking }),
      ...(transition.removedToolResults === undefined
        ? {}
        : { removedToolResults: transition.removedToolResults }),
      ...(transition.removedReasoning === undefined
        ? {}
        : { removedReasoning: transition.removedReasoning }),
      ...(trimReason === undefined ? {} : { trimReason }),
    }
    callbacks?.onResult?.(result)
    return result
  }

  // preserve instructions and the newest transcript tail within the prompt
  private fitPrompt(content: string, maxTokens: number): string | null
  {
    const fits = (candidate: string) =>
      estimateModelRequestMessageTokens({
        role: 'user',
        content: candidate,
      }) <= maxTokens
    if (fits(content)) return content

    const marker = '\n\n[older transcript middle omitted to fit budget]\n\n'
    if (!fits(marker)) return null
    let low = 0
    let high = content.length
    let best = marker

    while (low <= high)
    {
      const retained = Math.floor((low + high) / 2)
      const headChars = Math.min(Math.floor(retained / 3), 2_000)
      const tailChars = Math.max(retained - headChars, 0)
      const candidate = `${content.slice(0, headChars)}${marker}${
        tailChars > 0 ? content.slice(-tailChars) : ''
      }`
      if (fits(candidate))
      {
        best = candidate
        low = retained + 1
      }
      else
      {
        high = retained - 1
      }
    }
    return best
  }

  // build a model-generated summary; failures keep their cause for /compact
  private async buildSummary(
    messagesToSummarize: OllamaMessage[],
    runtime: CompactionRuntime,
    callbacks?: CompactionCallbacks,
    signal?: AbortSignal
  ): Promise<SummaryOutcome>
  {
    const cleaned = stripThinkingForCompaction(messagesToSummarize)
    const fullPrompt = buildCompactionPrompt(cleaned)
    const capacity = requestBudgetCapacity(
      runtime.contextWindow,
      runtime.hostedOutputTokens,
      runtime.maxPromptTokens,
      true,
      runtime.promptScale
    )
    const systemMessage: ModelRequestMessage = {
      role: 'system',
      content: COMPACTION_SYSTEM_PROMPT,
    }
    const promptTokens =
      capacity.summaryPromptLimit -
      estimateModelRequestMessageTokens(systemMessage) -
      estimateRequestFramingTokens(2)
    const compactionPrompt = this.fitPrompt(fullPrompt, promptTokens)
    if (compactionPrompt === null)
    {
      return summaryFailure(
        'The summary request does not fit the context window'
      )
    }
    let summary = ''
    let doneReason: string | undefined

    callbacks?.onStart?.()

    try
    {
      for await (const chunk of this.client.chatStream(
        {
          model: runtime.model,
          messages: [
            systemMessage,
            { role: 'user', content: compactionPrompt },
          ],
          num_ctx: runtime.numCtx,
          num_predict: capacity.summaryResponseReserve,
          strictContext: true,
          // summaries need little reasoning, and hosted effort is billed
          think: capacity.hosted ? 'low' : false,
        },
        signal
      ))
      {
        signal?.throwIfAborted()
        if (chunk.message.content) summary += chunk.message.content
        if (chunk.done_reason !== undefined) doneReason = chunk.done_reason
      }
      // hosted streams end quietly on abort, leaving a partial summary
      signal?.throwIfAborted()
    }
    catch (error)
    {
      return summaryFailure('The summary request failed', error)
    }

    if (doneReason === 'length')
    {
      return summaryFailure(
        'The summary response reached its output token limit and was truncated',
        undefined,
        summary.trim() ? summary : undefined
      )
    }
    if (!summary.trim())
    {
      return summaryFailure('The model returned an empty summary')
    }
    return { status: 'ok', summary }
  }
}
