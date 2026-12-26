// src/agent/loop/tool-round.ts
// execute one bounded tool-call round and collect its effects

import type { ToolPermissions } from '../../config/permissions.js'
import {
  defaultToolPermissions,
  getToolPolicy,
} from '../../config/permissions.js'
import type { CodeIntelService } from '../../lsp/contracts.js'
import { parseModelRef } from '../../providers/model-ref.js'
import type { ToolCatalog } from '../../tools/catalog.js'
import {
  requiresWorkspacePathApproval,
  touchesProtectedPath,
} from '../../tools/path-policy.js'
import type { SubagentRunner } from '../../tools/subagent.js'
import { capErrorMessage } from '../../tools/tool-output.js'
import type {
  ShownFileLines,
  ToolExecutionContext,
  ToolResult,
} from '../../tools/tool.js'
import {
  unknownParameters,
  unknownParametersError,
  validateToolArgs,
} from '../../tools/validation.js'
import {
  MALFORMED_TOOL_ARGUMENTS_KEY,
  type OllamaMessage,
  type OllamaToolCall,
} from '../../types/inference.js'
import { cloneTodoItems, type TodoState } from '../../types/todo.js'
import { formatStoredToolResult } from '../../types/tool-result.js'
import type { UndoFileChange, UndoTodoChange } from '../../types/undo.js'
import { raceAbort } from '../../utils/abort.js'
import { ellipsize } from '../../utils/ellipsize.js'
import { toError, toErrorMessage } from '../../utils/errors.js'
import { cloneFrozenJson } from '../../utils/json.js'
import {
  MAX_LOCAL_TOOL_OUTPUT_CHARS,
  MAX_TOOL_OUTPUT_CHARS,
  REJECTION_REASON_MAX_CHARS,
} from '../../utils/limits.js'
import { normalizeToolName } from '../../utils/tool-name.js'
import { sanitizeUntrustedText } from '../../utils/untrusted-text.js'
import type { AgentEvents, ToolApprovalDecision } from '../contracts.js'
import {
  NON_INTERACTIVE_APPROVAL_ERROR,
  storedToolArguments,
  type DoomLoopDetector,
  type DoomLoopTrip,
} from './doom-loop.js'
import type { EditDiff } from './edit-verification.js'
import { estimateModelRequestMessageTokens } from '../request/projection.js'
import { toolTruncationMarker, truncateToolText } from '../state/compaction.js'

const TOOL_CALL_INTERRUPTED = 'Tool call interrupted'
// keep 'Error: ' (7 chars) plus at least one complete UTF-16 code point in the
// 75% head slice (ceil(12 * 0.75) = 9) so tight truncation never strips errors
const MIN_RETAINED_ERROR_CHARS = 12
const TOOL_RESULT_OMITTED = '[tool result omitted to fit request budget]'
const TOOL_RESULT_REDACTED_OMITTED =
  '[tool result omitted to fit request budget; redacted content was present]'

