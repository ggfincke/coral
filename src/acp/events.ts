// src/acp/events.ts
// project Coral run callbacks into ordered ACP session updates

import {
  measuredPromptTokens,
  completeCost,
  type SessionInsights,
} from './session-insights.js'
import { randomUUID } from 'node:crypto'
import { isAbsolute, resolve } from 'node:path'
import type {
  AgentContext,
  ContentBlock,
  SessionUpdate,
  ToolCallUpdate,
  ToolKind,
  Usage,
} from '@agentclientprotocol/sdk/unstable'
import { methods } from '@agentclientprotocol/sdk/unstable'
import {
  SURFACE_MAX_ITERATIONS,
  type AgentEvents,
  type ToolApprovalDecision,
} from '../agent/contracts.js'
import type {
  CompactionResult,
  CompactionStop,
} from '../agent/state/compaction.js'
import { sessionToolGrantFingerprint } from '../runtime/interactive-session.js'
import { previewToolDiff } from '../tools/preview.js'
import { formatWritePath } from '../shared/workspace-path.js'
import { getBuiltInToolRegistration } from '../tools/catalog.js'
import { describeCommit, describePush } from '../tools/git.js'
import type { ToolCallPresentation } from '../tools/tool.js'
import type { SessionCostSnapshot } from '../types/session-cost.js'
import type { TodoItem } from '../types/todo.js'
import { ellipsize } from '../utils/ellipsize.js'
import { tryParseJson } from '../utils/json.js'
import {
  capStoredOutput,
  truncateToLineBoundary,
} from '../utils/truncate-output.js'
import {
  flattenUntrustedText,
  revealUntrustedText,
  sanitizeUntrustedText,
  stringifyForDisplay,
} from '../utils/untrusted-text.js'
import { boundedDiagnostic } from './errors.js'
import {
  runtimeModeAutoApproves,
  type CoralRuntimeMode,
} from './session-policy.js'

const MAX_TOOL_OUTPUT_CHARS = 32_768
const MAX_TOOL_INPUT_CHARS = MAX_TOOL_OUTPUT_CHARS
const MAX_TOOL_INPUT_FIELD_CHARS = 4_000
const MAX_TOOL_TITLE_CHARS = 240

interface ActiveToolCall
{
  acpId: string
  args: Record<string, unknown>
  name: string
  presentation?: ToolCallPresentation
  permissionRequested: boolean
}

export interface AcpEventProjectionOptions
{
  sessionId: string
  cwd: string
  client: AgentContext
  signal: AbortSignal
  // approvals need a live, unaborted operation; updates flush until settle()
  isCurrent: () => boolean
  getTodos: () => TodoItem[]
  getContextWindow: () => number
  getSessionCost?: () => SessionCostSnapshot | undefined
  // read at each approval so a mid-turn mode change applies to the next call
  getRuntimeMode: () => CoralRuntimeMode
  // in-memory allow-always grants owned by the session binding, keyed by
  // sessionToolGrantFingerprint so each grant covers only its own scope
  sessionToolGrants: Set<string>
  // negotiated from initialize clientCapabilities.session.compaction
  supportsCompaction?: boolean
  insights?: SessionInsights
}

export class AcpIdAllocator
{
  private readonly instanceId = randomUUID()
  private nextValue = 0

  constructor(private readonly sessionId: string)
  {}

  next(kind: 'message' | 'thought' | 'tool' | 'compaction'): string
  {
    this.nextValue += 1
    return `${this.sessionId}:${this.instanceId}:${kind}:${this.nextValue}`
  }
}

function toolKind(name: string): ToolKind
{
  if (['grep', 'glob', 'search_code'].includes(name)) return 'search'
  if (['write_file', 'edit_file'].includes(name)) return 'edit'
  if (name === 'bash') return 'execute'
  if (name === 'task') return 'think'
  if (
    [
      'read_file',
      'list_files',
      'code_intel',
      'git_status',
      'git_diff',
      'git_log',
    ].includes(name)
  )
  {
    return 'read'
  }
  return 'other'
}

// controls show escaped so the title never hides part of what will run
function fullToolTitle(
  name: string,
  presentation?: ToolCallPresentation
): string
{
  const label = presentation?.label || name
  const title = presentation?.summary
    ? `${label}: ${presentation.summary}`
    : label
  return flattenUntrustedText(title)
}

