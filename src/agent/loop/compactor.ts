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
  pruneTargetTokens,
  shouldCompactByTotal,
  shouldPrune,
  stripThinkingForCompaction,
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

// share of that room one turn summary may take
const IN_TURN_SUMMARY_SHARE = 0.25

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
  | { status: 'failed'; error: Error; reason: string }

// internal manual outcome keeps the original Error so forceCompact can rethrow it
type InternalForceCompactOutcome =
  | { status: 'replaced'; result: CompactionResult }
  | { status: 'unchanged' }
  | { status: 'cancelled' }
  | { status: 'stale'; error: string }
  | { status: 'failed'; error: string; cause: Error }

function summaryFailure(reason: string, cause?: unknown): SummaryOutcome
{
  return {
    status: 'failed',
    error: cause === undefined ? new Error(reason) : toError(cause),
    reason,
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

// one attempt to fit a rejected request
interface HardFitAttempt extends HardFitCompactionOptions
{
  startTokens: number
  // a summarizer that failed once is not asked again in this attempt
  summaryFailed: boolean
  operation: CompactionOperation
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
        pruneTargetTokens(this.config) - overheadTokens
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
      const failure = this.state.recordAutomaticSummaryFailure(
        prepared.plan,
        DEFAULT_MAX_HISTORY
      )
      if (failure.status === 'recorded' && failure.transition)
      {
        this.resultForTransition(
          failure.transition,
          runtime,
          'automatic',
          operation,
          'summary_failed'
        )
      }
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
    if (!liveHistory && this.hardFitOverflow(attempt) > 0)
    {
      changed = (await this.compactHistoryBeforeTurn(attempt)) || changed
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

  // old tool results go first because dropping them costs no model request
  private pruneForHardFit(attempt: HardFitAttempt): boolean
  {
    const { budget } = attempt
    const overheadTokens = budget.promptTokens - attempt.startTokens
    const transition = this.state.pruneToolResultsToTarget(
      new Date().toISOString(),
      pruneTargetTokens({ ...this.config, contextWindow: budget.promptLimit }) -
        overheadTokens
    )
    if (!transition) return false
    this.resultForTransition(
      transition,
      attempt.runtime,
      'hard_fit',
      attempt.operation
    )
    return true
  }

  private async compactHistoryBeforeTurn(
    attempt: HardFitAttempt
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
    return this.reportHardFit(
      attempt,
      this.state.commitDrop(
        prepared.plan,
        this.dropNote(prepared.messages, this.dropNoteTokens(attempt.budget))
      ),
      'hard_fit'
    )
  }

  // summarize the active turn's older rounds, or drop them when no summary
  // can be generated or fitted
  private async compactOlderRounds(attempt: HardFitAttempt): Promise<boolean>
  {
    const { runtime, budget } = attempt
    const summaryTokens = Math.min(
      requestBudgetCapacity(
        runtime.contextWindow,
        runtime.hostedOutputTokens,
        runtime.maxPromptTokens
      ).summaryResponseReserve,
      Math.floor(this.historyRoom(budget) * IN_TURN_SUMMARY_SHARE)
    )
    let changed = false
    const prepared = this.prepareRounds(attempt, summaryTokens)
    if (prepared && prepared.savedTokens >= this.hardFitOverflow(attempt))
    {
      const request = this.state.getMessage(attempt.anchor)
      const summary = await this.hardFitSummary(attempt, [
        ...(request
          ? [
              {
                role: 'user' as const,
                content: ellipsize(
                  request.displayContent ?? request.content,
                  REQUEST_EXCERPT_CHARS
                ),
              },
            ]
          : []),
        ...prepared.messages,
      ])
      const fitted =
        summary === null ? null : this.fitPrompt(summary, summaryTokens)
      if (fitted !== null)
      {
        const committed = this.state.commitSummary(
          prepared.plan,
          fitted,
          new Date().toISOString()
        )
        changed = this.reportHardFit(attempt, committed, 'in_turn')
      }
    }

    if (this.hardFitOverflow(attempt) <= 0) return changed
    attempt.signal?.throwIfAborted()
    const noteTokens = this.dropNoteTokens(budget)
    const dropped = this.prepareRounds(attempt, noteTokens)
    if (!dropped) return changed
    const committed = this.state.commitDrop(
      dropped.plan,
      this.dropNote(dropped.messages, noteTokens)
    )
    return this.reportHardFit(attempt, committed, 'in_turn') || changed
  }

  private prepareRounds(
    attempt: HardFitAttempt,
    textTokens: number
  ): PreparedConversationSummary | null
  {
    const { budget } = attempt
    const keepTokens = Math.floor(
      budget.promptLimit - this.historyRoom(budget) * (1 - IN_TURN_KEEP_SHARE)
    )
    return this.state.prepareSummary({
      mode: 'in-turn',
      limits: {
        requiredTokens: this.hardFitOverflow(attempt),
        targetTokens: this.hardFitPromptTokens(attempt) - keepTokens,
        replacementTokens: this.roundReplacementTokens(textTokens),
        keepNewestRound: attempt.keepNewestRound,
      },
    })
  }

  private roundReplacementTokens(textTokens: number): number
  {
    return textTokens + estimateMessageTokens(buildTurnSummaryMessage(''))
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
    attempt.operation.noteFailure(outcome.reason)
    if (outcome.error instanceof InferenceConnectionError) throw outcome.error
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
        'The summary response reached its output token limit and was truncated'
      )
    }
    if (!summary.trim())
    {
      return summaryFailure('The model returned an empty summary')
    }
    return { status: 'ok', summary }
  }
}
