// src/agent/loop/request-planner.ts
// deterministic model-request planning and fallback policy

import type {
  ModelRequestMessage,
  OllamaMessage,
  OllamaTool,
} from '../../types/inference.js'
import { CHARS_PER_TOKEN } from '../../utils/limits.js'
import {
  appendAttachmentContext,
  materializeAttachments,
  materializeAttachmentsToFit,
  type AttachmentCapture,
  type AttachmentMaterialization,
} from '../request/attachments.js'
import {
  attachmentAllowanceForFixedCost,
  createRequestBudgetBreakdown,
  requestBudgetCapacity,
  type RequestBudgetBreakdown,
} from '../request/budget.js'
import { compactGitContext } from '../request/git-context.js'
import {
  estimateModelRequestMessageDeltaTokens,
  estimateModelRequestMessageTokens,
  estimateModelRequestMessagesTokens,
  estimateModelRequestToolTokens,
  estimateRequestFramingTokens,
  GIT_CONTEXT_SEPARATOR,
  toModelRequestMessage,
} from '../request/projection.js'

// stands in for a snapshot dropped for space while an older one stays in history
const STALE_GIT_CONTEXT =
  'Automatic Coral note, not a user message: the repository changed since the last Git snapshot in this conversation; call git tools for its current state.'

// shortest notice that files the model read have changed on disk
const FILE_CHANGE_WARNING: OllamaMessage = {
  role: 'user',
  content:
    'Previously observed workspace files changed on disk. Reread relevant files before relying on earlier contents or editing them.',
}

// room for a file-change notice that names a few files
const FIRST_NOTICE_TOKENS = 128

export interface RequestPlanningSnapshot
{
  contextWindow: number
  storedMessages: readonly OllamaMessage[]
  activeIndex: number
  cleanActiveContent: string
  baseSystemContent: string
  tools: readonly OllamaTool[]
}

export interface PendingAttachmentPlan
{
  capture: AttachmentCapture
  maxChars: number
}

export interface PlacedFileNotice
{
  // stored-message index this notice goes in front of
  at: number
  message: OllamaMessage
}

export interface ModelRequestPlanInput extends RequestPlanningSnapshot
{
  // request-only file-change notices in ascending stored-message order
  fileNotices?: readonly PlacedFileNotice[]
  // whether any observed file is currently stale; decides whether tight-budget
  // degradation keeps a short warning or drops already-superseded notices
  hasStaleFiles?: boolean
  // cut reply being continued; always the last messages of the request
  heldReply?: readonly OllamaMessage[]
  pendingAttachments?: PendingAttachmentPlan
  historyCompactionAvailable: boolean
}

export interface AttachmentCommit
{
  content: string
  materialization: AttachmentMaterialization
}

export interface PreparedModelRequest
{
  messages: ModelRequestMessage[]
  budget: RequestBudgetBreakdown
  systemContent: string
  // snapshot text this request carries on the active turn; the caller stores
  // it so later requests project the same bytes
  gitContext: string | null
  // exact file-change notices spliced into messages
  fileNotices: readonly PlacedFileNotice[]
  attachmentCommit?: AttachmentCommit
}

export type ModelRequestPlan =
  | {
      kind: 'prepared'
      request: PreparedModelRequest
    }
  | {
      kind: 'needs_history_compaction'
      budget: RequestBudgetBreakdown
      systemContent: string
      fileNotices?: readonly PlacedFileNotice[]
    }

export interface RequestMeasurementInput
{
  contextWindow: number
  messages: readonly ModelRequestMessage[]
  activeIndex: number
  cleanActiveContent: string
  baseSystemContent: string
  tools: readonly OllamaTool[]
  // snapshot suffix on the active message; earlier turns count as history
  gitContext: string | null
  fileNotices?: readonly OllamaMessage[]
  heldReply?: readonly OllamaMessage[]
}

export interface SystemPromptFitInput
{
  contextWindow: number
  activeContent: string
  tools: readonly OllamaTool[]
  desiredProjectContextBudget: number
  systemContentAt: (projectContextBudget: number) => string
}

export interface SystemPromptPlan
{
  content: string
  promptLimit: number
  budget: RequestBudgetBreakdown
}

export interface AttachmentBudgetInput
{
  contextWindow: number
  systemContent: string
  cleanActiveContent: string
  tools: readonly OllamaTool[]
}