function toolTitle(name: string, presentation?: ToolCallPresentation): string
{
  return ellipsize(fullToolTitle(name, presentation), MAX_TOOL_TITLE_CHARS)
}

// the whole call as text when the title could not hold it; a command comes from
// the raw argument because the summary has its own cap
function permissionDetails(call: ActiveToolCall): string | undefined
{
  const title = fullToolTitle(call.name, call.presentation)
  if (title.length <= MAX_TOOL_TITLE_CHARS) return undefined
  return call.name === 'bash' && typeof call.args.command === 'string'
    ? revealUntrustedText(call.args.command)
    : title
}

// only tools that accept a workspace path argument emit ACP locations
function toolLocations(
  name: string,
  cwd: string,
  args: Record<string, unknown>
): Array<{ path: string }> | undefined
{
  const rule = getBuiltInToolRegistration(name)?.workspacePath
  if (!rule) return undefined
  let value = args[rule.argument]
  if (rule.argument === 'paths' && typeof value === 'string')
  {
    const parsed = tryParseJson(value)
    if (Array.isArray(parsed)) value = parsed
  }
  const entries =
    rule.argument === 'paths' ? (Array.isArray(value) ? value : []) : [value]
  const seen = new Set<string>()
  const locations: Array<{ path: string }> = []
  for (const entry of entries)
  {
    if (typeof entry !== 'string' || entry.length === 0) continue
    const resolved = isAbsolute(entry) ? entry : resolve(cwd, entry)
    if (seen.has(resolved)) continue
    seen.add(resolved)
    locations.push({ path: resolved })
  }
  return locations.length > 0 ? locations : undefined
}

// room for truncation markers so bounded tool text stays within its cap
const TRUNCATION_MARKER_RESERVE = 64

function boundedToolOutput(output: string): string
{
  const sanitized = sanitizeUntrustedText(output)
  if (sanitized.length <= MAX_TOOL_OUTPUT_CHARS) return sanitized
  return capStoredOutput(
    sanitized,
    MAX_TOOL_OUTPUT_CHARS - TRUNCATION_MARKER_RESERVE
  ).text
}

// a patch is only readable from its start, so it keeps the head
function boundedDiff(diff: string): string
{
  const sanitized = sanitizeUntrustedText(diff)
  if (sanitized.length <= MAX_TOOL_OUTPUT_CHARS) return sanitized
  const truncated = truncateToLineBoundary(
    sanitized,
    MAX_TOOL_OUTPUT_CHARS - TRUNCATION_MARKER_RESERVE
  )
  return `${truncated.head}\n\n[${truncated.omitted} characters omitted]`
}

type ToolInput = Pick<ActiveToolCall, 'name' | 'args'>

function toolInput(call: ToolInput): Record<string, unknown>
{
  return {
    toolName: call.name,
    arguments: call.args,
    // ACP clients read shell commands directly from rawInput.command
    ...(call.name === 'bash' && typeof call.args.command === 'string'
      ? { command: call.args.command }
      : {}),
  }
}

// bound tool_call notifications so large writes stay small; approvals stay whole
function boundedToolInput(call: ToolInput): Record<string, unknown>
{
  const raw = toolInput(call)
  const text = stringifyForDisplay(raw)
  if (text.length <= MAX_TOOL_INPUT_CHARS) return raw
  const shortened = JSON.parse(text, (_key, value: unknown) =>
    typeof value === 'string'
      ? capStoredOutput(value, MAX_TOOL_INPUT_FIELD_CHARS).text
      : value
  ) as Record<string, unknown>
  const bounded = { ...shortened, truncated: true }
  if (stringifyForDisplay(bounded).length <= MAX_TOOL_INPUT_CHARS)
    return bounded
  // many short values: show how the arguments start instead
  return {
    toolName: call.name,
    truncated: true,
    argumentsPreview: ellipsize(
      stringifyForDisplay(call.args),
      MAX_TOOL_INPUT_FIELD_CHARS,
      '… [truncated]'
    ),
  }
}

