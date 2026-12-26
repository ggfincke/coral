// src/acp/session-insights.ts
// project content-free request estimates and per-call timing for negotiated clients

import { randomUUID } from 'node:crypto'
import type { AgentContext, Usage } from '@agentclientprotocol/sdk/unstable'
import { methods } from '@agentclientprotocol/sdk/unstable'
import type { CompactionResult } from '../agent/state/compaction.js'
import type { TokenUsage } from '../agent/contracts.js'
import type { Agent } from '../agent/agent.js'
import type { RequestBudgetBreakdown } from '../agent/request/budget.js'
import { parseModelRef } from '../providers/model-ref.js'
import type { SessionCostSnapshot } from '../types/session-cost.js'

export const INSIGHTS_KEY = 'coral.dev/session'
export const COMPACT_KEY = 'coral.dev/compact'

type ChangeKind =
  CompactionResult['type'] | 'cancelled' | 'failed' | 'unchanged' | 'stale'

interface ContextChange
{
  sequence: number
  kind: ChangeKind
  cause:
    | 'hard_fit'
    | 'in_turn'
    | 'manual'
    | 'automatic'
    | 'message_limit'
    | 'summary_failed'
  before?: number
  after?: number
  results?: number
  reasoning?: number
  removed?: number
}

type InsightAgent = Pick<Agent, 'getModel'> &
  Partial<
    Pick<
      Agent,
      | 'getModelControls'
      | 'getIdleBudget'
      | 'getSessionCost'
      | 'getEstimatedTokens'
      | 'getContextCap'
    >
  >

export function completeCost(costs?: SessionCostSnapshot)
{
  if (
    !costs ||
    costs.historicalUsageUnknown ||
    !costs.entries.length ||
    costs.entries.some(
      (entry) =>
        entry.unpricedRequests ||
        entry.missingUsageRequests ||
        entry.partialRequests
    )
  )
    return undefined
  return {
    amount: costs.entries.reduce((sum, entry) => sum + entry.usd, 0),
    currency: 'USD',
  }
}

interface TurnCost
{
  usd?: number
  // some requests had no price or no usage, so usd is only the known part
  partial: boolean
}

// what the session spent since a snapshot, subagents & summaries included
function costSince(
  before: SessionCostSnapshot | undefined,
  after: SessionCostSnapshot | undefined
): TurnCost
{
  let usd: number | undefined
  let unknown = 0
  for (const entry of after?.entries ?? [])
  {
    const old = before?.entries.find(
      (candidate) =>
        candidate.model === entry.model &&
        candidate.serviceTier === entry.serviceTier
    )
    const requests = entry.requests - (old?.requests ?? 0)
    const uncounted =
      entry.unpricedRequests -
      (old?.unpricedRequests ?? 0) +
      entry.missingUsageRequests -
      (old?.missingUsageRequests ?? 0)
    unknown +=
      uncounted + (entry.partialRequests ?? 0) - (old?.partialRequests ?? 0)
    const delta = entry.usd - (old?.usd ?? 0)
    if (requests > uncounted || delta !== 0) usd = (usd ?? 0) + delta
  }
  return { usd, partial: usd !== undefined && unknown > 0 }
}

function budgetDetails(plan: RequestBudgetBreakdown)
{
  const {
    promptLimit,
    promptTokens,
    contextWindow,
    responseReserve,
    categories,
  } = plan
  const history = categories.storedHistory
  const instructions =
    categories.systemBase +
    categories.projectContext +
    categories.toolDefinitions
  return {
    promptLimit,
    promptTokens,
    contextWindow,
    responseReserve,
    history,
    instructions,
    other: Math.max(0, promptTokens - history - instructions),
  }
}

function replyDetails(sample: TokenUsage)
{
  const ms = (ns?: number) => (ns === undefined ? undefined : ns / 1_000_000)
  return {
    inputTokens: sample.missingPromptTokens ? undefined : sample.promptTokens,
    outputTokens: sample.missingCompletionTokens
      ? undefined
      : sample.completionTokens,
    cachedInputTokens: sample.cachedPromptTokens,
    evalMs: ms(sample.evalDurationNs),
    promptEvalMs: ms(sample.promptEvalDurationNs),
    loadMs: ms(sample.loadDurationNs),
    thinkingOmitted: sample.thinkingOmitted,
    firstTokenMs: sample.firstTokenMs,
    firstThinkingMs: sample.firstThinkingMs,
    firstContentMs: sample.firstContentMs,
    elapsedMs: sample.elapsedMs,
  }
}

// the server's own prompt count; undefined when it sent none worth trusting
export function measuredPromptTokens(sample: TokenUsage): number | undefined
{
  return !sample.missingPromptTokens && sample.promptTokens > 0
    ? sample.promptTokens
    : undefined
}

export class SessionInsights
{
  private readonly generation = randomUUID()
  private revision = 0
  private changeSequence = 0
  private model = ''
  private lastReply?: ReturnType<typeof replyDetails>
  private candidate?: ReturnType<typeof replyDetails>
  private answerRevision?: number
  // server count of the accepted answer's prompt & reply. it describes the
  // history only until the publish that ends the turn, so that one uses it up
  private measuredTokens?: number
  // whether the running turn's latest `used` is Coral's own estimate
  private usedEstimated = true
  private missingInput = false
  private missingOutput = false
  private costAtStart?: SessionCostSnapshot
  private reportedCost: TurnCost = { partial: false }
  private cachePartial = false
  private inputObserved = false
  private outputObserved = false

  private readonly changes: ContextChange[] = []

  constructor(
    private readonly agent: InsightAgent,
    private readonly canCompact = false
  )
  {}