export interface ToolResultReservationInput extends RequestPlanningSnapshot
{
  assistantMessage: OllamaMessage
  minimumResultMessages: readonly OllamaMessage[]
  // notices this round's request carried; they stay until history rewrites
  fileNotices?: readonly OllamaMessage[]
  historyCompactionAvailable: boolean
  // the caller knows the model ref even when a pinned window lacks metadata
  allowDropThinking?: boolean
  // the threshold below which the caller would compact for result space
  wantedResultTokens?: (budget: RequestBudgetBreakdown) => number
}

export interface ToolResultAllowanceSeed
{
  minimumTokens: readonly number[]
  remainingTokens: number
}

export interface PreparedToolResultReservation
{
  budget: RequestBudgetBreakdown
  systemContent: string
  allowance: ToolResultAllowanceSeed
}

export type ToolResultReservationPlan =
  | {
      kind: 'prepared'
      reservation: PreparedToolResultReservation
    }
  | {
      kind: 'needs_history_compaction'
      budget: RequestBudgetBreakdown
      systemContent: string
    }
  | {
      kind: 'overflow'
      budget: RequestBudgetBreakdown
      systemContent: string
    }

interface RequestCandidate
{
  messages: ModelRequestMessage[]
  budget: RequestBudgetBreakdown
}

// plan exact model requests without owning conversation state or compaction
export class RequestPlanner
{
  // hosted output cap from model metadata; undefined keeps the local profile
  private hostedOutputTokens?: number
  // observed over estimated prompt tokens; 1 trusts the estimate
  private promptScale = 1

  constructor(
    // local prompt cap; undefined keeps the generic one
    private maxPromptTokens?: number,
    private readonly thinking = true
  )
  {}

  setMaxPromptTokens(tokens: number | undefined): void
  {
    this.maxPromptTokens = tokens
  }

  setHostedOutputTokens(tokens: number | undefined): void
  {
    this.hostedOutputTokens = tokens
  }

  setPromptScale(scale: number): void
  {
    this.promptScale = scale
  }

  fitSystemPrompt(input: SystemPromptFitInput): SystemPromptPlan
  {
    const capacity = requestBudgetCapacity(
      input.contextWindow,
      this.hostedOutputTokens,
      this.maxPromptTokens,
      this.thinking,
      this.promptScale
    )
    const baseContent = input.systemContentAt(0)
    const baseMessage: ModelRequestMessage = {
      role: 'system',
      content: baseContent,
    }
    const activeBase: ModelRequestMessage = {
      role: 'user',
      content: input.activeContent,
    }
    const fixedCategories = {
      systemBase: estimateModelRequestMessageTokens(baseMessage),
      activeTurnBase: estimateModelRequestMessageTokens(activeBase),
      toolDefinitions: estimateModelRequestToolTokens(input.tools),
      framing: estimateRequestFramingTokens(2),
    }
    const baseBudget = createRequestBudgetBreakdown(
      input.contextWindow,
      fixedCategories,
      this.hostedOutputTokens,
      this.maxPromptTokens,
      this.thinking,
      this.promptScale
    )
    if (!baseBudget.fits)
    {
      return {
        content: baseContent,
        promptLimit: capacity.promptLimit,
        budget: baseBudget,
      }
    }

    const desiredContent = input.systemContentAt(
      input.desiredProjectContextBudget
    )
    const desiredBudget = this.systemPromptBudget(
      input.contextWindow,
      fixedCategories,
      baseMessage,
      desiredContent
    )
    if (desiredBudget.fits)
    {
      return {
        content: desiredContent,
        promptLimit: capacity.promptLimit,
        budget: desiredBudget,
      }
    }

    let low = 0
    let high = Math.max(input.desiredProjectContextBudget - 1, 0)
    let bestContent = baseContent
    let bestBudget = baseBudget

    while (low <= high)
    {
      const projectContextBudget = Math.floor((low + high) / 2)
      const content = input.systemContentAt(projectContextBudget)
      const candidate = this.systemPromptBudget(
        input.contextWindow,
        fixedCategories,
        baseMessage,
        content
      )

      if (candidate.fits)
      {
        bestContent = content
        bestBudget = candidate
        low = projectContextBudget + 1
      }
      else
      {
        high = projectContextBudget - 1
      }
    }

    return {
      content: bestContent,
      promptLimit: capacity.promptLimit,
      budget: bestBudget,
    }
  }

