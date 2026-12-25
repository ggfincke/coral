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

export interface ModelRequestPlanInput extends RequestPlanningSnapshot
{
  fileChanges?: OllamaMessage | null
  // stored-message index the notice goes in front of; omitted -> the tail
  fileChangesAt?: number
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
      fileChanges?: OllamaMessage | null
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
  fileChanges?: OllamaMessage | null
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
  // the notice this round's request carried; it stays until the files are reread
  fileChanges?: OllamaMessage | null
  historyCompactionAvailable: boolean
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
    let fileChanges = input.fileChanges ?? null
    let finalMaterialization = fullMaterialization
    // each step changes one binding and re-measures with the current values
    const measureWith = (attachmentContext?: string | null) =>
      this.requestCandidate(
        input,
        systemContent,
        gitContext,
        fileChanges,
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

    // keep a minimal stale-file warning before shedding durable context
    if (!candidate.budget.fits && fileChanges)
    {
      fileChanges = FILE_CHANGE_WARNING
      candidate = measure()
    }

    if (!candidate.budget.fits && input.historyCompactionAvailable)
    {
      return {
        kind: 'needs_history_compaction',
        budget: candidate.budget,
        systemContent,
        fileChanges,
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
    if (!candidate.budget.fits && fileChanges)
    {
      fileChanges = null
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
        ...(attachmentCommit ? { attachmentCommit } : {}),
      },
    }
  }

  reserveToolResults(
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

    // the next request adds a file-change notice, & this round can cause one,
    // so results leave room for it instead of pushing project context out
    const noticeTokens =
      Math.max(
        FIRST_NOTICE_TOKENS,
        input.fileChanges
          ? estimateModelRequestMessageTokens(input.fileChanges)
          : 0
      ) +
      estimateRequestFramingTokens(messageCount + 1) -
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
    const fileChangeTokens = input.fileChanges
      ? estimateModelRequestMessageTokens(
          toModelRequestMessage(input.fileChanges)
        )
      : 0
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
    fileChanges: OllamaMessage | null,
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
    if (fileChanges)
    {
      const at = Math.min(
        Math.max(input.fileChangesAt ?? messages.length, 1),
        messages.length
      )
      messages.splice(at, 0, toModelRequestMessage(fileChanges))
      if (at <= activeIndex) activeIndex++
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
        fileChanges,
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

/**
 * Keeps an outstanding file-change notice where it first went out.
 *
 * The notice is request-only, so at the tail the next assistant reply would
 * land on its bytes; holding its position keeps later requests a byte prefix.
 * A notice w/ different content moves to the tail of the next request.
 */
export class FileNoticePlacement
{
  private placed?: { content: string; at: number; before: string }

  // stored-message index the notice goes in front of for this request
  indexFor(
    notice: OllamaMessage | null,
    storedMessages: readonly OllamaMessage[]
  ): number
  {
    const placed = this.placed
    const held =
      notice !== null &&
      placed !== undefined &&
      placed.content === notice.content &&
      placed.at <= storedMessages.length &&
      // a tool result must stay right after the call that asked for it
      storedMessages[placed.at]?.role !== 'tool' &&
      placementKey(
        storedMessages[placed.at - 1] &&
          toModelRequestMessage(storedMessages[placed.at - 1]!)
      ) === placed.before
    return held ? placed.at : storedMessages.length
  }

  // remember where a sent request carried the full notice; a dropped or
  // shortened one is placed afresh next time
  record(
    notice: OllamaMessage | null,
    at: number,
    requestMessages: readonly ModelRequestMessage[]
  ): void
  {
    if (!notice || requestMessages[at]?.content !== notice.content)
    {
      this.clear()
      return
    }
    this.placed = {
      content: notice.content,
      at,
      before: placementKey(requestMessages[at - 1]),
    }
  }

  clear(): void
  {
    this.placed = undefined
  }
}