export function buildPlanUpdate(todos: readonly TodoItem[]): SessionUpdate
{
  return {
    sessionUpdate: 'plan',
    entries: todos.map((todo) => ({
      content: flattenUntrustedText(todo.content),
      priority: 'medium',
      status: todo.status,
    })),
  }
}

// a protected write is labelled in the title, as the TUI approval box does
function permissionToolCall(
  call: ActiveToolCall,
  protectedPath: boolean,
  note?: string
): ToolCallUpdate
{
  const title = toolTitle(call.name, call.presentation)
  const text = [permissionDetails(call), note].filter(Boolean).join('\n\n')
  return {
    toolCallId: call.acpId,
    kind: toolKind(call.name),
    status: 'pending',
    title: protectedPath ? `Protected path: ${title}` : title,
    rawInput: toolInput(call),
    ...(text
      ? {
          content: [{ type: 'content', content: { type: 'text', text } }],
        }
      : {}),
  }
}

// each allow_always covers only its own scope, so its name says which one,
// matching grantNotice in src/tui/run/approval-box.ts
function alwaysAllowName(toolName: string, crossesWorkspace: boolean): string
{
  if (crossesWorkspace) return 'Always allow outside the workspace this session'
  return getBuiltInToolRegistration(toolName)?.workspacePath === undefined
    ? 'Always allow this session'
    : 'Always allow inside the workspace this session'
}

// say when history was cut rather than summarized; the summary itself stays out
function trimNotice(
  replacement: CompactionResult | undefined
): ContentBlock[] | undefined
{
  if (replacement?.type !== 'trimmed') return undefined
  const reason = replacement.trimReason
  const text =
    reason === 'message_limit'
      ? 'Context trimmed to recent history (message limit reached)'
      : reason === 'summary_too_large'
        ? 'Context trimmed to recent history (summary would not fit)'
        : 'Context trimmed to recent history (summarization unavailable)'
  return [{ type: 'text', text }]
}

export class AcpEventProjection
{
  private readonly tools = new Map<number, ActiveToolCall>()
  private notificationTail: Promise<void> = Promise.resolve()
  private assistantMessageId?: string
  private thoughtMessageId?: string
  private latestUsage?: Usage
  private latestContextTokens?: number
  private promptInputTokens = 0
  private promptOutputTokens = 0
  private promptCachedReadTokens?: number
  private promptCachedWriteTokens?: number
  private agentError?: Error
  private openCompactionId?: string
  // latest history replacement in this operation, keeping its initial beforeTokens
  private replacement?: CompactionResult
  private settled = false

  constructor(
    private readonly options: AcpEventProjectionOptions,
    private readonly ids: AcpIdAllocator
  )
  {}

  // a cancelled turn still flushes its own updates before the prompt
  // responds; only callbacks after settle() are dropped
  private enqueue(update: SessionUpdate): void
  {
    if (this.settled) return
    this.notificationTail = this.notificationTail.then(async () =>
    {
      await this.options.client.notify(methods.client.session.update, {
        sessionId: this.options.sessionId,
        update,
      })
    })
    // observe failures immediately while retaining the rejection for drain
    void this.notificationTail.catch(() =>
    {})
  }

  private reportUsage(meta: Record<string, unknown> | undefined): void
  {
    const size = this.options.getContextWindow()
    if (size <= 0) return
    const used =
      this.latestContextTokens ?? this.options.insights?.contextTokens() ?? 0
    const cost = completeCost(this.options.getSessionCost?.())
    this.enqueue({
      sessionUpdate: 'usage_update',
      used: Math.min(Math.max(used, 0), size),
      size,
      ...(cost ? { cost } : {}),
      ...(meta ? { _meta: meta } : {}),
    })
  }

  private resetMessageSegments(): void
  {
    this.assistantMessageId = undefined
    this.thoughtMessageId = undefined
  }

  // a stop reason gets its own message, apart from any streamed reply
  private announceStop(reason: string): void
  {
    this.resetMessageSegments()
    this.enqueue({
      sessionUpdate: 'agent_message_chunk',
      messageId: this.ids.next('message'),
      content: { type: 'text', text: `Coral stopped this turn: ${reason}` },
    })
  }