  attachmentBudgetChars(input: AttachmentBudgetInput): number
  {
    const fixedPromptTokens =
      estimateModelRequestMessageTokens({
        role: 'system',
        content: input.systemContent,
      }) +
      estimateModelRequestMessageTokens({
        role: 'user',
        content: input.cleanActiveContent,
      }) +
      estimateModelRequestToolTokens(input.tools) +
      estimateRequestFramingTokens(2)
    const capacity = requestBudgetCapacity(
      input.contextWindow,
      this.hostedOutputTokens,
      this.maxPromptTokens,
      this.thinking,
      this.promptScale
    )
    return (
      attachmentAllowanceForFixedCost(capacity.promptLimit, fixedPromptTokens) *
      CHARS_PER_TOKEN
    )
  }

  planModelRequest(input: ModelRequestPlanInput): ModelRequestPlan
  {
    const currentSystem = input.storedMessages[0]
    if (!currentSystem || currentSystem.role !== 'system')
    {
      throw new Error('Request planning requires a system message')
    }
    const storedActive = this.activeMessage(input)

    const fullMaterialization = input.pendingAttachments
      ? materializeAttachments(
          input.pendingAttachments.capture,
          input.pendingAttachments.maxChars
        )
      : undefined
    let systemContent = currentSystem.content
    // start from the stored snapshot so a degrade stays in place for the turn
    let gitContext = storedActive.gitContext ?? null
    let fileNotices: readonly PlacedFileNotice[] = input.fileNotices ?? []
    let finalMaterialization = fullMaterialization
    // each step changes one binding and re-measures with the current values
    const measureWith = (attachmentContext?: string | null) =>
      this.requestCandidate(
        input,
        systemContent,
        gitContext,
        fileNotices,
        attachmentContext
      )
    const measure = () => measureWith(finalMaterialization?.context)
    const fitAttachments = (pending: PendingAttachmentPlan) =>
    {
      finalMaterialization = materializeAttachmentsToFit(
        pending.capture,
        pending.maxChars,
        (context) => measureWith(context).budget.fits
      )
    }
    let candidate = measure()

    // degrade volatile repository detail before durable context. an older
    // snapshot left in history must not read as the current one
    const droppedGitContext = input.storedMessages
      .slice(0, input.activeIndex)
      .some((message) => message.gitContext !== undefined)
      ? STALE_GIT_CONTEXT
      : null
    if (
      !candidate.budget.fits &&
      gitContext &&
      gitContext !== droppedGitContext
    )
    {
      gitContext = compactGitContext(gitContext) ?? droppedGitContext
      candidate = measure()
    }
    if (
      !candidate.budget.fits &&
      gitContext &&
      gitContext !== droppedGitContext
    )
    {
      gitContext = droppedGitContext
      candidate = measure()
    }

    // keep a minimal stale-file warning only when files are still stale; drop
    // already-superseded historical notices otherwise
    if (!candidate.budget.fits && fileNotices.length > 0)
    {
      fileNotices =
        input.hasStaleFiles === false
          ? []
          : [{ at: input.storedMessages.length, message: FILE_CHANGE_WARNING }]
      candidate = measure()
    }

    if (!candidate.budget.fits && input.historyCompactionAvailable)
    {
      return {
        kind: 'needs_history_compaction',
        budget: candidate.budget,
        systemContent,
        fileNotices,
      }
    }

    // the stale-snapshot line is worth less than the project's instructions
    if (!candidate.budget.fits && gitContext)
    {
      gitContext = null
      candidate = measure()
    }

    // remove optional project text only after history compaction cannot fit
    if (!candidate.budget.fits && systemContent !== input.baseSystemContent)
    {
      systemContent = input.baseSystemContent
      candidate = measure()
    }

    if (input.pendingAttachments)
    {
      fitAttachments(input.pendingAttachments)
      candidate = measure()
    }

    // notices stay pending in turn context when even the warning cannot fit
    if (!candidate.budget.fits && fileNotices.length > 0)
    {
      fileNotices = []
      if (input.pendingAttachments) fitAttachments(input.pendingAttachments)
      candidate = measure()
    }

    const attachmentCommit = finalMaterialization
      ? {
          content: appendAttachmentContext(
            input.cleanActiveContent,
            finalMaterialization.context
          ),
          materialization: finalMaterialization,
        }
      : undefined

    return {
      kind: 'prepared',
      request: {
        messages: candidate.messages,
        budget: candidate.budget,
        systemContent,
        gitContext,
        fileNotices,
        ...(attachmentCommit ? { attachmentCommit } : {}),
      },
    }
  }

