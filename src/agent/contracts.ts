// src/agent/contracts.ts
// public Agent values and callback contracts

import type { ToolPermissions } from '../config/permissions.js'
import type { McpConfigResolution } from '../config/mcp.js'
import type { ToolsConfig } from '../config/tools.js'
import type { CodeIntelService } from '../lsp/contracts.js'
import type { UserInstructions } from '../skills/discover.js'
import type { SkillIndex } from '../skills/types.js'
import type {
  ActiveMcpMode,
  McpLaunchApprovalRequest,
  McpMode,
  McpStatus,
} from '../mcp/types.js'
import type { SubagentRunner } from '../tools/subagent.js'
import type { Tool, ToolCallPresentation } from '../tools/tool.js'
import type { TodoState } from '../types/todo.js'
import type { AttachmentMaterialization } from './request/attachments.js'
import type { CompactionResult, CompactionStop } from './state/compaction.js'
import type { AgentInferenceClient } from './inference-client.js'
import type {
  TurnContextDependencies,
  TurnInput,
} from './request/turn-context.js'
import type { VerificationResult } from './loop/edit-verification.js'
import type { SessionCostSnapshot } from '../types/session-cost.js'
import type { HostedEffort, ThinkingMode } from '../types/inference.js'

// token usage reported by the inference backend; durations use nanoseconds
export interface TokenUsage
{
  requestedThinking?: ThinkingMode
  // scale used to plan this request, before its counts recalibrate the next one
  promptScale?: number
  requestReason?:
    'answer_only' | 'continuation' | 'window_replan' | 'overflow_retry'
  thinkingOmitted?: true
  doneReason?: string
  promptTokens: number
  completionTokens: number
  totalPromptTokens: number
  totalCompletionTokens: number
  // current context occupancy used by compaction
  contextTokens: number
  // prompt tokens a hosted API served from its prompt cache
  cachedPromptTokens?: number
  cacheWriteTokens?: number
  totalCachedPromptTokens: number
  // current-turn durations when the server reports them
  promptEvalDurationNs?: number
  evalDurationNs?: number
  loadDurationNs?: number
  totalPromptEvalDurationNs: number
  totalEvalDurationNs: number
  // client-observed monotonic timings from request dispatch in milliseconds
  requestCostUsd?: number
  firstTokenMs?: number
  firstThinkingMs?: number
  firstContentMs?: number
  elapsedMs?: number
  // set when the backend omitted a count so callers distinguish missing from 0
  missingPromptTokens?: boolean
  missingCompletionTokens?: boolean
}

// the pinned window & what decided it, for /status
export interface ContextCap
{
  window: number
  // the model's own limit, equal to window when nothing narrowed it
  native: number
  // setting, measurement, or estimate that set the window
  source: string
  // why the measurement that set the window may be out of date
  stale?: string
  // why a measurement for this model was not used
  ignored?: string
  // why the window rests on system RAM instead of VRAM
  probeFailure?: string
}

// settled turn status is reported independently of onDone and onError;
// doom_loop_stopped means the host declined to continue a stuck loop, &
// a length_limit reason that the failed reply hit its output token cap
export type AgentRunOutcome =
  | {
      status:
        | 'completed'
        | 'iteration_limit'
        | 'cancelled'
        | 'stopped'
        | 'doom_loop_stopped'
    }
  | { status: 'failed'; error: Error; reason?: 'length_limit' }

// exec, ACP, and durable tasks cap model rounds per turn; the TUI stays uncapped
export const SURFACE_MAX_ITERATIONS = 100

// stored reply text for a turn interrupted after thinking but before any text
export const INTERRUPTED_REPLY_PLACEHOLDER = '(interrupted)'

// a rejection may carry the user's free-text reason; an approval may carry the
// previewed file's digest (null when absent) so disk changes refuse execution
export type ToolApprovalDecision =
  | boolean
  | {
      approved: boolean
      reason?: string
      previewHash?: string | null
      previewResolvedPath?: string | null
    }