  private startCompaction(): void
  {
    if (!this.options.supportsCompaction) return
    this.resetMessageSegments()
    this.openCompactionId = this.ids.next('compaction')
    this.enqueue({
      sessionUpdate: 'compaction_update',
      compactionId: this.openCompactionId,
      status: 'in_progress',
    })
  }

  // clients resend their instructions on completed, so only a real history
  // replacement may send it; a trim w/o a summary request has no start to reuse
  private endCompaction(stop: CompactionStop): void
  {
    const replacement = this.replacement
    const compactionId = this.openCompactionId
    this.openCompactionId = undefined
    this.replacement = undefined
    if (stop.status !== 'completed') this.options.insights?.record(stop.status)
    if (!this.options.supportsCompaction) return
    this.resetMessageSegments()
    const summary =
      trimNotice(replacement) ??
      (this.options.insights && replacement?.type === 'summarized'
        ? [
            {
              type: 'text' as const,
              text: `History summarized automatically (~${replacement.beforeTokens} to ~${replacement.afterTokens} tokens)`,
            },
          ]
        : undefined)
    this.enqueue({
      sessionUpdate: 'compaction_update',
      compactionId: compactionId ?? this.ids.next('compaction'),
      status: stop.status,
      ...(summary ? { summary } : {}),
      ...(stop.status === 'failed' ? { error: stop.error } : {}),
    })
  }

  // end a compaction the turn left open
  private closeOpenCompaction(): void
  {
    if (this.openCompactionId === undefined) return
    this.endCompaction(
      this.replacement
        ? { status: 'completed' }
        : this.options.signal.aborted
          ? { status: 'cancelled' }
          : { status: 'failed', error: 'Context compaction did not finish' }
    )
  }

  private async requestToolApproval(
    name: string,
    args: Record<string, unknown>,
    callId: number | undefined,
    crossesWorkspace: boolean,
    protectedPath: boolean
  ): Promise<ToolApprovalDecision>
  {
    if (callId === undefined) return false
    const call = this.tools.get(callId)
    if (!call || !this.options.isCurrent()) return false
    if (
      call.name !== name ||
      stringifyForDisplay(call.args) !== stringifyForDisplay(args)
    )
    {
      return false
    }
    if (call.permissionRequested) return false
    call.permissionRequested = true
    const grantKey = sessionToolGrantFingerprint(
      name,
      call.presentation,
      crossesWorkspace
    )
    // auto-approved calls skip only the prompt; tool_call & its update still
    // flow. no session grant covers a protected path
    if (
      (!protectedPath && this.options.sessionToolGrants.has(grantKey)) ||
      runtimeModeAutoApproves(
        this.options.getRuntimeMode(),
        name,
        crossesWorkspace,
        protectedPath
      )
    )
    {
      return true
    }
    // the arguments alone may not say which branch a push lands on,
    // what is staged for a commit, or which repo hooks will run
    const note =
      name === 'git_push'
        ? await describePush(args, this.options.cwd)
        : name === 'git_commit'
          ? boundedToolOutput(
              revealUntrustedText(await describeCommit(this.options.cwd))
            )
          : undefined
    await this.drain()
    if (!this.options.isCurrent()) return false

    const preview =
      name === 'write_file' || name === 'edit_file'
        ? await previewToolDiff(name, args, {
            cwd: this.options.cwd,
            allowOutsideWorkspace: crossesWorkspace,
          })
        : null
    if (!this.options.isCurrent()) return false
    const target = preview?.resolvedPath
    const approval =
      preview?.beforeHash === undefined
        ? true
        : {
            approved: true,
            previewHash: preview.beforeHash,
            previewResolvedPath: target ?? null,
          }
    const permission = permissionToolCall(
      call,
      protectedPath,
      target ? formatWritePath(String(args.path), target) : note
    )
    if (target)
      permission.locations = [
        ...(toolLocations(name, this.options.cwd, args) ?? []),
        { path: target },
      ]
    const allowId = `${call.acpId}:allow-once`
    const alwaysId = `${call.acpId}:allow-always`
    const rejectId = `${call.acpId}:reject-once`
    const response = await this.options.client.request(
      methods.client.session.requestPermission,
      {
        sessionId: this.options.sessionId,
        toolCall: permission,
        options: [
          {
            optionId: allowId,
            name: 'Allow once',
            kind: 'allow_once',
          },
          ...(protectedPath
            ? []
            : [
                {
                  optionId: alwaysId,
                  name: alwaysAllowName(name, crossesWorkspace),
                  kind: 'allow_always' as const,
                },
              ]),
          {
            optionId: rejectId,
            name: 'Reject once',
            kind: 'reject_once',
          },
        ],
      },
      { cancellationSignal: this.options.signal }
    )
    if (!this.options.isCurrent()) return false
    if (response.outcome.outcome !== 'selected') return false
    // like the TUI's (a), the grant covers the tool w/ any arguments in this
    // call's scope only (inside or outside the workspace) until the binding is
    // released; protected calls never offer it
    if (response.outcome.optionId === alwaysId && !protectedPath)
    {
      this.options.sessionToolGrants.add(grantKey)
      return approval
    }
    return response.outcome.optionId === allowId ? approval : false
  }