  reserveToolResults(
    input: ToolResultReservationInput
  ): ToolResultReservationPlan & { withoutThinking?: OllamaMessage }
  {
    const plan = this.planToolResults(input)
    const { assistantMessage } = input
    if (
      !input.allowDropThinking ||
      this.hostedOutputTokens !== undefined ||
      assistantMessage.providerState ||
      !assistantMessage.thinking
    )
      return plan

    // try the private reply before committing a shorter system prompt or
    // rewriting history, even when minimum results alone would still fit
    const prepared = plan.kind === 'prepared' ? plan.reservation : undefined
    if (
      prepared &&
      prepared.systemContent === input.storedMessages[0]!.content
    )
    {
      const wanted = input.wantedResultTokens?.(prepared.budget) ?? 0
      if (prepared.allowance.remainingTokens >= wanted) return plan
    }

    const withoutThinking = { ...assistantMessage }
    delete withoutThinking.thinking
    const retry = this.planToolResults({
      ...input,
      assistantMessage: withoutThinking,
    })

    // notice reservations can absorb all the savings on a tight round
    if (
      prepared &&
      retry.kind === 'prepared' &&
      retry.reservation.systemContent === prepared.systemContent &&
      retry.reservation.allowance.remainingTokens <=
        prepared.allowance.remainingTokens
    )
      return plan
    return { ...retry, withoutThinking }
  }

  private planToolResults(
    input: ToolResultReservationInput
  ): ToolResultReservationPlan
  {
    const currentSystem = input.storedMessages[0]
    if (!currentSystem || currentSystem.role !== 'system')
    {
      throw new Error('Tool-result reservation requires a system message')
    }
    const gitContext = this.activeMessage(input).gitContext ?? null

    let systemContent = currentSystem.content
    let projectedMessages = this.toolResultMessages(input, systemContent, true)
    let budget = this.measureRequest({
      contextWindow: input.contextWindow,
      messages: projectedMessages,
      activeIndex: input.activeIndex,
      cleanActiveContent: input.cleanActiveContent,
      baseSystemContent: input.baseSystemContent,
      tools: input.tools,
      gitContext,
    })

    if (!budget.fits && input.historyCompactionAvailable)
    {
      return {
        kind: 'needs_history_compaction',
        budget,
        systemContent,
      }
    }

    // remove optional project text only after history compaction cannot fit
    if (!budget.fits && systemContent !== input.baseSystemContent)
    {
      systemContent = input.baseSystemContent
      projectedMessages = this.toolResultMessages(input, systemContent, true)
      budget = this.measureRequest({
        contextWindow: input.contextWindow,
        messages: projectedMessages,
        activeIndex: input.activeIndex,
        cleanActiveContent: input.cleanActiveContent,
        baseSystemContent: input.baseSystemContent,
        tools: input.tools,
        gitContext,
      })
    }

    if (!budget.fits)
    {
      return {
        kind: 'overflow',
        budget,
        systemContent,
      }
    }

    const baseMessages = this.toolResultMessages(input, systemContent, false)
    const capacity = requestBudgetCapacity(
      input.contextWindow,
      this.hostedOutputTokens,
      this.maxPromptTokens,
      this.thinking,
      this.promptScale
    )
    const messageCount =
      baseMessages.length + input.minimumResultMessages.length
    const basePromptTokens =
      estimateModelRequestMessagesTokens(baseMessages) +
      estimateModelRequestToolTokens(input.tools) +
      estimateRequestFramingTokens(messageCount)
    const minimumTokens = input.minimumResultMessages.map(
      estimateModelRequestMessageTokens
    )
    const remainingMinimumTokens = minimumTokens.reduce(
      (total, tokens) => total + tokens,
      0
    )
    const remainingTokens = capacity.promptLimit - basePromptTokens
    if (remainingTokens < remainingMinimumTokens)
    {
      throw new Error(
        'Tool-result round reservation drifted from request budget'
      )
    }

    // carried notices stay in place and this round may add a new one, so
    // results leave room for both instead of pushing project context out
    const carried = input.fileNotices ?? []
    const carriedTokens = carried.reduce(
      (total, notice) => total + estimateModelRequestMessageTokens(notice),
      0
    )
    const noticeTokens =
      carriedTokens +
      FIRST_NOTICE_TOKENS +
      estimateRequestFramingTokens(messageCount + carried.length + 1) -
      estimateRequestFramingTokens(messageCount)

    return {
      kind: 'prepared',
      reservation: {
        budget,
        systemContent,
        allowance: Object.freeze({
          minimumTokens: Object.freeze(minimumTokens),
          remainingTokens: Math.max(
            remainingTokens - noticeTokens,
            remainingMinimumTokens
          ),
        }),
      },
    }
  }