// callbacks for streaming tokens, tool calls, and completion
export interface AgentEvents
{
  onToken: (token: string) => void
  onThinking?: (thinking: string) => void
  // correlate each result when parallel calls are announced before resolution
  onToolCall: (
    name: string,
    args: Record<string, unknown>,
    callId: number,
    presentation?: ToolCallPresentation
  ) => void
  onRetryBoundary?: () => void
  onToolSkipped?: (
    name: string,
    args: Record<string, unknown>,
    callId: number,
    error: string
  ) => void
  // report that an announced call runs now, after any approval
  onToolStart?: (callId: number) => void
  onToolResult: (
    name: string,
    result: string,
    error: string | undefined,
    callId: number,
    diff?: string,
    details?: { durationMs?: number; resolvedPath?: string }
  ) => void
  // report a tool round whose calls & results are both in history
  onToolRound?: () => void
  // approve or reject a require_approval invocation; promoted (path leaves the
  // workspace) & protectedPath (write to git internals or Coral control files)
  // are the only reasons an always_allow tool gets gated
  onToolApproval: (
    name: string,
    args: Record<string, unknown>,
    presentation?: ToolCallPresentation,
    callId?: number,
    promoted?: boolean,
    protectedPath?: boolean
  ) => Promise<ToolApprovalDecision>
  // launch trust is separate from per-tool approval and is never automatic
  onMcpLaunchApproval?: (request: McpLaunchApprovalRequest) => Promise<boolean>
  // surface MCP config issues, inactive servers, or dropped tools once per change
  onMcpNotice?: (notices: string[]) => void
  onInstructionNotice?: (message: string) => void
  // continue or stop after a stuck loop is detected
  onDoomLoop?: (message: string) => Promise<boolean>
  // report the warn-only post-edit self-check result
  onVerification?: (result: VerificationResult) => void
  onUsage?: (usage: TokenUsage) => void
  // the last inference produced the accepted answer after all retry checks
  onAnswer?: () => void
  // report one atomic attachment materialization for transcript notices
  onAttachments?: (result: AttachmentMaterialization) => void
  // report once per operation, before its first summary request
  onCompactionStart?: () => void
  // report every history change; one operation can make several
  onCompaction?: (result: CompactionResult) => void
  // report the single ending of an operation that started or replaced history;
  // pruning alone has none
  onCompactionStop?: (stop: CompactionStop) => void
  onIterationLimit?: () => void
  onDone: () => void
  onError: (error: Error) => void
}

export interface AgentMcpManager
{
  initialize(options: {
    maxToolNameLength?: number
    signal?: AbortSignal
    onLaunchApproval?: (request: McpLaunchApprovalRequest) => Promise<boolean>
  }): Promise<Tool[]>
  getStatus(): McpStatus
  dispose(): Promise<void>
}

export type AgentMcpManagerFactory = (
  mode: ActiveMcpMode
) => Promise<AgentMcpManager>

export interface SamplingOverrides
{
  seed?: number
  temperature?: number
}

export interface AgentOptions
{
  // false locks thinking off for this launch; a named choice is temporary
  think?: ThinkingMode
  // override the configured hosted effort; local models ignore it
  effort?: HostedEffort
  // restrict the tool set for read-only subagents
  tools?: readonly Tool[]
  // cap tool-call rounds; undefined means unlimited
  maxIterations?: number
  // read context limits from this folder instead of cwd; a task's worktree lacks
  // the source checkout's Git-ignored & subfolder config
  contextCwd?: string
  // inherit the parent's num_ctx so subagents preserve the Ollama KV cache
  numCtx?: number
  // inherit the parent's local prompt cap, which a measured window can lift;
  // numCtx alone never does
  maxPromptTokens?: number
  // inherit the parent's hosted output cap alongside its pinned window
  hostedOutputTokens?: number
  // inherit the parent's chat renderer, since a pinned window skips the lookup
  renderer?: string
  // pin local sampling for repeatable runs (evals); hosted transports ignore it
  sampling?: SamplingOverrides
  // run a read-only self-check after edit-producing turns
  verifyEdits?: boolean
  // override local and user tool policy for deterministic callers
  permissions?: ToolPermissions
  // use a parent's tool settings instead of reading the config files again
  toolsConfig?: ToolsConfig
  // share the interactive Agent's lazy LSP client with read-only subagents
  codeIntel?: CodeIntelService
  // select user-configured MCP capability policy for this Agent
  mcpMode?: McpMode
  // reuse one MCP config snapshot across primary Agent replacements and mode changes
  mcpConfig?: McpConfigResolution
  // inject restored session state before the Agent becomes observable
  todoState?: TodoState
  // deterministic context I/O seam for the turn assembler
  turnContext?: TurnContextDependencies
  // primary interactive sessions observe files; exec and subagents stay opt-in
  trackFileChanges?: boolean
  // narrow transport seam; production routes by model ref by default
  inferenceClient?: AgentInferenceClient
  // restore paid usage separately from editable conversation history
  sessionCost?: SessionCostSnapshot
  historicalUsageUnknown?: boolean
  // composition roots discover and inject skills; Agent never scans the home
  skills?: SkillIndex
  // capped personal instructions selected by the prompt builder per model
  userInstructions?: string | UserInstructions
  // inject the project instruction file; read-only subagents opt out
  projectContext?: boolean
  // false when nobody can answer a question during the run
  interactive?: boolean
  // false when the host forbids commits, pushes & branch changes
  allowGitMutations?: boolean
  // share one runner between the task tool and post-edit verification
  readOnlySubagentRunner?: SubagentRunner
  // preserve lazy MCP SDK loading while allowing manager test doubles
  mcpManagerFactory?: AgentMcpManagerFactory
}

// opaque receipt that joins an admitted turn to its run
export interface AcceptedTurn
{
  readonly id: symbol
  readonly input: TurnInput
}