  private emitPlan(): void
  {
    this.enqueue(buildPlanUpdate(this.options.getTodos()))
  }

  events(): AgentEvents
  {
    return {
      onRetryBoundary: () => this.resetMessageSegments(),
      onInstructionNotice: (text) =>
        this.enqueue({
          sessionUpdate: 'agent_message_chunk',
          messageId: this.ids.next('message'),
          content: { type: 'text', text },
        }),
      onToken: (token) =>
      {
        this.thoughtMessageId = undefined
        this.assistantMessageId ??= this.ids.next('message')
        this.enqueue({
          sessionUpdate: 'agent_message_chunk',
          messageId: this.assistantMessageId,
          content: { type: 'text', text: token },
        })
      },
      onThinking: (thinking) =>
      {
        this.assistantMessageId = undefined
        this.thoughtMessageId ??= this.ids.next('thought')
        this.enqueue({
          sessionUpdate: 'agent_thought_chunk',
          messageId: this.thoughtMessageId,
          content: { type: 'text', text: thinking },
        })
      },
      onToolCall: (name, args, callId, presentation) =>
      {
        this.resetMessageSegments()
        const call: ActiveToolCall = {
          acpId: this.ids.next('tool'),
          args,
          name,
          presentation,
          permissionRequested: false,
        }
        this.tools.set(callId, call)
        this.enqueue({
          sessionUpdate: 'tool_call',
          toolCallId: call.acpId,
          title: toolTitle(name, presentation),
          kind: toolKind(name),
          status: 'pending',
          locations: toolLocations(name, this.options.cwd, args),
          rawInput: boundedToolInput(call),
        })
      },
      onToolStart: (callId) =>
      {
        const call = this.tools.get(callId)
        if (!call) return
        this.enqueue({
          sessionUpdate: 'tool_call_update',
          toolCallId: call.acpId,
          status: 'in_progress',
        })
      },
      onToolSkipped: (name, args, _callId, error) =>
      {
        this.resetMessageSegments()
        const output = boundedToolOutput(error)
        this.enqueue({
          sessionUpdate: 'tool_call',
          toolCallId: this.ids.next('tool'),
          title: toolTitle(name),
          kind: toolKind(name),
          status: 'failed',
          rawInput: boundedToolInput({ name, args }),
          content: [
            { type: 'content', content: { type: 'text', text: output } },
          ],
          rawOutput: { output: '', error: output },
        })
      },
      onToolResult: (name, result, error, callId, diff, details) =>
      {
        this.resetMessageSegments()
        const call = this.tools.get(callId)
        const toolCallId = call?.acpId ?? this.ids.next('tool')
        const target = details?.resolvedPath
        const output = boundedToolOutput(
          error ? (result ? `${error}\n${result}` : error) : result
        )
        this.enqueue({
          sessionUpdate: 'tool_call_update',
          toolCallId,
          status: error ? 'failed' : 'completed',
          ...(target && {
            locations: [
              ...(toolLocations(name, this.options.cwd, call?.args ?? {}) ??
                []),
              { path: target },
            ],
            title: toolTitle(name, {
              label: call?.presentation?.label ?? name,
              mcp: false,
              summary: formatWritePath(String(call?.args.path ?? name), target),
            }),
          }),
          content: output
            ? [{ type: 'content', content: { type: 'text', text: output } }]
            : undefined,
          rawOutput: {
            output,
            ...(error ? { error: boundedToolOutput(error) } : {}),
            ...(diff ? { diff: boundedDiff(diff) } : {}),
          },
        })
        this.tools.delete(callId)
        if (name === 'todo_write') this.emitPlan()
      },
      onToolApproval: (
        name,
        args,
        _presentation,
        callId,
        crossesWorkspace,
        protectedPath
      ) =>
        this.requestToolApproval(
          name,
          args,
          callId,
          // fail closed: only an explicit in-workspace, unprotected call can
          // auto-accept edits or use a session grant
          crossesWorkspace !== false,
          protectedPath !== false
        ),
      onMcpLaunchApproval: async () => false,
      // ACP has no continue prompt, so the turn says why it stops
      onDoomLoop: async (message) =>
      {
        this.announceStop(sanitizeUntrustedText(message))
        return false
      },
      onAnswer: () => this.options.insights?.acceptAnswer(),
      onUsage: (usage) =>
      {
        this.promptInputTokens += usage.promptTokens
        this.promptOutputTokens += usage.completionTokens
        if (usage.cachedPromptTokens !== undefined)
          this.promptCachedReadTokens =
            (this.promptCachedReadTokens ?? 0) + usage.cachedPromptTokens
        if (usage.cacheWriteTokens !== undefined)
          this.promptCachedWriteTokens =
            (this.promptCachedWriteTokens ?? 0) + usage.cacheWriteTokens
        this.latestUsage = {
          totalTokens: this.promptInputTokens + this.promptOutputTokens,
          inputTokens: this.promptInputTokens,
          outputTokens: this.promptOutputTokens,
          ...(this.promptCachedReadTokens !== undefined
            ? { cachedReadTokens: this.promptCachedReadTokens }
            : {}),
          ...(this.promptCachedWriteTokens !== undefined
            ? { cachedWriteTokens: this.promptCachedWriteTokens }
            : {}),
        }
        this.latestContextTokens =
          measuredPromptTokens(usage) ?? usage.contextTokens
        this.reportUsage(
          this.options.insights?.observe(usage, this.latestUsage)
        )
      },
      onCompactionStart: () => this.startCompaction(),
      // pruning keeps the client's instructions, so it is not reported
      onCompaction: (result) =>
      {
        this.options.insights?.record(result.type, result)
        if (result.type !== 'pruned')
        {
          this.replacement = this.replacement
            ? { ...result, beforeTokens: this.replacement.beforeTokens }
            : result
        }
      },
      onCompactionStop: (stop) => this.endCompaction(stop),
      onDone: () =>
      {},
      // max_turn_requests says nothing about the cap or that the turn can go on
      onIterationLimit: () =>
      {
        this.announceStop(
          `it reached the limit of ${SURFACE_MAX_ITERATIONS} model rounds. Send a message to continue.`
        )
      },
      // clients may hide the request error's text, so the transcript says why
      // the turn failed, once. a cancelled turn is not a failure
      onError: (error) =>
      {
        const announced = this.agentError !== undefined
        this.agentError = error
        if (announced || this.options.signal.aborted) return
        this.announceStop(boundedDiagnostic(error))
      },
    }
  }

  getUsage(): Usage | undefined
  {
    return this.latestUsage ? { ...this.latestUsage } : undefined
  }

  getAgentError(): Error | undefined
  {
    return this.agentError
  }

  async drain(): Promise<void>
  {
    await this.notificationTail
  }

  // end tool calls and a compaction the turn left open, flush, then ignore
  // late callbacks
  async settle(): Promise<void>
  {
    for (const call of this.tools.values())
    {
      const error = 'Tool call did not finish'
      this.enqueue({
        sessionUpdate: 'tool_call_update',
        toolCallId: call.acpId,
        status: 'failed',
        content: [{ type: 'content', content: { type: 'text', text: error } }],
        rawOutput: { output: '', error },
      })
    }
    this.tools.clear()
    this.closeOpenCompaction()
    const lateCost = this.options.insights?.finishTurn(this.latestUsage)
    if (lateCost) this.reportUsage(lateCost)
    this.settled = true
    await this.drain()
  }
}