  measureRequest(input: RequestMeasurementInput): RequestBudgetBreakdown
  {
    const system = input.messages[0]
    const active = input.messages[input.activeIndex]
    if (!system || system.role !== 'system')
    {
      throw new Error('Request measurement requires a system message')
    }
    if (!active)
    {
      throw new Error('Request measurement requires an active message')
    }

    const baseSystem: ModelRequestMessage = {
      role: 'system',
      content: input.baseSystemContent,
    }
    const baseActive: ModelRequestMessage = {
      role: 'user',
      content: input.cleanActiveContent,
    }
    const activeWithoutGit = input.gitContext
      ? {
          ...active,
          content: active.content.slice(
            0,
            -`${GIT_CONTEXT_SEPARATOR}${input.gitContext}`.length
          ),
        }
      : active
    const gitContextTokens = input.gitContext
      ? estimateModelRequestMessageDeltaTokens(activeWithoutGit, active)
      : 0
    const fileChangeTokens = (input.fileNotices ?? []).reduce(
      (total, notice) =>
        total +
        estimateModelRequestMessageTokens(toModelRequestMessage(notice)),
      0
    )
    const heldReplyTokens = estimateModelRequestMessagesTokens(
      input.heldReply ?? []
    )
    const messageTokens = estimateModelRequestMessagesTokens(input.messages)
    const storedHistory = Math.max(
      messageTokens -
        estimateModelRequestMessageTokens(system) -
        estimateModelRequestMessageTokens(active) -
        fileChangeTokens -
        heldReplyTokens,
      0
    )

    return createRequestBudgetBreakdown(
      input.contextWindow,
      {
        systemBase: estimateModelRequestMessageTokens(baseSystem),
        projectContext: estimateModelRequestMessageDeltaTokens(
          baseSystem,
          system
        ),
        storedHistory,
        activeTurnBase: estimateModelRequestMessageTokens(baseActive),
        activeAttachments: estimateModelRequestMessageDeltaTokens(
          baseActive,
          activeWithoutGit
        ),
        toolDefinitions: estimateModelRequestToolTokens(input.tools),
        gitContext: gitContextTokens,
        fileChanges: fileChangeTokens,
        heldReply: heldReplyTokens,
        framing: estimateRequestFramingTokens(input.messages.length),
      },
      this.hostedOutputTokens,
      this.maxPromptTokens,
      this.thinking,
      this.promptScale
    )
  }

  private systemPromptBudget(
    contextWindow: number,
    fixedCategories: {
      systemBase: number
      activeTurnBase: number
      toolDefinitions: number
      framing: number
    },
    baseMessage: ModelRequestMessage,
    content: string
  ): RequestBudgetBreakdown
  {
    return createRequestBudgetBreakdown(
      contextWindow,
      {
        ...fixedCategories,
        projectContext: estimateModelRequestMessageDeltaTokens(baseMessage, {
          role: 'system',
          content,
        }),
      },
      this.hostedOutputTokens,
      this.maxPromptTokens,
      this.thinking,
      this.promptScale
    )
  }

  private activeMessage(input: RequestPlanningSnapshot): OllamaMessage
  {
    const active = input.storedMessages[input.activeIndex]
    if (!active)
    {
      throw new Error('Request planning requires an active message')
    }
    return active
  }

  private requestCandidate(
    input: ModelRequestPlanInput,
    systemContent: string,
    gitContext: string | null,
    fileNotices: readonly PlacedFileNotice[],
    attachmentContext?: string | null
  ): RequestCandidate
  {
    const messages = input.storedMessages.map(toModelRequestMessage)
    messages[0] = { role: 'system', content: systemContent }
    // rebuild the active turn so this candidate's attachments & snapshot
    // replace the stored ones; earlier turns project exactly as stored
    const storedActive = input.storedMessages[input.activeIndex]!
    messages[input.activeIndex] = toModelRequestMessage({
      ...storedActive,
      content:
        attachmentContext === undefined
          ? storedActive.content
          : appendAttachmentContext(
              input.cleanActiveContent,
              attachmentContext
            ),
      gitContext: gitContext ?? undefined,
    })
    let activeIndex = input.activeIndex
    let inserted = 0
    for (const notice of fileNotices)
    {
      const clamped = Math.min(
        Math.max(notice.at, 1),
        input.storedMessages.length
      )
      messages.splice(
        clamped + inserted,
        0,
        toModelRequestMessage(notice.message)
      )
      if (clamped <= input.activeIndex) activeIndex++
      inserted++
    }
    messages.push(...(input.heldReply ?? []).map(toModelRequestMessage))

    return {
      messages,
      budget: this.measureRequest({
        contextWindow: input.contextWindow,
        messages,
        activeIndex,
        cleanActiveContent: input.cleanActiveContent,
        baseSystemContent: input.baseSystemContent,
        tools: input.tools,
        gitContext,
        fileNotices: fileNotices.map((notice) => notice.message),
        heldReply: input.heldReply,
      }),
    }
  }