// quoted text, escapes & comments, which can name a write w/o making one
const SHELL_QUOTED = /'[^']*'|"(?:\\[^]|[^"\\])*"|\\[^]|(?<=^|[\s;|&(])#.*/g
// a command line that plainly writes files; anything else, such as a test run
// or a script, is no sign of progress so two commands still loop
const SHELL_WRITE = new RegExp(
  [
    // a redirect to anything but another stream or a device
    /(?:^|[^<>-])>>?\|?\s*(?!&|\/dev\/|[\s;|)(])\S/,
    /(?:^|[;&|({\n]|\b(?:do|then|else|sudo)\s)\s*(?:(?:tee|patch|mv|cp|rm|mkdir|touch|truncate)\s|(?:sed|perl)\s(?:[^|;&\n]*\s)?(?:-[a-zA-Z]*i|--in-place)|git\s+(?:apply|checkout|switch|restore|reset|merge|rebase|cherry-pick|revert|clean|mv|rm|stash(?!\s+(?:list|show)\b))\b)/,
  ]
    .map((part) => part.source)
    .join('|')
)

// built-ins whose successful calls change workspace or git state without always
// emitting a ToolResult diff or undo change
const WORKSPACE_MUTATING_TOOLS = new Set([
  'edit_file',
  'write_file',
  'git_add',
  'git_commit',
  'git_switch',
  'git_push',
])

declare const preparedToolRoundBrand: unique symbol

export interface ToolRoundExecutorOptions
{
  interactive?: boolean
  cwd: string
  ollamaHost: string
  permissions: ToolPermissions
  subagentRunner: SubagentRunner
  codeIntel: CodeIntelService
  todoState: TodoState
  observeFile?: ToolExecutionContext['observeFile']
  // told which file lines the stored message of a read really shows
  observeLines?: (shown: ShownFileLines) => void
  matchesSeen?: ToolExecutionContext['matchesSeen']
  forgetFile?: ToolExecutionContext['forgetFile']
}

export interface PreparedToolRound
{
  readonly [preparedToolRoundBrand]: true
  readonly calls: readonly OllamaToolCall[]
  readonly storedCalls: readonly OllamaToolCall[]
  readonly minimumResultMessages: readonly OllamaMessage[]
  readonly nameRepairs: number
}

export interface ToolResultRoundAllowance
{
  readonly minimumTokens: readonly number[]
  readonly remainingTokens: number
}

export interface ToolRoundEffects
{
  readonly editDiffs: readonly EditDiff[]
  readonly fileChanges: readonly UndoFileChange[]
  readonly todoChange?: UndoTodoChange
}

export interface ToolRoundReliabilityDelta
{
  readonly validationFailures: number
  readonly editRepairs: number
}

export interface ToolRoundOutcome
{
  readonly toolResults: readonly OllamaMessage[]
  readonly effects: ToolRoundEffects
  readonly reliability: ToolRoundReliabilityDelta
  readonly doomTrip: DoomLoopTrip | null
  readonly aborted: boolean
}

export type ToolRoundExecution =
  | {
      status: 'settled'
      outcome: ToolRoundOutcome
    }
  | {
      status: 'failed'
      error: Error
      outcome: ToolRoundOutcome
    }

export type ToolRoundEvents = Pick<
  AgentEvents,
  | 'onToolCall'
  | 'onToolStart'
  | 'onToolSkipped'
  | 'onToolResult'
  | 'onToolApproval'
>

interface PreparedToolRoundRecord
{
  owner: ToolRoundExecutor
  catalog: ToolCatalog
}

interface ToolInvocation
{
  id: number
  name: string
  args: Record<string, unknown>
  presentation: ReturnType<ToolCatalog['presentationFor']>
  durationMs?: number
}

interface MutableToolResultRoundBudget
{
  maxOutputChars: number
  minimumTokens: readonly number[]
  nextResult: number
  remainingCalls: number
  remainingMinimumTokens: number
  remainingTokens: number
}

interface MutableToolRoundOutcome
{
  toolResults: OllamaMessage[]
  effects: {
    editDiffs: EditDiff[]
    fileChanges: UndoFileChange[]
    todoChange?: UndoTodoChange
  }
  reliability: {
    validationFailures: number
    editRepairs: number
  }
  doomTrip: DoomLoopTrip | null
  aborted: boolean
}

const preparedToolRounds = new WeakMap<
  PreparedToolRound,
  PreparedToolRoundRecord
>()

function toolError(error: string): ToolResult
{
  return { output: '', error }
}

// append a note to whatever the model reads; a shorter page makes room for it
function withNote(result: ToolResult, note: string): ToolResult
{
  if (result.error) return { ...result, error: `${result.error}\n${note}` }
  const { output, shorten } = result
  if (!output) return { ...result, output: note }
  const suffix = `\n\n${note}`
  return {
    ...result,
    output: output + suffix,
    ...(shorten && {
      shorten: (maxChars: number) =>
        withNote(shorten(maxChars - suffix.length), note),
    }),
  }
}

// the longest page of whole lines that fits both caps; null when none does
function fitPage(
  toolName: string,
  { output, error, shorten }: ToolResult,
  maxChars: number,
  maxTokens: number
): { message: OllamaMessage; shown?: ShownFileLines } | null
{
  if (!shorten || error) return null
  let fitting: ReturnType<typeof fitPage> = null
  let low = 1
  let high = Math.min(output.length, maxChars)
  while (low <= high)
  {
    const chars = Math.floor((low + high) / 2)
    const page = shorten(chars)
    const message: OllamaMessage = {
      role: 'tool',
      tool_name: toolName,
      content: formatStoredToolResult(page.output, undefined),
    }
    if (
      message.content.length <= maxChars &&
      estimateModelRequestMessageTokens(message) <= maxTokens
    )
    {
      fitting = { message, shown: page.shown }
      low = chars + 1
    }
    else high = chars - 1
  }
  return fitting
}

function didMutateWorkspace(toolName: string, result: ToolResult): boolean
{
  if (result.error?.trim()) return false
  return (
    result.change !== undefined ||
    Boolean(result.diff) ||
    WORKSPACE_MUTATING_TOOLS.has(toolName)
  )
}

function isPlainShellWrite(command: string): boolean
{
  return SHELL_WRITE.test(command.replace(SHELL_QUOTED, '""'))
}

const DEFAULT_PERMISSIONS = defaultToolPermissions()

// the error an inference client left in place of unparseable arguments
function malformedArgumentsError(
  args: Record<string, unknown>
): string | undefined
{
  const message = args[MALFORMED_TOOL_ARGUMENTS_KEY]
  return typeof message === 'string' ? message : undefined
}

function frozenToolCall(
  call: OllamaToolCall,
  name = call.function.name
): OllamaToolCall
{
  const fn = Object.freeze({
    ...(call.function.index === undefined
      ? {}
      : { index: call.function.index }),
    name,
    arguments: cloneFrozenJson(call.function.arguments),
  })
  return Object.freeze({
    ...(call.id === undefined ? {} : { id: call.id }),
    ...(call.type === undefined ? {} : { type: call.type }),
    function: fn,
  })
}

function storedToolCall(call: OllamaToolCall): OllamaToolCall
{
  const args = storedToolArguments(call.function.arguments)
  if (args === call.function.arguments) return frozenToolCall(call)

  return frozenToolCall({
    id: call.id,
    type: call.type,
    function: {
      index: call.function.index,
      name: call.function.name,
      arguments: args,
    },
  })
}

// the largest fallback buildToolMessage can emit: the redacted notice on an error
function minimumToolResultMessage(toolName: string): OllamaMessage
{
  return Object.freeze({
    role: 'tool',
    tool_name: toolName,
    content: formatStoredToolResult('', TOOL_RESULT_REDACTED_OMITTED),
  })
}

// give each call a failed round never settled an interrupted result, so the
// round whose completed calls changed files can still be committed
function padInterruptedResults(
  outcome: MutableToolRoundOutcome,
  calls: readonly OllamaToolCall[]
): void
{
  if (outcome.toolResults.length === 0) return
  for (let index = outcome.toolResults.length; index < calls.length; index++)
  {
    outcome.toolResults.push(
      Object.freeze({
        role: 'tool',
        tool_name: calls[index]!.function.name,
        content: formatStoredToolResult('', TOOL_CALL_INTERRUPTED),
      })
    )
  }
}

function emptyOutcome(): MutableToolRoundOutcome
{
  return {
    toolResults: [],
    effects: {
      editDiffs: [],
      fileChanges: [],
    },
    reliability: {
      validationFailures: 0,
      editRepairs: 0,
    },
    doomTrip: null,
    aborted: false,
  }
}

function isolatedOutcome(outcome: MutableToolRoundOutcome): ToolRoundOutcome
{
  const todoChange = outcome.effects.todoChange
  const toolResults = Object.freeze(
    outcome.toolResults.map((message) => cloneFrozenJson(message))
  )
  const effects = Object.freeze({
    editDiffs: Object.freeze([...outcome.effects.editDiffs]),
    fileChanges: Object.freeze(
      outcome.effects.fileChanges.map((change) => Object.freeze({ ...change }))
    ),
    ...(todoChange
      ? {
          todoChange: Object.freeze({
            before: cloneFrozenJson(cloneTodoItems(todoChange.before)),
            after: cloneFrozenJson(cloneTodoItems(todoChange.after)),
          }),
        }
      : {}),
  })
  return Object.freeze({
    toolResults,
    effects,
    reliability: Object.freeze({ ...outcome.reliability }),
    doomTrip: outcome.doomTrip ? Object.freeze({ ...outcome.doomTrip }) : null,
    aborted: outcome.aborted,
  })
}

// a rejection reason is user-authored but still untrusted text headed for the
// model: strip controls, flatten whitespace, cap it, and drop it when empty
export function normalizeApprovalDecision(decision: ToolApprovalDecision): {
  approved: boolean
  reason?: string
  previewHash?: string | null
  previewResolvedPath?: string | null
}
{
  if (typeof decision === 'boolean') return { approved: decision }
  if (decision.approved)
  {
    return decision.previewHash === undefined
      ? { approved: true }
      : {
          approved: true,
          previewHash: decision.previewHash,
          ...(decision.previewResolvedPath !== undefined && {
            previewResolvedPath: decision.previewResolvedPath,
          }),
        }
  }
  const reason = ellipsize(
    sanitizeUntrustedText(decision.reason ?? '')
      .replace(/\s+/g, ' ')
      .trim(),
    REJECTION_REASON_MAX_CHARS
  )
  return reason ? { approved: false, reason } : { approved: false }
}

// the fixed prefix stays byte-identical so existing readers keep matching
export function rejectionError(reason?: string): string
{
  if (!reason) return 'Tool call rejected by user'
  return `Tool call rejected by user: "${reason}". Adjust your approach to follow this feedback instead of retrying the same call.`
}

// coordinate one exact catalog snapshot without owning conversation history
export class ToolRoundExecutor
{
  private readonly interactive: boolean
  private readonly cwd: string
  private readonly ollamaHost: string
  private readonly permissions: ToolPermissions
  private readonly subagentRunner: SubagentRunner
  private readonly codeIntel: CodeIntelService
  private readonly todoState: TodoState
  private readonly observeFile?: ToolExecutionContext['observeFile']
  private readonly observeLines?: ToolRoundExecutorOptions['observeLines']
  private readonly matchesSeen?: ToolExecutionContext['matchesSeen']
  private readonly forgetFile?: ToolExecutionContext['forgetFile']

  constructor(options: ToolRoundExecutorOptions)
  {
    this.interactive = options.interactive !== false
    this.cwd = options.cwd
    this.ollamaHost = options.ollamaHost
    this.permissions = options.permissions
    this.subagentRunner = options.subagentRunner
    this.codeIntel = options.codeIntel
    this.todoState = options.todoState
    this.observeFile = options.observeFile
    this.observeLines = options.observeLines
    this.matchesSeen = options.matchesSeen
    this.forgetFile = options.forgetFile
  }

  prepare(
    toolCalls: readonly OllamaToolCall[],
    catalog: ToolCatalog
  ): PreparedToolRound
  {
    let nameRepairs = 0
    const calls = toolCalls.map((call) =>
    {
      const name = call.function.name
      if (catalog.has(name)) return frozenToolCall(call)

      const normalized = normalizeToolName(name)
      const match = catalog.tools.find(
        (tool) => normalizeToolName(tool.name) === normalized
      )
      if (!match) return frozenToolCall(call)

      nameRepairs++
      return frozenToolCall(call, match.name)
    })
    const frozenCalls = Object.freeze(calls)
    const storedCalls = Object.freeze(frozenCalls.map(storedToolCall))
    const minimumResultMessages = Object.freeze(
      frozenCalls.map((call) => minimumToolResultMessage(call.function.name))
    )

    const prepared = Object.freeze({
      calls: frozenCalls,
      storedCalls,
      minimumResultMessages,
      nameRepairs,
    }) as PreparedToolRound
    preparedToolRounds.set(prepared, { owner: this, catalog })
    return prepared
  }

  async execute(input: {
    model: string
    round: PreparedToolRound
    allowance: ToolResultRoundAllowance
    events: ToolRoundEvents
    doomLoop: DoomLoopDetector
    signal?: AbortSignal
  }): Promise<ToolRoundExecution>
  {
    const outcome = emptyOutcome()

    try
    {
      const record = preparedToolRounds.get(input.round)
      preparedToolRounds.delete(input.round)
      if (record?.owner !== this)
      {
        throw new Error('Tool round was not prepared by this executor')
      }
      if (input.allowance.minimumTokens.length !== input.round.calls.length)
      {
        throw new Error('Tool-result allowance does not cover every model call')
      }

      const minimumTokens = [...input.allowance.minimumTokens]
      if (
        minimumTokens.some(
          (tokens) => !Number.isSafeInteger(tokens) || tokens < 0
        ) ||
        !Number.isSafeInteger(input.allowance.remainingTokens)
      )
      {
        throw new Error('Tool-result allowance must contain whole token counts')
      }
      const expectedMinimumTokens = input.round.minimumResultMessages.map(
        estimateModelRequestMessageTokens
      )
      if (
        minimumTokens.some(
          (tokens, index) => tokens !== expectedMinimumTokens[index]
        )
      )
      {
        throw new Error(
          'Tool-result allowance does not match the prepared minimum replies'
        )
      }
      const remainingMinimumTokens = minimumTokens.reduce(
        (total, tokens) => total + tokens,
        0
      )
      if (input.allowance.remainingTokens < remainingMinimumTokens)
      {
        throw new Error(
          'Tool-result allowance cannot fit every reserved minimum reply'
        )
      }

      const budget: MutableToolResultRoundBudget = {
        maxOutputChars:
          parseModelRef(input.model).provider === 'ollama'
            ? MAX_LOCAL_TOOL_OUTPUT_CHARS
            : MAX_TOOL_OUTPUT_CHARS,
        minimumTokens,
        nextResult: 0,
        remainingCalls: input.round.calls.length,
        remainingMinimumTokens,
        remainingTokens: input.allowance.remainingTokens,
      }

      await this.dispatch({
        calls: input.round.calls,
        storedCalls: input.round.storedCalls,
        catalog: record.catalog,
        budget,
        events: input.events,
        doomLoop: input.doomLoop,
        signal: input.signal,
        outcome,
      })

      if (
        outcome.toolResults.length !== input.round.calls.length ||
        budget.remainingCalls !== 0
      )
      {
        throw new Error('Tool-result round did not settle every model call')
      }

      return { status: 'settled', outcome: isolatedOutcome(outcome) }
    }
    catch (error)
    {
      padInterruptedResults(outcome, input.round.calls)
      return {
        status: 'failed',
        error: toError(error),
        outcome: isolatedOutcome(outcome),
      }
    }
  }

  private async dispatch(input: {
    calls: readonly OllamaToolCall[]
    storedCalls: readonly OllamaToolCall[]
    catalog: ToolCatalog
    budget: MutableToolResultRoundBudget
    events: ToolRoundEvents
    doomLoop: DoomLoopDetector
    signal?: AbortSignal
    outcome: MutableToolRoundOutcome
  }): Promise<void>
  {
    let toolIndex = 0
    // answer the current call instead of running it when an await was aborted
    const interrupted = (invocation: ToolInvocation): boolean =>
    {
      if (!input.signal?.aborted) return false
      this.recordToolOutcome({
        invocation,
        result: toolError(TOOL_CALL_INTERRUPTED),
        budget: input.budget,
        events: input.events,
        doomLoop: input.doomLoop,
        outcome: input.outcome,
        trackDoom: false,
      })
      input.outcome.aborted = true
      return true
    }

    while (toolIndex < input.calls.length)
    {
      if (input.signal?.aborted)
      {
        input.outcome.aborted = true
        break
      }

      const next = input.calls[toolIndex]!
      if (
        this.canRunToolInParallel(
          input.catalog,
          next.function.name,
          next.function.arguments ?? {}
        )
      )
      {
        const batch: ToolInvocation[] = []
        while (toolIndex < input.calls.length)
        {
          const candidate = input.calls[toolIndex]!
          const args = candidate.function.arguments ?? {}
          if (
            !this.canRunToolInParallel(
              input.catalog,
              candidate.function.name,
              args
            )
          )
          {
            break
          }

          batch.push(
            this.invocation(
              input.catalog,
              toolIndex,
              candidate.function.name,
              args
            )
          )
          toolIndex++
        }

        for (const item of batch)
        {
          input.events.onToolCall(
            item.name,
            item.args,
            item.id,
            item.presentation
          )
        }

        let results: ToolResult[]
        try
        {
          results = await Promise.all(
            batch.map((invocation) =>
              this.executeTool({
                catalog: input.catalog,
                invocation,
                events: input.events,
                allowOutsideWorkspace: false,
                maxOutputChars: input.budget.maxOutputChars,
                outcome: input.outcome,
                signal: input.signal,
              })
            )
          )
        }
        catch (error)
        {
          const message = `Parallel tool execution failed: ${toErrorMessage(error)}`
          results = batch.map(() => toolError(message))
        }

        const completed = results.map((result, index) => ({
          invocation: batch[index]!,
          result,
        }))
        // stage every completed mutation before host callbacks can throw
        for (const item of completed)
        {
          this.stageToolOutcome({
            invocation: item.invocation,
            result: item.result,
            budget: input.budget,
            doomLoop: input.doomLoop,
            outcome: input.outcome,
          })
        }
        for (const item of completed)
        {
          this.emitToolOutcome(input.events, item.invocation, item.result)
        }
        continue
      }

      const call = input.calls[toolIndex]!
      const invocation = this.invocation(
        input.catalog,
        toolIndex,
        call.function.name,
        call.function.arguments ?? {}
      )
      toolIndex++
      input.events.onToolCall(
        invocation.name,
        invocation.args,
        invocation.id,
        invocation.presentation
      )

      const tool = input.catalog.get(invocation.name)
      if (!tool)
      {
        this.recordToolOutcome({
          invocation,
          result: toolError(
            input.catalog.deniedNames.includes(invocation.name)
              ? `Tool ${invocation.name} is denied by permission policy`
              : `Unknown tool: ${invocation.name}`
          ),
          denied: input.catalog.deniedNames.includes(invocation.name),
          budget: input.budget,
          events: input.events,
          doomLoop: input.doomLoop,
          outcome: input.outcome,
        })
        continue
      }

      // a malformed hosted call is answered in place, never approved or run
      const malformed = malformedArgumentsError(invocation.args)
      if (malformed !== undefined)
      {
        this.recordToolOutcome({
          invocation,
          result: toolError(malformed),
          budget: input.budget,
          events: input.events,
          doomLoop: input.doomLoop,
          outcome: input.outcome,
        })
        continue
      }

      const crossesWorkspace = requiresWorkspacePathApproval(
        invocation.name,
        invocation.args,
        this.cwd
      )
      const protectedPath = await touchesProtectedPath(
        invocation.name,
        invocation.args,
        this.cwd
      )
      if (interrupted(invocation)) break
      const policy = this.resolveInvocationPolicy(
        invocation.name,
        crossesWorkspace || protectedPath
      )

      if (policy === 'always_deny')
      {
        this.recordToolOutcome({
          invocation,
          result: toolError(
            `Tool ${invocation.name} is denied by permission policy`
          ),
          budget: input.budget,
          events: input.events,
          doomLoop: input.doomLoop,
          outcome: input.outcome,
          denied: true,
        })
        continue
      }

      // a dropped parameter can turn a safe change into a wrong one, so a tool
      // that asks by default never runs w/ one, whatever its policy is now
      const isDynamic =
        input.catalog.getProfile(invocation.name)?.source === 'dynamic'
      const unknown = isDynamic ? [] : unknownParameters(tool, invocation.args)
      if (
        unknown.length > 0 &&
        getToolPolicy(DEFAULT_PERMISSIONS, invocation.name) !== 'always_allow'
      )
      {
        input.outcome.reliability.validationFailures++
        this.recordToolOutcome({
          invocation,
          result: toolError(unknownParametersError(tool, unknown)),
          budget: input.budget,
          events: input.events,
          doomLoop: input.doomLoop,
          outcome: input.outcome,
        })
        continue
      }

      const unavailable = tool.unavailableReason?.()
      if (unavailable)
      {
        this.recordToolOutcome({
          invocation,
          result: toolError(unavailable),
          budget: input.budget,
          events: input.events,
          doomLoop: input.doomLoop,
          outcome: input.outcome,
        })
        continue
      }

      let previewResolvedPath: string | null | undefined
      let previewHash: string | null | undefined
      if (policy === 'require_approval')
      {
        let decision: ToolApprovalDecision
        try
        {
          decision = await raceAbort(
            input.events.onToolApproval(
              invocation.name,
              invocation.args,
              invocation.presentation,
              invocation.id,
              crossesWorkspace,
              protectedPath
            ),
            input.signal
          )
        }
        catch (error)
        {
          if (interrupted(invocation)) break
          this.recordToolOutcome({
            invocation,
            result: toolError(
              `Tool approval failed for ${invocation.name}: ${toErrorMessage(error)}`
            ),
            budget: input.budget,
            events: input.events,
            doomLoop: input.doomLoop,
            outcome: input.outcome,
            trackDoom: false,
          })
          continue
        }

        const normalized = normalizeApprovalDecision(decision)
        if (!normalized.approved)
        {
          this.recordToolOutcome({
            invocation,
            result: toolError(
              this.interactive || normalized.reason
                ? rejectionError(normalized.reason)
                : NON_INTERACTIVE_APPROVAL_ERROR
            ),
            budget: input.budget,
            events: input.events,
            doomLoop: input.doomLoop,
            outcome: input.outcome,
            denied: true,
          })
          continue
        }
        previewHash = normalized.previewHash
        previewResolvedPath = normalized.previewResolvedPath
      }

      if (interrupted(invocation)) break
      const result = await this.executeTool({
        catalog: input.catalog,
        invocation,
        events: input.events,
        allowOutsideWorkspace: crossesWorkspace,
        maxOutputChars: input.budget.maxOutputChars,
        previewHash,
        previewResolvedPath,
        outcome: input.outcome,
        signal: input.signal,
      })
      this.recordToolOutcome({
        invocation,
        result,
        budget: input.budget,
        events: input.events,
        doomLoop: input.doomLoop,
        outcome: input.outcome,
      })
    }

    if (input.signal?.aborted) input.outcome.aborted = true
    if (!input.outcome.aborted) return

    // only the unannounced tail needs new cards. keep the same bounded args
    // as history, & settle every result before notifying the host
    const firstSkipped = toolIndex
    while (toolIndex < input.calls.length)
    {
      const pending = input.calls[toolIndex]!
      input.outcome.toolResults.push(
        this.buildToolMessage(
          pending.function.name,
          toolError(TOOL_CALL_INTERRUPTED),
          input.budget
        )
      )
      toolIndex++
    }
    for (let index = firstSkipped; index < toolIndex; index++)
    {
      const call = input.storedCalls[index]!.function
      input.events.onToolSkipped?.(
        call.name,
        call.arguments,
        index,
        TOOL_CALL_INTERRUPTED
      )
    }
  }

  private invocation(
    catalog: ToolCatalog,
    id: number,
    name: string,
    args: Record<string, unknown>
  ): ToolInvocation
  {
    return {
      id,
      name,
      args,
      presentation: catalog.presentationFor(name, args),
    }
  }

  // an always_allow tool is gated when its path leaves the workspace or hits
  // a protected path
  private resolveInvocationPolicy(
    toolName: string,
    gated: boolean
  ): ToolPermissions[string]
  {
    const policy = getToolPolicy(this.permissions, toolName)
    return policy === 'always_allow' && gated ? 'require_approval' : policy
  }

  private canRunToolInParallel(
    catalog: ToolCatalog,
    toolName: string,
    args: Record<string, unknown>
  ): boolean
  {
    return (
      catalog.getProfile(toolName)?.parallelSafe === true &&
      malformedArgumentsError(args) === undefined &&
      this.resolveInvocationPolicy(
        toolName,
        requiresWorkspacePathApproval(toolName, args, this.cwd)
      ) === 'always_allow'
    )
  }

  private buildToolExecutionContext(input: {
    allowOutsideWorkspace: boolean
    maxOutputChars: number
    bashAvailable: boolean
    previewHash?: string | null
    previewResolvedPath?: string | null
    signal?: AbortSignal
  }): ToolExecutionContext
  {
    return {
      cwd: this.cwd,
      ollamaHost: this.ollamaHost,
      allowOutsideWorkspace: input.allowOutsideWorkspace,
      subagentRunner: this.subagentRunner,
      codeIntel: this.codeIntel,
      todoState: this.todoState,
      observeFile: this.observeFile,
      matchesSeen: this.matchesSeen,
      forgetFile: this.forgetFile,
      previewHash: input.previewHash,
      previewResolvedPath: input.previewResolvedPath,
      maxOutputChars: input.maxOutputChars,
      bashAvailable: input.bashAvailable,
      signal: input.signal,
    }
  }

  private executeTool(input: {
    catalog: ToolCatalog
    invocation: ToolInvocation
    events: ToolRoundEvents
    allowOutsideWorkspace: boolean
    maxOutputChars: number
    previewHash?: string | null
    previewResolvedPath?: string | null
    outcome: MutableToolRoundOutcome
    signal?: AbortSignal
  }): Promise<ToolResult>
  {
    const {
      catalog,
      invocation,
      allowOutsideWorkspace,
      maxOutputChars,
      previewHash,
      previewResolvedPath,
      outcome,
      signal,
    } = input
    const { name: toolName, args: toolArgs } = invocation
    const failed = (error: unknown) =>
      toolError(
        signal?.aborted
          ? TOOL_CALL_INTERRUPTED
          : `Tool execution failed for ${toolName}: ${toErrorMessage(error)}`
      )
    // file tools do not watch the signal, so nothing may start after an abort
    if (signal?.aborted)
      return Promise.resolve(toolError(TOOL_CALL_INTERRUPTED))
    const tool = catalog.get(toolName)!
    let validation
    try
    {
      validation = validateToolArgs(tool, toolArgs)
    }
    catch (error)
    {
      return Promise.resolve(failed(error))
    }
    if (!validation.ok)
    {
      outcome.reliability.validationFailures++
      return Promise.resolve(toolError(validation.error))
    }

    const bashAvailable =
      catalog.has('bash') &&
      getToolPolicy(this.permissions, 'bash') !== 'always_deny'
    const context = this.buildToolExecutionContext({
      allowOutsideWorkspace,
      maxOutputChars,
      bashAvailable,
      previewHash,
      previewResolvedPath,
      signal,
    })
    // a throwing host callback still stops dispatch before another call starts
    input.events.onToolStart?.(invocation.id)
    if (signal?.aborted)
      return Promise.resolve(toolError(TOOL_CALL_INTERRUPTED))
    const run = async () =>
    {
      // stop each clock before waiting for the other calls in its batch
      const started = performance.now()
      let result: ToolResult
      try
      {
        result = await tool.execute(validation.args, context)
      }
      finally
      {
        invocation.durationMs = Math.round(performance.now() - started)
      }
      if (result.repaired) outcome.reliability.editRepairs++
      const isDynamic = catalog.getProfile(toolName)?.source === 'dynamic'
      const unknown = isDynamic ? [] : unknownParameters(tool, toolArgs)
      if (unknown.length === 0) return result
      return withNote(
        result,
        `(Ignored unknown parameters: ${unknown.join(', ')})`
      )
    }
    return run().catch(failed)
  }

  private buildToolMessage(
    toolName: string,
    result: ToolResult,
    budget: MutableToolResultRoundBudget
  ): OllamaMessage
  {
    const { output, error, omittedChars } = result
    const cappedError = error ? capErrorMessage(error) : error
    const rawContent = formatStoredToolResult(output, cappedError)
    const minimumTokens = budget.minimumTokens[budget.nextResult]
    if (minimumTokens === undefined || budget.remainingCalls <= 0)
    {
      throw new Error('Tool-result round budget consumed out of order')
    }

    const extraTokens = Math.max(
      budget.remainingTokens - budget.remainingMinimumTokens,
      0
    )
    const maxTokens =
      minimumTokens + Math.floor(extraTokens / budget.remainingCalls)
    const baseMarker = toolTruncationMarker(rawContent, toolName)
    // include chars dropped by the tool's own buffer cap so the outer marker
    // reports the real size even when the inner notice is cut away
    const priorOmitted =
      omittedChars !== undefined && omittedChars > 0 ? omittedChars : 0
    const marker =
      priorOmitted > 0
        ? baseMarker.replace(
            `from ${rawContent.length} chars`,
            `from ${rawContent.length + priorOmitted} chars`
          )
        : baseMarker
    const maxRetainedChars = Math.max(
      Math.min(rawContent.length - 1, budget.maxOutputChars - marker.length),
      0
    )
    const messageForRetainedChars = (retainedChars: number): OllamaMessage => ({
      role: 'tool',
      tool_name: toolName,
      content: truncateToolText(rawContent, marker, retainedChars),
    })
    const full: OllamaMessage = {
      role: 'tool',
      tool_name: toolName,
      content:
        rawContent.length <= budget.maxOutputChars
          ? rawContent
          : messageForRetainedChars(maxRetainedChars).content,
    }
    let message = full
    const whole = full.content === rawContent
    const fits = estimateModelRequestMessageTokens(full) <= maxTokens
    const page =
      fits && whole
        ? null
        : fitPage(toolName, result, budget.maxOutputChars, maxTokens)
    // a result cut in the middle or left out vouches for none of its lines
    let shown =
      (fits && whole) || !result.shown
        ? result.shown
        : { ...result.shown, to: result.shown.from - 1 }

    if (page)
    {
      message = page.message
      shown = page.shown
    }
    else if (!fits)
    {
      const notice = rawContent.includes('[redacted]')
        ? TOOL_RESULT_REDACTED_OMITTED
        : TOOL_RESULT_OMITTED
      const fallback: OllamaMessage = {
        role: 'tool',
        tool_name: toolName,
        content: error ? formatStoredToolResult('', notice) : notice,
      }
      if (estimateModelRequestMessageTokens(fallback) > maxTokens)
      {
        throw new Error('Tool-result minimum exceeds its reserved round budget')
      }

      // a cut failure keeps its error prefix & some text, or stays the fallback
      let low = error ? MIN_RETAINED_ERROR_CHARS : 1
      let high = maxRetainedChars
      message = fallback
      while (low <= high)
      {
        const chars = Math.floor((low + high) / 2)
        const candidate = messageForRetainedChars(chars)
        if (estimateModelRequestMessageTokens(candidate) <= maxTokens)
        {
          message = candidate
          low = chars + 1
        }
        else
        {
          high = chars - 1
        }
      }
    }

    const usedTokens = estimateModelRequestMessageTokens(message)
    budget.remainingTokens -= usedTokens
    budget.remainingMinimumTokens -= minimumTokens
    budget.remainingCalls--
    budget.nextResult++
    if (shown) this.observeLines?.(shown)
    return message
  }

  private recordToolOutcome(input: {
    invocation: ToolInvocation
    result: ToolResult
    budget: MutableToolResultRoundBudget
    events: ToolRoundEvents
    doomLoop: DoomLoopDetector
    outcome: MutableToolRoundOutcome
    trackDoom?: boolean
    // the call was refused, by policy or by the user, & never ran
    denied?: boolean
  }): void
  {
    this.stageToolOutcome(input)
    this.emitToolOutcome(input.events, input.invocation, input.result)
  }

  private stageToolOutcome(input: {
    invocation: ToolInvocation
    result: ToolResult
    budget: MutableToolResultRoundBudget
    doomLoop: DoomLoopDetector
    outcome: MutableToolRoundOutcome
    trackDoom?: boolean
    // the call was refused, by policy or by the user, & never ran
    denied?: boolean
  }): void
  {
    input.outcome.toolResults.push(
      this.buildToolMessage(input.invocation.name, input.result, input.budget)
    )
    if (input.result.diff)
    {
      const { change, diff } = input.result
      const path = change?.path ?? input.invocation.args.path
      input.outcome.effects.editDiffs.push({
        path: typeof path === 'string' ? path : input.invocation.name,
        diff,
        change,
      })
    }
    if (input.result.change)
    {
      input.outcome.effects.fileChanges.push({ ...input.result.change })
    }
    if (input.result.todoChange)
    {
      const current = input.outcome.effects.todoChange
      if (current)
      {
        current.after = cloneTodoItems(input.result.todoChange.after)
      }
      else
      {
        input.outcome.effects.todoChange = {
          before: cloneTodoItems(input.result.todoChange.before),
          after: cloneTodoItems(input.result.todoChange.after),
        }
      }
    }

    const shellWrite =
      input.invocation.name === 'bash' &&
      !input.result.error?.trim() &&
      isPlainShellWrite(String(input.invocation.args.command ?? ''))
    const trip =
      input.trackDoom === false
        ? null
        : input.doomLoop.record(
            input.invocation.name,
            input.invocation.args,
            input.result.error,
            {
              mutated:
                didMutateWorkspace(input.invocation.name, input.result) ||
                shellWrite,
              output: input.result.output,
              denied: input.denied,
            }
          )
    if (trip && !input.outcome.doomTrip) input.outcome.doomTrip = trip
  }

  private emitToolOutcome(
    events: ToolRoundEvents,
    invocation: ToolInvocation,
    result: ToolResult
  ): void
  {
    events.onToolResult(
      invocation.name,
      result.output,
      result.error,
      invocation.id,
      result.diff,
      invocation.durationMs === undefined
        ? undefined
        : {
            durationMs: invocation.durationMs,
            ...(result.resolvedPath && { resolvedPath: result.resolvedPath }),
          }
    )
  }
}