  record(kind: ChangeKind, result?: CompactionResult, manual = false): void
  {
    this.measuredTokens = undefined
    // clients validate the cause list & drop the whole update on a new value
    const trimReason =
      result?.trimReason === 'summary_too_large'
        ? 'summary_failed'
        : result?.trimReason
    // the summary, or the note a drop leaves, is itself one of the messages
    const leavesNote =
      result?.type === 'summarized' ||
      (result?.type === 'trimmed' && trimReason !== 'message_limit')
    this.changes.push({
      sequence: ++this.changeSequence,
      kind,
      cause: manual ? 'manual' : (trimReason ?? result?.cause ?? 'automatic'),
      before: result?.beforeTokens,
      after: result?.afterTokens,
      results: result?.removedToolResults ?? result?.prunedResults,
      reasoning: result?.removedReasoning ?? result?.prunedThinking,
      removed: result
        ? Math.max(
            0,
            result.beforeMessages - result.afterMessages + (leavesNote ? 1 : 0)
          )
        : undefined,
    })
    if (this.changes.length > 32) this.changes.shift()
  }

  beginTurn(): void
  {
    this.changes.length = 0
    this.candidate = undefined
    this.measuredTokens = undefined
    this.usedEstimated = true
    this.costAtStart = this.agent.getSessionCost?.()
    this.reportedCost = { partial: false }
    this.missingInput = this.missingOutput = this.cachePartial = false
    this.inputObserved = this.outputObserved = false
  }

  acceptAnswer(): void
  {
    if (!this.candidate) return
    this.lastReply = this.candidate
    this.answerRevision = this.revision
    const { inputTokens, outputTokens } = this.candidate
    this.measuredTokens =
      inputTokens !== undefined &&
      inputTokens > 0 &&
      outputTokens !== undefined &&
      outputTokens > 0
        ? inputTokens + outputTokens
        : undefined
  }

  private snapshot()
  {
    const model = this.agent.getModel()
    if (model !== this.model)
    {
      this.lastReply = undefined
      this.answerRevision = undefined
      this.measuredTokens = undefined
      this.model = model
    }
    return {
      version: 1,
      generation: this.generation,
      canCompact: this.canCompact,
      changes: this.changes.length ? this.changes.slice() : undefined,
      revision: ++this.revision,
      model,
    }
  }

  contextTokens(): number | undefined
  {
    return this.agent.getEstimatedTokens?.()
  }

  observe(sample: TokenUsage, usage: Usage)
  {
    this.candidate = replyDetails(sample)
    this.usedEstimated = measuredPromptTokens(sample) === undefined
    this.missingInput ||= !!sample.missingPromptTokens
    this.missingOutput ||= !!sample.missingCompletionTokens
    this.inputObserved ||= !sample.missingPromptTokens
    this.outputObserved ||= !sample.missingCompletionTokens
    this.cachePartial ||= sample.cachedPromptTokens === undefined
    return this.turnDetails(this.turnCost(), usage)
  }

  // a request after the last reply (failed, a subagent's or a summary) changes
  // the turn's cost w/o another reply to carry it
  finishTurn(usage?: Usage)
  {
    const cost = this.turnCost()
    return cost.usd === this.reportedCost.usd &&
      cost.partial === this.reportedCost.partial
      ? undefined
      : this.turnDetails(cost, usage)
  }

  private turnCost(): TurnCost
  {
    return costSince(this.costAtStart, this.agent.getSessionCost?.())
  }

  // tokens cover the main agent only; the cost covers every request
  private turnDetails(cost: TurnCost, usage?: Usage)
  {
    this.reportedCost = cost
    return {
      [INSIGHTS_KEY]: {
        ...this.snapshot(),
        usedEstimated: this.usedEstimated,
        turn: {
          inputTokens: this.inputObserved ? usage?.inputTokens : undefined,
          outputTokens: this.outputObserved ? usage?.outputTokens : undefined,
          cachedInputTokens: usage?.cachedReadTokens,
          cacheCreationTokens: usage?.cachedWriteTokens,
          costUsd: cost.usd,
          partial: this.missingInput || this.missingOutput || cost.partial,
          cachePartial: this.cachePartial,
        },
      },
    }
  }

  // optional diagnostics cannot invalidate a binding or a saved turn
  async publish(client: AgentContext, sessionId: string): Promise<void>
  {
    await this.send(client, sessionId).catch(() => undefined)
  }

  private async send(client: AgentContext, sessionId: string): Promise<void>
  {
    const plan = this.agent.getIdleBudget?.()
    if (!plan) return
    const snapshot = this.snapshot()
    const cap = this.agent.getContextCap?.()
    const cost =
      parseModelRef(snapshot.model).provider === 'ollama'
        ? undefined
        : completeCost(this.agent.getSessionCost?.())
    const measured = this.measuredTokens
    this.measuredTokens = undefined
    const used =
      measured ?? this.agent.getEstimatedTokens?.() ?? plan.promptTokens
    await client.notify(methods.client.session.update, {
      sessionId,
      update: {
        sessionUpdate: 'usage_update',
        size: plan.contextWindow,
        used: Math.min(plan.contextWindow, Math.max(0, used)),
        ...(cost ? { cost } : {}),
        _meta: {
          [INSIGHTS_KEY]: {
            ...snapshot,
            usedEstimated: measured === undefined,
            budget: budgetDetails(plan),
            lastReply: this.lastReply,
            answerRevision: this.answerRevision,
            native: cap?.native ?? this.agent.getModelControls?.().native,
            profile:
              this.agent.getModelControls?.().effectiveProfile ??
              this.agent.getModelControls?.().contextProfile,
            capSource: cap?.source,
          },
        },
      },
    })
  }
}