  private toolResultMessages(
    input: ToolResultReservationInput,
    systemContent: string,
    includeMinimumResults: boolean
  ): ModelRequestMessage[]
  {
    const messages = input.storedMessages.map(toModelRequestMessage)
    messages[0] = { role: 'system', content: systemContent }
    messages.push(toModelRequestMessage(input.assistantMessage))
    if (includeMinimumResults)
    {
      messages.push(...input.minimumResultMessages.map(toModelRequestMessage))
    }
    return messages
  }
}

// fingerprint of the request message a placed notice follows
function placementKey(message: ModelRequestMessage | undefined): string
{
  return JSON.stringify(message ?? null)
}

interface PlacedNoticeEntry
{
  message: OllamaMessage
  at: number
  before: string
  covered: ReadonlyMap<string, string>
}

/**
 * Keeps every sent file-change notice at the stored-message boundary where it
 * first went out, so later rereads or newly changed files never rewrite earlier
 * prompt bytes. Dropped whenever history itself is rewritten.
 */
export class FileNoticePlacement
{
  private entries: PlacedNoticeEntry[] = []

  // surviving placed notices for storedMessages, pruning from any changed anchor
  activeFor(
    storedMessages: readonly OllamaMessage[]
  ): readonly PlacedFileNotice[]
  {
    const valid: PlacedNoticeEntry[] = []
    for (const entry of this.entries)
    {
      const ok =
        entry.at >= 1 &&
        entry.at <= storedMessages.length &&
        // a tool result must stay right after the call that asked for it
        storedMessages[entry.at]?.role !== 'tool' &&
        placementKey(
          storedMessages[entry.at - 1] &&
            toModelRequestMessage(storedMessages[entry.at - 1]!)
        ) === entry.before
      if (!ok) break
      valid.push(entry)
    }
    this.entries = valid
    return valid.map(({ at, message }) => ({ at, message }))
  }

  // latest file state already announced by surviving placed notices
  coveredFor(
    storedMessages: readonly OllamaMessage[]
  ): ReadonlyMap<string, string>
  {
    this.activeFor(storedMessages)
    const covered = new Map<string, string>()
    for (const entry of this.entries)
    {
      for (const [path, key] of entry.covered) covered.set(path, key)
    }
    return covered
  }

  // commit the notices carried by a delivered request; degraded or dropped
  // notices reset placement so still-stale files re-announce cleanly
  record(input: {
    sent: readonly PlacedFileNotice[]
    newNotice: {
      at: number
      message: OllamaMessage
      covered: ReadonlyMap<string, string>
    } | null
    storedMessages: readonly OllamaMessage[]
  }): boolean
  {
    const { sent, newNotice, storedMessages } = input
    const expectedCount = this.entries.length + (newNotice ? 1 : 0)
    if (sent.length !== expectedCount)
    {
      this.clear()
      return false
    }
    for (let i = 0; i < this.entries.length; i++)
    {
      if (
        sent[i]!.at !== this.entries[i]!.at ||
        sent[i]!.message !== this.entries[i]!.message
      )
      {
        this.clear()
        return false
      }
    }
    if (!newNotice) return true
    const tail = sent[this.entries.length]!
    if (tail.at !== newNotice.at || tail.message !== newNotice.message)
    {
      this.clear()
      return false
    }
    if (newNotice.at < 1 || newNotice.at > storedMessages.length)
    {
      this.clear()
      return false
    }
    this.entries.push({
      message: newNotice.message,
      at: newNotice.at,
      before: placementKey(
        storedMessages[newNotice.at - 1] &&
          toModelRequestMessage(storedMessages[newNotice.at - 1]!)
      ),
      covered: newNotice.covered,
    })
    return true
  }

  clear(): void
  {
    this.entries = []
  }
}
