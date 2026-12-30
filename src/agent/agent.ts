// src/agent/agent.ts
// conversation loop and tool dispatch

import { createInferenceClient } from '../providers/router.js'
import { SessionCostTracker, SessionInferenceClient } from './session-cost.js'
import type { SessionCostSnapshot } from '../types/session-cost.js'
import type { AgentInferenceClient } from './inference-client.js'
import {
  makeReliabilityStats,
  type HostedEffort,
  type Model,
  type ModelInfo,
  type ModelRequestMessage,
  type OllamaMessage,
  type OllamaToolCall,
  type ProviderState,
  type ReliabilityStats,
  type ThinkingMode,
} from '../types/inference.js'
import { PromptOverflowError } from '../types/inference.js'
import { allTools, builtInCatalog, subagentTools } from '../tools/registry.js'
import { ToolCatalog } from '../tools/catalog.js'
import { createSkillTool } from '../tools/skill.js'
import type { Tool, ToolCallPresentation } from '../tools/tool.js'
import { EMPTY_SKILL_INDEX, type SkillIndex } from '../skills/types.js'
import { type SubagentResult, type SubagentRunner } from '../tools/subagent.js'
import { DEFAULT_OLLAMA_HOST } from '../ollama/host.js'
import { isMissingShowRoute } from '../ollama/client.js'
import { matchesModelName } from '../ollama/model-name.js'
import { resolveRetrievalConfig } from '../retrieval/config.js'
import {
  buildSystemPrompt,
  personalInstructionsNotice,
  supplementalBudgetForWindow,
} from './request/system-prompt.js'
import {
  captureProjectContext,
  projectContextBudgetForWindow,
  type ProjectContextSnapshot,
} from './request/project-context.js'
import { setCwd, getCwd } from '../cwd.js'
import { pluralize } from '../utils/pluralize.js'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  resolvePermissions,
  type ToolPermissions,
} from '../config/permissions.js'
import {
  estimateMessageTokens,
  type CompactionResult,
} from './state/compaction.js'
import {
  ConversationState,
  type ConversationMessageAnchor,
} from './state/conversation.js'
import {
  MAX_REQUEST_PROMPT_TOKENS,
  MIN_NUM_CTX,
  resolveContextConfig,
  resolvePinnedContextWindow,
} from '../config/context.js'
import {
  formatControlOverflowMessage,
  unsizedPromptLimit,
  describeContextCap,
} from '../config/model-controls.js'
import { hostedEffortChoices } from '../providers/config.js'
import type { ContextProfile } from '../config/calibration.js'
import { resolveMemoryBudget } from '../config/memory-budget.js'

/**
 * Signals a client-facing model control or context-capacity refusal.
 */
export class ModelConfigurationError extends Error
{
  constructor(message: string)
  {
    super(message)
    this.name = 'ModelConfigurationError'
  }
}

export type { CompactionResult } from './state/compaction.js'
export type { AgentInferenceClient } from './inference-client.js'
export type { RequestBudgetBreakdown } from './request/budget.js'
export type { TurnInput } from './request/turn-context.js'
export type {
  AcceptedTurn,
  AgentEvents,
  AgentMcpManager,
  AgentMcpManagerFactory,
  AgentOptions,
  AgentRunOutcome,
  TokenUsage,
} from './contracts.js'
import { toError } from '../utils/errors.js'
import { raceAbort } from '../utils/abort.js'
import {
  CHARS_PER_TOKEN,
  MAX_LOCAL_TOOL_OUTPUT_CHARS,
  MAX_TOOL_OUTPUT_CHARS,
} from '../utils/limits.js'
import {
  parseToolCallsFromContent,
  stripTrailingToolCallsFromContent,
  stallNudgeMessage,
  MAX_STALL_NUDGES,
  looksLikeAttemptedToolCall,
  REPROMPT_MESSAGE,
  MAX_REPROMPTS,
  looksLikeUnfinishedAction,
  ACTION_NUDGE_MESSAGE,
} from './loop/response-repair.js'
import { CutReply, type ReplyText } from './loop/cut-reply.js'
import { DoomLoopDetector, describeDoomLoop } from './loop/doom-loop.js'
import {
  buildVerifyPrompt,
  buildVerifyReprompt,
  netFileDiffs,
  parseVerifyVerdict,
  MAX_VERIFY_REPROMPTS,
  type EditDiff,
  type VerificationResult,
} from './loop/edit-verification.js'
import {
  cloneUndoTodoChange,
  MAX_UNDO_TURNS,
  type UndoFileChange,
  type UndoResult,
  type UndoTodoChange,
  type UndoTurn,
} from '../types/undo.js'
import {
  cloneTodoItems,
  type TodoItem,
  type TodoListener,
  type TodoState,
} from '../types/todo.js'
import { ReplayCoordinator } from './effects/replay.js'
import {
  CompactionCoordinator,
  type CompactionCallbacks,
  type CompactionRuntime,
} from './loop/compactor.js'
import {
  FileNoticePlacement,
  RequestPlanner,
  type PlacedFileNotice,
  type PreparedModelRequest,
  type SystemPromptPlan,
} from './loop/request-planner.js'
import {
  ToolRoundExecutor,
  type ToolResultRoundAllowance,
} from './loop/tool-round.js'
import { McpToolScope } from './mcp-scope.js'
import { resolveVerifyConfig } from '../config/verify.js'
import { resolveToolsConfig, type ToolsConfig } from '../config/tools.js'
import { parseModelRef } from '../providers/model-ref.js'
import {
  appendAttachmentContext,
  attachmentReportFromMaterialization,
} from './request/attachments.js'
import {
  TurnContextAssembler,
  type CapturedTurn,
  type GatheredFileNotice,
  type TurnInput,
} from './request/turn-context.js'
import { TypeScriptCodeIntel } from '../lsp/client.js'
import type { CodeIntelService } from '../lsp/contracts.js'
import { AgentTodoState } from './state/todos.js'
import {
  summarizeMcpNotices,
  type McpMode,
  type McpStatus,
} from '../mcp/types.js'
import {
  assertRequestBudget,
  calibratePromptScale,
  cutByContextWindow,
  namePromptCap,
  observedPromptScale,
  promptAteReserve,
  replyTokenLimit,
  requestBudgetOverflowCode,
  RequestBudgetError,
  effectiveWindow,
  effectiveProfiles,
  type RequestBudgetBreakdown,
} from './request/budget.js'
import {
  estimateModelRequestMessageDeltaTokens,
  estimateModelRequestMessagesTokens,
  toModelRequestMessage,
} from './request/projection.js'
import {
  INTERRUPTED_REPLY_PLACEHOLDER,
  type AcceptedTurn,
  type AgentEvents,
  type AgentOptions,
  type AgentRunOutcome,
  type ContextCap,
  type SamplingOverrides,
  type TokenUsage,
} from './contracts.js'

// how far past the window a prompt refused w/o a count is taken to be
const UNCOUNTED_OVERFLOW_MARGIN = 1.1

// a second refusal w/o a count means the first guess was far off
const REPEATED_REFUSAL_FACTOR = 1.5

// without a count each refusal only raises the guess, so a few are answered
const MAX_UNCOUNTED_REFUSALS = 3

// cap tool-call rounds for research subagents
const SUBAGENT_MAX_ITERATIONS = 24

// git tools that change the repository; local models reach them through bash
// unless tools.localGitWrite opts back in
const LOCAL_GIT_WRITE_TOOLS: ReadonlySet<string> = new Set([
  'git_add',
  'git_commit',
  'git_switch',
  'git_push',
])

// any of these at the cwd root marks a project the TypeScript server can serve
const TS_PROJECT_MARKERS = ['tsconfig.json', 'jsconfig.json', 'package.json']

const EMPTY_TOKEN_USAGE = {
  timedPromptTokens: 0,
  timedCompletionTokens: 0,
  promptTokens: 0,
  completionTokens: 0,
  promptEvalDurationNs: 0,
  evalDurationNs: 0,
  cachedPromptTokens: 0,
  droppedThinkingBlocks: 0,
}

function mergeReliabilityStats(
  base: ReliabilityStats | undefined,
  add: ReliabilityStats
): ReliabilityStats
{
  const merged = makeReliabilityStats()
  for (const key of Object.keys(merged) as (keyof ReliabilityStats)[])
  {
    merged[key] = (base?.[key] ?? 0) + add[key]
  }
  return merged
}

interface TodoChangeTracker
{
  before: TodoItem[] | null
  after: TodoItem[] | null
}

// merge streamed tool-call chunks into a stable ordered list
function mergeToolCalls(
  existing: OllamaToolCall[],
  incoming: OllamaToolCall[]
): OllamaToolCall[]
{
  const merged = [...existing]

  for (const call of incoming)
  {
    const index = call.function.index

    if (typeof index === 'number')
    {
      const existingIndex = merged.findIndex(
        (candidate) => candidate.function.index === index
      )

      if (existingIndex === -1)
      {
        merged.push(call)
      }
      else
      {
        merged[existingIndex] = call
      }

      continue
    }

    merged.push(call)
  }

  return merged.sort((a, b) =>
  {
    const left = a.function.index
    const right = b.function.index

    if (typeof left === 'number' && typeof right === 'number')
    {
      return left - right
    }
    if (typeof left === 'number') return -1
    if (typeof right === 'number') return 1
    return 0
  })
}

function finalizedTodoChange(
  change: TodoChangeTracker
): UndoTodoChange | undefined
{
  if (!change.before || !change.after) return undefined
  return cloneUndoTodoChange({ before: change.before, after: change.after })
}

// collect a subagent's findings in order while leaving out reprompted broken
// calls & trailing text tool calls, keeping prose written beside a call
function collectSubagentText(
  messages: readonly OllamaMessage[],
  toolNames: readonly string[],
  localModel: boolean,
  deniedNames: readonly string[]
): string
{
  let out = ''
  const append = (chunk: string) =>
  {
    if (!chunk) return
    if (out && !/\s$/.test(out) && !/^\s/.test(chunk)) out += '\n'
    out += chunk
  }
  for (let i = 0; i < messages.length; i++)
  {
    const message = messages[i]!
    if (message.role !== 'assistant') continue
    if (
      messages[i + 1]?.role === 'user' &&
      messages[i + 1]?.content === REPROMPT_MESSAGE
    )
    {
      continue
    }
    if (message.content === INTERRUPTED_REPLY_PLACEHOLDER) continue
    const content =
      localModel && message.tool_calls?.length
        ? stripTrailingToolCallsFromContent(
            message.content,
            toolNames,
            deniedNames
          )
        : message.content
    append(content)
  }
  return out.trim()
}

interface ActiveAcceptedTurn
{
  handle: AcceptedTurn
  anchor: ConversationMessageAnchor
  running: boolean
}

// * Conversation agent with tool dispatch
export class Agent
{
  private client: AgentInferenceClient
  private readonly sessionCosts: SessionCostTracker
  private state!: ConversationState
  private model: string
  private baseUrl?: string
  private cwd: string
  private permissions: ToolPermissions
  private readonly thinkingLocked: boolean
  private thinkingOverride?: ThinkingMode
  private effectiveProfile?: ContextProfile
  private contextProfile?: ContextProfile
  private thinkingChoices: readonly string[] = []
  private profileChoices: readonly ContextProfile[] = []
  private nativeWindow?: number
  private effortLevels?: readonly HostedEffort[]
  // session override for the configured hosted effort; local models ignore it
  private effort?: HostedEffort
  // keep the instance toolset and Ollama schema separate for restricted subagents
  private readonly baseTools: readonly Tool[]
  private readonly toolsConfig: ToolsConfig
  // set once /api/tags is known to lack the embedding model search_code needs
  private embeddingModelMissing = false
  // derive lookup, schemas, names, and token cost from one immutable profile
  private toolCatalog: ToolCatalog
  private maxIterations?: number
  // hosted output cap from model metadata; undefined means a local model
  private hostedOutputTokens?: number
  // decides how a cut reply is continued; undefined asks w/ an instruction
  private renderer?: string
  // pinned seed/temperature for repeatable local runs; hosted transports ignore it
  private sampling?: SamplingOverrides
  // observed over estimated prompt tokens on the current local model
  private promptScale = 1
  // lowest ratio seen on it, the fallback when one dense prompt locks a turn out
  private lowestPromptScale?: number
  // set when something other than the model limit set the pinned window
  private contextCap?: Omit<ContextCap, 'window'>
  // share one in-flight context-window resolution and clear it after settlement
  private contextWindowPromise?: Promise<number>
  // accepted model choices, so a lookup that began before one cannot undo it
  private modelChoices = 0
  private contextResolutionAbort?: AbortController
  private tokenUsage = { ...EMPTY_TOKEN_USAGE }
  // pinned window sent as options.num_ctx, held constant so Ollama does not
  // reload the runner per session; 0 until resolved
  private contextWindowSize = 0
  // root listing frozen per session so a new top-level entry never rewrites
  // the leading system message; a model switch or /clear refreshes it
  private rootSummary?: string
  // base system prompt matching index 0 w/o project context, for zero-IO idle measurement
  private baseSystemContent!: string
  // keeps an outstanding file-change notice where it first went out
  private readonly fileNotices = new FileNoticePlacement()
  private lastRequestBudget?: RequestBudgetBreakdown
  // last request plan accepted before inference, separate from rejected plans
  private lastAcceptedRequestBudget?: RequestBudgetBreakdown
  private reliabilityStats: ReliabilityStats = makeReliabilityStats()
  private telemetryStatsByModel = new Map<string, ReliabilityStats>()
  private producedModels = new Set<string>()
  private readonly todoState: TodoState
  private readonly turnContext: TurnContextAssembler
  private readonly customGitContext: boolean
  private readonly replay: ReplayCoordinator
  private readonly compactor: CompactionCoordinator
  // local prompt cap from config, or lifted by a measured window once resolved
  private maxPromptTokens?: number
  private readonly contextCwd: string
  private requestPlanner: RequestPlanner
  private readonly toolRounds: ToolRoundExecutor
  private acceptedTurn?: ActiveAcceptedTurn
  // the running turn's undo record so far, for a save in the middle of it
  private activeTurnUndo?: () => UndoTurn | null
  // self-check edits after a clean completion (warn-only); off by default
  private verifyEdits: boolean
  // set while the setting came from the project file, which a cloned repo
  // controls, so it must not add paid self-check requests on a hosted model
  private verifyEditsFromProject: boolean
  private subagentRunner: SubagentRunner
  private codeIntel: CodeIntelService
  private ownsCodeIntel: boolean
  private readonly lifecycleAbort = new AbortController()
  // a subagent's messages as stored, since compaction may replace them later
  private transcript?: OllamaMessage[]
  private readonly mcpScope: McpToolScope
  // the MCP notices already reported, so each set is told once
  private lastMcpNotices = ''
  private lastInstructionNotice: string | null = null
  private readonly skills: SkillIndex
  private readonly userInstructions: NonNullable<
    AgentOptions['userInstructions']
  >
  private readonly projectContext: boolean
  private readonly promptMode: Pick<
    AgentOptions,
    'interactive' | 'allowGitMutations'
  >
  private readonly activeRuns = new Set<Promise<AgentRunOutcome>>()
  private disposePromise?: Promise<void>

  constructor(
    model: string,
    baseUrl?: string,
    cwd?: string,
    options: AgentOptions = {}
  )
  {
    this.model = model
    this.baseUrl = baseUrl
    this.cwd = resolve(cwd ?? getCwd())
    this.contextCwd = resolve(options.contextCwd ?? this.cwd)
    this.maxPromptTokens =
      options.maxPromptTokens ??
      resolveContextConfig(this.contextCwd).maxPromptTokens
    this.thinkingLocked = options.think === false
    if (typeof options.think === 'string') this.thinkingOverride = options.think
    this.requestPlanner = new RequestPlanner(
      this.maxPromptTokens,
      this.thinkMode !== false
    )
    const transport = options.inferenceClient ?? createInferenceClient(baseUrl)
    this.sessionCosts =
      transport instanceof SessionInferenceClient
        ? transport.costs
        : new SessionCostTracker(
            options.sessionCost,
            options.historicalUsageUnknown
          )
    this.client =
      transport instanceof SessionInferenceClient
        ? transport
        : new SessionInferenceClient(transport, this.sessionCosts)
    this.effort = options.effort
    this.sampling = options.sampling
    this.skills = options.skills ?? EMPTY_SKILL_INDEX
    this.userInstructions = options.userInstructions ?? ''
    this.projectContext = options.projectContext ?? true
    this.promptMode = {
      interactive: options.interactive,
      allowGitMutations: options.allowGitMutations,
    }
    this.toolsConfig = options.toolsConfig ?? resolveToolsConfig(this.cwd)
    // bind skill to this Agent's index; with nothing installed it is omitted
    // rather than advertised as a tool that can only fail
    // code_intel only works against a TypeScript/JavaScript project, so its
    // schema and prompt rule are dead weight anywhere else
    const typeScriptProject = TS_PROJECT_MARKERS.some((marker) =>
      existsSync(resolve(this.cwd, marker))
    )
    this.baseTools = (options.tools ?? allTools)
      .filter((tool) => !this.toolsConfig.disabled.includes(tool.name))
      .filter((tool) => tool.name !== 'skill' || this.skills.size > 0)
      .filter((tool) => tool.name !== 'code_intel' || typeScriptProject)
      .map((tool) =>
        tool.name === 'skill' ? createSkillTool(this.skills) : tool
      )
    this.permissions = options.permissions ?? resolvePermissions(this.cwd)
    this.toolCatalog = this.createToolCatalog()
    this.maxIterations = options.maxIterations
    this.verifyEditsFromProject = options.verifyEdits === undefined
    this.verifyEdits =
      options.verifyEdits ?? resolveVerifyConfig(this.cwd).enabled
    this.codeIntel = options.codeIntel ?? new TypeScriptCodeIntel(this.cwd)
    this.ownsCodeIntel = options.codeIntel === undefined
    this.todoState = options.todoState ?? new AgentTodoState()
    this.customGitContext = options.turnContext?.buildGitContext !== undefined
    this.turnContext = new TurnContextAssembler(
      this.cwd,
      options.turnContext,
      options.trackFileChanges
    )

    // keep the interactive default in sync with explicitly selected sessions
    if (cwd) setCwd(this.cwd)

    // defer manager construction so no-MCP sessions do not load the SDK graph
    this.mcpScope = new McpToolScope({
      mode: options.mcpMode ?? 'off',
      config: options.mcpConfig,
      permissions: this.permissions,
      // reserve original trusted names even when the active profile omits them
      baseTools: options.tools ?? allTools,
      managerFactory: options.mcpManagerFactory,
      lifecycleSignal: this.lifecycleAbort.signal,
    })

    // inherit a parent's pinned context window so shared-model subagents preserve the KV cache
    if (options.numCtx && options.numCtx > 0)
    {
      this.contextWindowSize = options.numCtx
      this.hostedOutputTokens = options.hostedOutputTokens
      this.renderer = options.renderer
      this.requestPlanner.setHostedOutputTokens(this.hostedOutputTokens)
    }

    const initialSystem = this.buildSystemPair(
      model,
      this.projectContextBudget(this.contextWindowSize),
      this.toolCatalog
    )
    this.baseSystemContent = initialSystem.baseContent
    this.state = new ConversationState(initialSystem.content)
    this.replay = new ReplayCoordinator(this.state, this.todoState, this.cwd)
    this.compactor = new CompactionCoordinator(
      this.state,
      this.client,
      undefined,
      {
        onSummaryUsage: (usage) =>
        {
          this.addUsage(usage)
          if (usage.hosted && usage.succeeded && usage.model === this.model)
            this.calibratePrompt(
              { ...usage, promptTokens: usage.estimatedPromptTokens },
              usage.promptTokens
            )
        },
      }
    )
    if (options.numCtx && options.numCtx > 0)
    {
      this.compactor.setPromptLimit(this.promptLimitFor(options.numCtx))
    }

    this.subagentRunner =
      options.readOnlySubagentRunner ??
      ((prompt, signal, gitContext) =>
        this.runReadOnlySubagent(prompt, signal, gitContext))
    this.toolRounds = new ToolRoundExecutor({
      interactive: options.interactive,
      cwd: this.cwd,
      ollamaHost: this.baseUrl ?? DEFAULT_OLLAMA_HOST,
      permissions: this.permissions,
      subagentRunner: this.subagentRunner,
      codeIntel: this.codeIntel,
      todoState: this.todoState,
      observeFile: (path, content, refresh) =>
        this.turnContext.observeFile(path, content, refresh),
      observeLines: (shown) => this.turnContext.observeFileLines(shown),
      matchesSeen: (path, content) =>
        this.turnContext.matchesSeenFile(path, content),
      forgetFile: (path) => this.turnContext.forgetFile(path),
    })

    // keep client model tracking in sync with model-specific chat requests
    this.client.startKeepAlive(model)
  }

  // create one read-only child with borrowed integration resources; it gets a
  // bare prompt (no project file, skills, or standing instructions) because
  // each delegation pays its own cold prefill
  private createReadOnlySubagent(gitContext: boolean): Agent
  {
    const child = new Agent(this.model, this.baseUrl, this.cwd, {
      inferenceClient: this.client,
      // the parent's policy decides, not a config file edited since it started
      permissions: this.permissions,
      toolsConfig: this.toolsConfig,
      think: this.thinkMode,
      effort: this.effort,
      // the child inherits the pinned window, so it never probes for itself
      tools: this.embeddingModelMissing
        ? subagentTools.filter((tool) => tool.name !== 'search_code')
        : subagentTools,
      maxIterations: SUBAGENT_MAX_ITERATIONS,
      numCtx: this.contextWindowSize,
      maxPromptTokens: this.maxPromptTokens ?? MAX_REQUEST_PROMPT_TOKENS,
      hostedOutputTokens: this.hostedOutputTokens,
      renderer: this.renderer,
      verifyEdits: false,
      codeIntel: this.codeIntel,
      mcpMode: 'off',
      projectContext: false,
      interactive: false,
      turnContext: gitContext
        ? undefined
        : { buildGitContext: async () => null },
    })
    // the parent already validated the level against this model's metadata
    child.thinkingChoices = this.thinkingChoices
    return child
  }

  // size injected project files for a window, or skip them for a bare prompt
  private projectContextBudget(contextWindow: number): number
  {
    return this.projectContext
      ? projectContextBudgetForWindow(contextWindow)
      : 0
  }

  // run a bounded read-only subagent and close its local scope
  private async runReadOnlySubagent(
    prompt: string,
    signal?: AbortSignal,
    gitContext = true
  ): Promise<SubagentResult>
  {
    const sub = this.createReadOnlySubagent(gitContext)
    const transcript: OllamaMessage[] = []
    sub.transcript = transcript

    let error: string | undefined
    try
    {
      const outcome = await sub.run(
        prompt,
        {
          onToken: () =>
          {},
          onToolCall: () =>
          {},
          onToolResult: () =>
          {},
          // deny unexpected subagent tools instead of opening an approval prompt
          onToolApproval: async () => false,
          onDone: () =>
          {},
          onDoomLoop: async () => false,
          onError: (err) =>
          {
            error = err.message
          },
        },
        signal
      )
      if (outcome.status === 'iteration_limit')
      {
        error = `stopped at the ${SUBAGENT_MAX_ITERATIONS}-round limit; findings may be incomplete`
      }
      else if (outcome.status === 'doom_loop_stopped')
      {
        error =
          'stopped after repeating the same call; findings may be incomplete'
      }
      else if (outcome.status === 'failed')
      {
        error ??= outcome.error.message
      }

      return {
        text: collectSubagentText(
          transcript,
          sub.toolCatalog.names,
          !sub.isHostedModel(),
          sub.toolCatalog.deniedNames
        ),
        error,
        aborted:
          signal?.aborted === true ||
          outcome.status === 'cancelled' ||
          outcome.status === 'stopped',
      }
    }
    finally
    {
      this.addUsage(sub.getTokenUsage())
      this.reliabilityStats = mergeReliabilityStats(
        this.reliabilityStats,
        sub.getReliabilityStats()
      )
      await sub.dispose()
    }
  }

  // review edits with a fresh read-only subagent and return a warn-only verdict;
  // a self-check that errors reports unknown so the user sees it did not run
  private async runEditVerification(
    request: string,
    edits: readonly EditDiff[],
    signal?: AbortSignal
  ): Promise<VerificationResult | null>
  {
    const diffs = await netFileDiffs(edits, this.cwd)
    // edits that cancel out leave nothing to review
    if (diffs.length === 0) return null
    // the subagent inherits this window, so size the diffs to its prompt limit
    const subagentPromptLimit = this.promptLimitFor(this.effectiveContextWindow)
    const result = await this.subagentRunner(
      buildVerifyPrompt(request, diffs, subagentPromptLimit),
      signal,
      false
    )

    if (result.aborted) return null
    if (result.error)
    {
      return {
        status: 'unknown',
        errored: true,
        reason: `self-check failed: ${result.error.split('\n')[0]!.slice(0, 200)}`,
        editCount: edits.length,
      }
    }
    return parseVerifyVerdict(result.text, edits.length)
  }

  // a failed round still commits when every call has a result, so history
  // records the file changes its completed calls made; a commit that cannot
  // be measured or fit is skipped so the executor's own error surfaces.
  // true when the round was stored
  private commitFailedToolRound(
    assistantMessage: OllamaMessage,
    toolResults: OllamaMessage[],
    projectRound: () => RequestBudgetBreakdown
  ): boolean
  {
    if (
      toolResults.length === 0 ||
      toolResults.length !== assistantMessage.tool_calls?.length
    )
    {
      return false
    }
    try
    {
      if (projectRound().fits)
      {
        this.pushMessages([assistantMessage, ...toolResults])
        return true
      }
    }
    catch
    {
      // keep the failure the executor reported
    }
    return false
  }

  // abort active work and close Agent-local resources without evicting host models
  dispose(): Promise<void>
  {
    if (!this.disposePromise)
    {
      // abort pending bootstrap before joining cleanup
      this.lifecycleAbort.abort()
      this.turnContext.dispose()
      this.contextResolutionAbort?.abort()
      this.disposePromise = this.disposeInternal()
    }
    return this.disposePromise
  }

  private async disposeInternal(): Promise<void>
  {
    await Promise.allSettled([
      ...this.activeRuns,
      ...(this.contextWindowPromise ? [this.contextWindowPromise] : []),
    ])

    try
    {
      await this.mcpScope.dispose()
    }
    finally
    {
      if (this.ownsCodeIntel) await this.codeIntel.dispose()
    }
  }

  getMcpStatus(): McpStatus
  {
    return this.mcpScope.getStatus()
  }

  getSkills(): SkillIndex
  {
    return this.skills
  }

  // instruction files that were cut or not loaded & why, for the TUI & /status;
  // the prompt never carries these
  getProjectContextNotices(): readonly string[]
  {
    const { notices } = captureProjectContext(this.cwd, {
      maxTotalChars: this.projectContextBudget(this.contextWindowSize),
    })
    const personal = this.personalNotice()
    return personal ? [...notices, personal] : notices
  }

  private personalNotice(): string | null
  {
    return personalInstructionsNotice({
      userInstructions: this.userInstructions,
      model: this.model,
      skills: this.toolCatalog.has('skill') ? this.skills : undefined,
      supplementalBudget: supplementalBudgetForWindow(
        this.effectiveContextWindow
      ),
    })
  }

  private dynamicToolTokenBudget(): number
  {
    const promptLimit = this.promptLimitFor(this.effectiveContextWindow)
    const totalToolBudget = Math.floor(promptLimit * 0.5)
    return Math.max(
      totalToolBudget - this.toolCatalog.trustedDefinitionTokens,
      0
    )
  }

  getMcpMode(): McpMode
  {
    return this.mcpScope.getMode()
  }

  setMcpMode(mode: McpMode, signal?: AbortSignal): Promise<void>
  {
    // create a fresh mode-specific manager lazily at the next run bootstrap
    this.lastMcpNotices = ''
    return this.mcpScope.transitionMode(mode, () => this.refreshTools(), signal)
  }

  // restore previous messages while keeping the system prompt at index 0
  restoreMessages(savedMessages: OllamaMessage[]): void
  {
    this.assertNoAcceptedTurn('restore messages')
    this.turnContext.clearFileObservations()
    this.fileNotices.clear()
    this.lastAcceptedRequestBudget = undefined
    this.state.restoreMessages(savedMessages)
  }

  // restore durable session metrics before admitting another turn
  restoreSuccessfulCompactionMetrics(metrics: {
    successfulCount?: number
    lastCompactedAt?: string
  }): void
  {
    this.lifecycleAbort.signal.throwIfAborted()
    this.assertNoAcceptedTurn('restore compaction metrics')
    this.state.restoreSuccessfulCompactionMetrics(metrics)
  }

  // native session watchers publish hints without mutating stored history
  notifyFileChanges(paths: readonly string[] | null): void
  {
    this.turnContext.invalidateFiles(paths)
  }

  getMessages(): OllamaMessage[]
  {
    return this.state.getMessages()
  }

  getTodos(): TodoItem[]
  {
    return this.todoState.snapshot()
  }

  clearTodos(): void
  {
    this.todoState.clear()
  }

  subscribeTodos(listener: TodoListener): () => void
  {
    return this.todoState.subscribe(listener)
  }

  // restore undo records already validated by the session parser
  restoreUndoStack(
    undoStack: UndoTurn[] = [],
    redoStack: UndoTurn[] = []
  ): void
  {
    this.assertNoAcceptedTurn('restore undo history')
    this.turnContext.clearFileUndoHistory()
    this.state.restoreUndoStack(undoStack, redoStack)
  }

  getUndoStack(): UndoTurn[]
  {
    return this.state.getUndoStack()
  }

  getRedoStack(): UndoTurn[]
  {
    return this.state.getRedoStack()
  }

  // label a saved call the way a live one is, for rebuilt transcripts; another
  // model may have made it w/ a built-in tool this one is not offered
  presentToolCall(
    name: string,
    args: Record<string, unknown>
  ): ToolCallPresentation | undefined
  {
    return (
      this.toolCatalog.presentationFor(name, args) ??
      builtInCatalog.presentationFor(name, args)
    )
  }

  // serialize both stacks through one clone boundary. during a turn, add its
  // finished rounds as finalizeActiveTurn would, so their edits can be undone
  exportUndoStateForPersistence(): { undo: UndoTurn[]; redo: UndoTurn[] }
  {
    const settled = this.state.exportUndoState()
    const active = this.activeTurnUndo?.()
    return active
      ? { undo: [...settled.undo, active].slice(-MAX_UNDO_TURNS), redo: [] }
      : settled
  }

  // the record finalizeActiveTurn would store now, or null when it would not
  private previewTurnUndo(
    anchor: ConversationMessageAnchor,
    fileChanges: readonly UndoFileChange[],
    todoTracker: TodoChangeTracker
  ): UndoTurn | null
  {
    const startIndex = this.state.indexOf(anchor)
    if (startIndex < this.state.getFrozenPrefixLength()) return null
    const messages = this.state.getMessages().slice(startIndex)
    const todoChange = finalizedTodoChange(todoTracker)
    return {
      startIndex,
      endIndex: startIndex + messages.length,
      userMessage: messages[0]!.content,
      messages,
      changes: fileChanges.map((change) => ({ ...change })),
      ...(todoChange ? { todoChange } : {}),
    }
  }

  async undoLastTurn(signal?: AbortSignal): Promise<UndoResult>
  {
    if (this.acceptedTurn)
      return { ok: false, message: 'Cannot undo during an active turn' }
    const result = await this.replay.undoLastTurn(signal)
    if (result.ok)
    {
      this.lastAcceptedRequestBudget = undefined
      this.fileNotices.clear()
      this.turnContext.replayFileObservations('undo')
    }
    else if (
      this.state.getUndoStack().length === 0 &&
      this.state.getRedoStack().length === 0
    )
    {
      this.turnContext.clearFileUndoHistory()
    }
    return result
  }

  async redoLastTurn(signal?: AbortSignal): Promise<UndoResult>
  {
    if (this.acceptedTurn)
      return { ok: false, message: 'Cannot redo during an active turn' }
    const result = await this.replay.redoLastTurn(signal)
    if (result.ok)
    {
      this.lastAcceptedRequestBudget = undefined
      this.fileNotices.clear()
      this.turnContext.replayFileObservations('redo')
    }
    else if (
      this.state.getUndoStack().length === 0 &&
      this.state.getRedoStack().length === 0
    )
    {
      this.turnContext.clearFileUndoHistory()
    }
    return result
  }

  // drop stored history from an earlier user turn onward;
  // refused while a turn is accepted or running so live state cannot orphan
  truncateToTurn(startIndex: number): number | null
  {
    if (this.acceptedTurn) return null
    const removed = this.state.truncateToTurn(startIndex)
    if (removed !== null)
    {
      this.lastAcceptedRequestBudget = undefined
      this.fileNotices.clear()
      this.turnContext.clearFileUndoHistory()
    }
    return removed
  }

  getModel(): string
  {
    return this.model
  }

  // takes effect on the next model request; undefined restores the config value
  setEffort(effort: HostedEffort | undefined): void
  {
    this.effort = effort
  }

  getCwd(): string
  {
    return this.cwd
  }

  hasProducedTurn(): boolean
  {
    return this.producedModels.size > 0
  }

  getReliabilityTelemetry(): Array<{
    model: string
    stats: ReliabilityStats
  }>
  {
    const byModel = new Map(this.telemetryStatsByModel)
    if (this.producedModels.has(this.model))
    {
      byModel.set(
        this.model,
        mergeReliabilityStats(byModel.get(this.model), this.reliabilityStats)
      )
    }

    return [...byModel.entries()].map(([model, stats]) => ({ model, stats }))
  }

  private foldCurrentReliability(model: string): void
  {
    if (!this.producedModels.has(model)) return
    this.telemetryStatsByModel.set(
      model,
      mergeReliabilityStats(
        this.telemetryStatsByModel.get(model),
        this.reliabilityStats
      )
    )
  }

  // switch models in place while preserving history and retiring model-local MCP state
  async switchModel(nextModel: string, signal?: AbortSignal): Promise<void>
  {
    signal?.throwIfAborted()
    this.lifecycleAbort.signal.throwIfAborted()
    if (nextModel === this.model) return
    this.contextResolutionAbort?.abort()
    await this.contextWindowPromise?.catch(() => undefined)
    signal?.throwIfAborted()
    this.lifecycleAbort.signal.throwIfAborted()

    // re-admit dynamic tools against the next model's context budget
    this.lastMcpNotices = ''
    await this.mcpScope.retireCurrent(() => this.refreshTools())
    signal?.throwIfAborted()
    this.lifecycleAbort.signal.throwIfAborted()

    // stage fallible derivations before the synchronous model commit; the
    // prompt is rebuilt anyway, so the root listing refreshes w/ it
    const catalog = this.createToolCatalog([], nextModel)
    const { maxPromptTokens } = resolveContextConfig(this.contextCwd)
    this.rootSummary = undefined
    this.fileNotices.clear()
    const nextSystem = this.buildSystemPair(
      nextModel,
      this.projectContextBudget(this.contextWindowSize),
      catalog
    )
    const previousModel = this.model
    this.foldCurrentReliability(previousModel)
    this.reliabilityStats = makeReliabilityStats()

    // reset context state because a different model uses a cold runner
    this.model = nextModel
    this.effectiveProfile = undefined
    this.effortLevels = undefined
    this.thinkingChoices = []
    this.profileChoices = []
    this.nativeWindow = undefined
    this.thinkingOverride = this.contextProfile = undefined
    this.maxPromptTokens = maxPromptTokens
    this.requestPlanner = new RequestPlanner(
      maxPromptTokens,
      this.thinkMode !== false
    )
    this.toolCatalog = catalog
    this.contextWindowSize = 0
    this.hostedOutputTokens = undefined
    this.renderer = undefined
    this.contextCap = undefined
    this.lastAcceptedRequestBudget = undefined
    this.setPromptScale(1)
    this.compactor.setPromptLimit(
      this.promptLimitFor(this.effectiveContextWindow)
    )
    this.lowestPromptScale = undefined

    // rebuild the system prompt with the new model name
    this.baseSystemContent = nextSystem.baseContent
    this.replaceSystemPrompt(nextSystem.content)

    // record the new model as the client's eviction target
    this.client.startKeepAlive(nextModel)
  }

  // reset conversation history to the system prompt and return the cleared count
  clearHistory(): number
  {
    this.assertNoAcceptedTurn('clear history')
    this.resetThinking()
    this.turnContext.clearFileObservations()
    // the next turn rewrites the whole prefix, so refresh the root listing
    this.rootSummary = undefined
    this.fileNotices.clear()
    this.lastAcceptedRequestBudget = undefined
    return this.state.clearHistory()
  }

  // force compaction and return before-and-after stats
  async forceCompact(signal?: AbortSignal): Promise<CompactionResult | null>
  {
    this.assertNoAcceptedTurn('compact')
    if (this.state.getMessageCount() < 4) return null

    // resolve the exact window before direct /compact so summary requests use the real budget
    await this.fetchContextWindow(signal)
    signal?.throwIfAborted()
    this.assertNoAcceptedTurn('compact')

    const result = await this.compactor
      .forceCompact(this.compactionRuntime(), signal)
      .catch((error: unknown) =>
      {
        if (error instanceof PromptOverflowError)
          error.message = namePromptCap(error.message, this.getContextCap())
        throw error
      })
    if (result)
    {
      this.lastAcceptedRequestBudget = undefined
      this.fileNotices.clear()
      this.turnContext.clearFileUndoHistory()
    }
    return result
  }

  // force compaction and return a typed outcome distinguishing replacement,
  // no-change, cancellation, concurrent drift, and failure
  async forceCompactOutcome(
    signal?: AbortSignal
  ): Promise<
    | { status: 'replaced'; result: CompactionResult; rollback: () => boolean }
    | { status: 'unchanged' }
    | { status: 'cancelled' }
    | { status: 'stale'; error: string }
    | { status: 'failed'; error: string }
  >
  {
    if (signal?.aborted || this.lifecycleAbort.signal.aborted)
    {
      return { status: 'cancelled' }
    }
    if (this.acceptedTurn)
    {
      return { status: 'failed', error: 'Cannot compact during an active turn' }
    }
    if (this.state.getMessageCount() < 4)
    {
      return { status: 'unchanged' }
    }

    const startModel = this.model
    try
    {
      await this.fetchContextWindow(signal)
    }
    catch (error)
    {
      if (signal?.aborted || this.lifecycleAbort.signal.aborted)
      {
        return { status: 'cancelled' }
      }
      return { status: 'failed', error: toError(error).message }
    }

    if (signal?.aborted || this.lifecycleAbort.signal.aborted)
    {
      return { status: 'cancelled' }
    }
    if (this.acceptedTurn || this.model !== startModel)
    {
      return {
        status: 'stale',
        error: 'The conversation changed during compaction',
      }
    }

    const compactSignal = signal
      ? AbortSignal.any([signal, this.lifecycleAbort.signal])
      : this.lifecycleAbort.signal
    const rollbackState = this.state.guardManualSummary()
    const rollbackFileUndo = this.turnContext.guardFileUndoHistory()
    const outcome = await this.compactor.forceCompactOutcome(
      this.compactionRuntime(),
      compactSignal
    )
    if (outcome.status === 'replaced')
    {
      this.lastAcceptedRequestBudget = undefined
      this.fileNotices.clear()
      this.turnContext.clearFileUndoHistory()
      return {
        ...outcome,
        rollback: () =>
        {
          if (!rollbackState()) return false
          rollbackFileUndo()
          return true
        },
      }
    }
    return outcome
  }

  getEstimatedTokens(): number
  {
    return this.compactor.estimateContextTokens(
      this.toolCatalog.definitionTokens
    )
  }

  // current prompt ceiling under this Agent's window, caps, and prompt scale
  getPromptLimit(): number
  {
    if (this.contextWindowSize <= 0) return 0
    return this.promptLimitFor(this.contextWindowSize)
  }

  private cloneBudget(
    budget: RequestBudgetBreakdown | undefined
  ): RequestBudgetBreakdown | undefined
  {
    if (!budget) return undefined
    return {
      ...budget,
      categories: { ...budget.categories },
    }
  }

  // measure the next idle request against the resolved context window using
  // cached system prompt, tool catalog, and projected history w/o I/O
  getIdleBudget(): RequestBudgetBreakdown | undefined
  {
    if (this.contextWindowSize <= 0) return undefined
    return this.measureIdle(
      this.requestPlanner,
      this.contextWindowSize,
      this.toolCatalog
    )
  }

  private measureIdle(
    planner: RequestPlanner,
    contextWindow: number,
    catalog: ToolCatalog,
    system?: { content: string; baseContent: string }
  ): RequestBudgetBreakdown
  {
    const messages = this.state.getMessages().map(toModelRequestMessage)
    if (system) messages[0] = { role: 'system', content: system.content }
    const activeIndex = messages.length
    messages.push({ role: 'user', content: '' })
    return planner.measureRequest({
      contextWindow,
      messages,
      activeIndex,
      cleanActiveContent: '',
      baseSystemContent: system?.baseContent ?? this.baseSystemContent,
      tools: catalog.ollamaTools,
      gitContext: null,
    })
  }

  // expose the exact last request plan without exposing mutable state
  getLastRequestBudget(): RequestBudgetBreakdown | undefined
  {
    return this.cloneBudget(this.lastRequestBudget)
  }

  // expose the last request plan accepted before inference, separate from
  // rejected attempts
  getLastAcceptedRequestBudget(): RequestBudgetBreakdown | undefined
  {
    return this.cloneBudget(this.lastAcceptedRequestBudget)
  }

  getMessageCount(): number
  {
    return Math.max(this.state.getMessageCount() - 1, 0)
  }

  getSessionCost(): SessionCostSnapshot
  {
    return this.sessionCosts.snapshot()
  }

  subscribeSessionCost(listener: () => void): () => void
  {
    return this.sessionCosts.subscribe(listener)
  }

  // optional title requests borrow the session-bound client, never the raw transport
  getSessionInferenceClient(): AgentInferenceClient
  {
    return this.client
  }

  // what set the pinned window, for /status; undefined while nothing narrows it
  // & no measurement applies
  getContextCap(): ContextCap | undefined
  {
    return this.contextCap
      ? { window: this.contextWindowSize, ...this.contextCap }
      : undefined
  }

  // keep throughput totals paired with the requests that reported timing
  private addUsage(usage: {
    promptTokens: number
    completionTokens: number
    cachedPromptTokens?: number
    droppedThinkingBlocks?: number
    promptEvalDurationNs?: number
    evalDurationNs?: number
    timedPromptTokens?: number
    timedCompletionTokens?: number
  }): void
  {
    const totals = this.tokenUsage
    totals.promptTokens += usage.promptTokens
    totals.completionTokens += usage.completionTokens
    totals.cachedPromptTokens += usage.cachedPromptTokens ?? 0
    totals.droppedThinkingBlocks += usage.droppedThinkingBlocks ?? 0
    if (
      usage.promptEvalDurationNs &&
      Number.isFinite(usage.promptEvalDurationNs) &&
      usage.promptEvalDurationNs > 0
    )
    {
      totals.promptEvalDurationNs += usage.promptEvalDurationNs
      totals.timedPromptTokens += usage.timedPromptTokens ?? usage.promptTokens
    }
    if (
      usage.evalDurationNs &&
      Number.isFinite(usage.evalDurationNs) &&
      usage.evalDurationNs > 0
    )
    {
      totals.evalDurationNs += usage.evalDurationNs
      totals.timedCompletionTokens +=
        usage.timedCompletionTokens ?? usage.completionTokens
    }
  }

  getTokenUsage(): typeof EMPTY_TOKEN_USAGE
  {
    return { ...this.tokenUsage }
  }

  resetTokenUsage(): void
  {
    this.tokenUsage = { ...EMPTY_TOKEN_USAGE }
  }

  resetSessionMetrics(): void
  {
    this.resetThinking()
    this.foldCurrentReliability(this.model)
    this.reliabilityStats = makeReliabilityStats()
    this.sessionCosts.reset()
    this.turnContext.clearFileObservations()
    this.fileNotices.clear()
    this.resetTokenUsage()
    this.state.resetCompactionMetrics()
  }

  private get thinkMode(): ThinkingMode
  {
    return this.thinkingOverride ?? !this.thinkingLocked
  }

  private resetThinking(): void
  {
    if (this.thinkingOverride === undefined) return
    const needsResize = this.thinkingOverride === false && !this.thinkingLocked
    this.thinkingOverride = undefined
    this.lastAcceptedRequestBudget = undefined
    if (!needsResize) return

    // the reserve can change which measured profiles fit. keep the requested
    // profile & let the next window lookup apply the usual fallback rules
    this.modelChoices++
    this.contextWindowSize = 0
    this.contextCap = undefined
    this.effectiveProfile = undefined
    this.profileChoices = []
    this.requestPlanner = new RequestPlanner(this.maxPromptTokens)
    this.requestPlanner.setPromptScale(this.promptScale)
    this.compactor.setPromptLimit(
      this.promptLimitFor(this.effectiveContextWindow)
    )
  }

  getCompactionCount(): number
  {
    return this.state.getCompactionMetrics().successfulCount
  }

  // expose the runtime post-edit self-check toggle as it applies to this model
  getVerifyEdits(): boolean
  {
    return this.verifyEditsActive()
  }

  // an explicit toggle is the user's choice, so it also applies to hosted models
  setVerifyEdits(enabled: boolean): void
  {
    this.verifyEdits = enabled
    this.verifyEditsFromProject = false
  }

  // a project-enabled self-check runs only on Ollama models
  private verifyEditsActive(): boolean
  {
    return (
      this.verifyEdits &&
      (!this.verifyEditsFromProject ||
        parseModelRef(this.model).provider === 'ollama')
    )
  }

  getLastCompactedAt(): string | null
  {
    return this.state.getCompactionMetrics().lastCompactedAt
  }

  getReliabilityStats(): ReliabilityStats
  {
    return { ...this.reliabilityStats }
  }

  // report the byte-stable system-and-summary prefix used by compaction
  // ! Coral bookkeeping only; SWA/MLX models still re-prefill the prompt
  getFrozenPrefix(): {
    messages: number
    summaryBlocks: number
    tokens: number
    contextWindow: number
  }
  {
    const prefix = this.state.getFrozenPrefix()
    const prefixLength = this.state.getFrozenPrefixLength()
    return {
      messages: prefixLength,
      summaryBlocks: Math.max(prefixLength - 1, 0),
      tokens: prefix.reduce(
        (total, message) => total + estimateMessageTokens(message),
        0
      ),
      contextWindow: this.contextWindowSize,
    }
  }

  // resolve and pin the Ollama context window once per session
  async fetchContextWindow(signal?: AbortSignal): Promise<number>
  {
    signal?.throwIfAborted()
    this.lifecycleAbort.signal.throwIfAborted()
    // hosted evals historically pass low/medium/high through think. xhigh
    // on a hosted model belongs to effort instead
    if (this.isHostedModel() && this.thinkMode === 'xhigh')
      throw new ModelConfigurationError(
        'Unsupported thinking value for this model'
      )
    if (this.contextWindowSize > 0 && !this.needsThinkingValidation())
      return this.contextWindowSize

    // share one request and clear the memo after failure so the next call retries
    if (!this.contextWindowPromise)
    {
      const controller = new AbortController()
      this.contextResolutionAbort = controller
      const resolutionSignal = AbortSignal.any([
        this.lifecycleAbort.signal,
        controller.signal,
      ])
      const pending = this.resolveContextWindow(resolutionSignal).finally(
        () =>
        {
          if (this.contextWindowPromise === pending)
          {
            this.contextWindowPromise = undefined
            this.contextResolutionAbort = undefined
          }
        }
      )
      this.contextWindowPromise = pending
    }

    const callerSignal = signal
      ? AbortSignal.any([signal, this.lifecycleAbort.signal])
      : this.lifecycleAbort.signal
    const window = await raceAbort(this.contextWindowPromise, callerSignal)
    // a reset can invalidate a newer choice while an older lookup is pending
    return window || this.fetchContextWindow(signal)
  }

  getModelControls()
  {
    return {
      ...(this.effortLevels && { effortLevels: this.effortLevels }),
      ...(this.thinkingLocked && { thinkingLocked: true as const }),
      thinking: this.thinkingOverride,
      contextProfile: this.contextProfile,
      ...(this.effectiveProfile
        ? { effectiveProfile: this.effectiveProfile }
        : {}),
      thinkingChoices: this.thinkingChoices,
      profileChoices: this.profileChoices,
      native: this.nativeWindow,
    }
  }

  private needsThinkingValidation(): boolean
  {
    return (
      typeof this.thinkMode === 'string' &&
      !this.isHostedModel() &&
      !this.thinkingChoices.includes(this.thinkMode)
    )
  }

  private validateThinking(
    value: ThinkingMode | undefined,
    choices: readonly string[]
  ): void
  {
    if (value !== undefined && !choices.includes(String(value)))
      throw new ModelConfigurationError(
        'Unsupported thinking value for this model'
      )
  }

  async configureModel(
    model: string,
    selection: {
      thinking?: ThinkingMode
      contextProfile?: ContextProfile
      inheritedContextProfile?: boolean
      canCompact?: boolean
      effort?: HostedEffort
    },
    signal: AbortSignal
  ): Promise<void>
  {
    this.assertNoAcceptedTurn('configure model')
    signal.throwIfAborted()
    this.lifecycleAbort.signal.throwIfAborted()
    if (this.thinkingLocked && selection.thinking)
      throw new ModelConfigurationError(
        'Thinking cannot be enabled because Coral was started with --no-think'
      )
    if (
      selection.thinking !== undefined &&
      parseModelRef(model).provider !== 'ollama'
    )
      throw new ModelConfigurationError(
        'Unsupported thinking value for this model'
      )
    if (
      model === this.model &&
      this.contextWindowSize > 0 &&
      selection.thinking === this.thinkingOverride &&
      selection.contextProfile === this.contextProfile &&
      selection.effort === undefined &&
      !this.needsThinkingValidation()
    )
      return
    await this.resolveContextWindow(signal, { model, ...selection })
  }

  private async resolveContextWindow(
    signal?: AbortSignal,
    change?: {
      model: string
      thinking?: ThinkingMode
      contextProfile?: ContextProfile
      inheritedContextProfile?: boolean
      canCompact?: boolean
      effort?: HostedEffort
    }
  ): Promise<number>
  {
    const original = this.model
    const choices = this.modelChoices
    const requestedModel = change?.model ?? original
    const changingModel = requestedModel !== original
    // a caller can pin numCtx without inheriting a parent's validated level
    if (!change && this.contextWindowSize > 0)
    {
      const info = await this.client.showModel(original, signal)
      signal?.throwIfAborted()
      if (this.model === original && this.modelChoices === choices)
      {
        const values = info.thinkingValues ?? []
        this.thinkingChoices = values
        this.validateThinking(this.thinkingOverride, values)
      }
      return this.contextWindowSize
    }
    let profile = change ? change.contextProfile : this.contextProfile
    let metadata: ModelInfo | undefined
    // keep the listing local sizing already fetches so search_code can be
    // gated on it w/o a second /api/tags request
    let listedModels: Model[] | undefined
    let lookupError: unknown
    let resolved = await resolvePinnedContextWindow(
      {
        model: requestedModel,
        contextProfile: profile,
        cwd: this.contextCwd,
        host: this.baseUrl,
        memory: resolveMemoryBudget(),
        showModel: async (model, requestSignal) =>
        {
          try
          {
            const info = await this.client.showModel(model, requestSignal)
            metadata = info
            return info
          }
          catch (err)
          {
            lookupError = err
            throw err
          }
        },
        listModels: async (requestSignal) =>
        {
          listedModels = await this.client.listModels(requestSignal, {
            localOnly: true,
          })
          return listedModels
        },
      },
      signal
    )

    signal?.throwIfAborted()
    if (this.model !== original) return this.contextWindowSize
    if (!change && this.modelChoices !== choices) return this.contextWindowSize
    // only a local lookup that worked but gave no length falls back
    if (
      !resolved &&
      (change ||
        parseModelRef(requestedModel).provider !== 'ollama' ||
        (lookupError !== undefined && !isMissingShowRoute(lookupError)))
    )
      throw lookupError instanceof Error
        ? lookupError
        : new Error(`Could not read the limits of ${requestedModel}`)

    const thinkingChoices: readonly string[] = metadata?.thinkingValues ?? []
    const override = change ? change.thinking : this.thinkingOverride
    // an invalid launch level should still let /think show the available choices
    if (!change) this.thinkingChoices = thinkingChoices
    if (parseModelRef(requestedModel).provider === 'ollama')
      this.validateThinking(override, thinkingChoices)
    const mode = override ?? !this.thinkingLocked
    const profileChoices: readonly ContextProfile[] = resolved
      ? effectiveProfiles(resolved, mode !== false).map(
          (entry) => entry.profile
        )
      : []
    if (
      change?.effort &&
      !hostedEffortChoices(
        requestedModel,
        metadata?.hosted?.effortLevels
      )?.levels.includes(change.effort)
    )
      throw new ModelConfigurationError(
        'Unsupported reasoning effort for this model'
      )
    const baselineLimit =
      !changingModel && change && resolved && !this.contextWindowSize
        ? unsizedPromptLimit(
            resolved,
            this.thinkMode !== false,
            this.promptScale,
            this.contextProfile
          )
        : this.promptLimitFor(this.effectiveContextWindow)
    if (profile && !profileChoices.includes(profile))
    {
      if (
        change &&
        (!change.inheritedContextProfile ||
          changingModel ||
          profile !== this.contextProfile)
      )
        throw new ModelConfigurationError(
          'This profile is not available for the installed model'
        )
      const fallback = resolved?.profileOptions?.find(
        (option) => option.profile === 'default'
      )
      profile = fallback?.profile
      if (resolved && fallback)
        resolved = {
          ...resolved,
          contextWindow: fallback.window,
          maxPromptTokens: fallback.maxPromptTokens,
          activeProfile: fallback.profile,
          capSource: !fallback.capped
            ? 'measured, default profile'
            : resolved.capSource,
        }
    }
    const maxPrompt = resolved ? resolved.maxPromptTokens : this.maxPromptTokens
    const contextWindow = resolved
      ? effectiveWindow(resolved, mode !== false)
      : MIN_NUM_CTX
    const missing =
      listedModels !== undefined && !this.embeddingModelListed(listedModels)
    // a model switch retires MCP tools; a new listing alone keeps them
    const catalog =
      changingModel || this.embeddingModelMissing !== missing
        ? this.createToolCatalog(
            changingModel ? [] : this.dynamicTools(),
            requestedModel,
            missing
          )
        : this.toolCatalog
    const system = this.buildSystemPair(
      requestedModel,
      this.projectContextBudget(contextWindow),
      catalog,
      contextWindow
    )
    const planner = new RequestPlanner(maxPrompt, mode !== false)
    planner.setPromptScale(changingModel ? 1 : this.promptScale)
    planner.setHostedOutputTokens(resolved?.hostedOutputTokens)

    // reject overflow before retiring any tools, touching history or changing settings
    if (change)
    {
      const budget = this.measureIdle(planner, contextWindow, catalog, system)
      if (!budget.fits && (changingModel || budget.promptLimit < baselineLimit))
        throw new ModelConfigurationError(
          formatControlOverflowMessage({
            budget,
            changingModel,
            canCompact: change.canCompact,
            compactableHistory: this.state.getMessageCount() >= 4,
            cap:
              resolved &&
              describeContextCap(requestedModel, resolved, contextWindow),
          })
        )
      if (changingModel) await this.switchModel(requestedModel, signal)
      this.modelChoices++
      this.thinkingOverride = change.thinking
      this.lastAcceptedRequestBudget = undefined
    }
    this.embeddingModelMissing = missing
    this.toolCatalog = catalog
    this.thinkingChoices = thinkingChoices
    this.profileChoices = profileChoices
    this.contextProfile = profile
    this.effortLevels = metadata?.hosted?.effortLevels
    this.effectiveProfile =
      resolved?.activeProfile &&
      (profileChoices.includes(resolved.activeProfile)
        ? resolved.activeProfile
        : 'default')
    this.nativeWindow = resolved?.hostedNativeContext ?? resolved?.nativeContext
    this.renderer = metadata?.renderer
    this.requestPlanner = planner
    this.maxPromptTokens = maxPrompt
    this.contextWindowSize = contextWindow
    this.hostedOutputTokens = resolved?.hostedOutputTokens
    this.contextCap = resolved
      ? describeContextCap(requestedModel, resolved, contextWindow)
      : undefined
    this.compactor.setPromptLimit(this.promptLimitFor(contextWindow))
    this.baseSystemContent = system.baseContent
    this.replaceSystemPrompt(system.content)
    return contextWindow
  }

  // hosted behavior follows the model ref; hostedOutputTokens only sizes the
  // budget and stays unset until the provider's limits are known
  private isHostedModel(): boolean
  {
    return parseModelRef(this.model).provider !== 'ollama'
  }

  // append through the conversation invariant owner
  private pushMessage(message: OllamaMessage): void
  {
    this.pushMessages([message])
  }

  private pushMessages(messages: readonly OllamaMessage[]): void
  {
    this.state.appendMessages(messages)
    this.transcript?.push(...messages)
  }

  // pinned window, or the request-budget fallback before it resolves
  private get effectiveContextWindow(): number
  {
    return this.contextWindowSize || MIN_NUM_CTX
  }

  // prompt ceiling for a window under this Agent's output and prompt caps
  private promptLimitFor(window: number): number
  {
    return this.requestPlanner.promptLimitFor(window)
  }

  private setPromptScale(scale: number): void
  {
    if (scale === this.promptScale) return
    this.promptScale = scale
    this.requestPlanner.setPromptScale(scale)
    this.compactor.setPromptLimit(
      this.promptLimitFor(this.effectiveContextWindow)
    )
  }

  private calibratePrompt(
    budget: Pick<
      RequestBudgetBreakdown,
      'hosted' | 'contextWindow' | 'promptTokens'
    >,
    promptTokens: number
  ): void
  {
    const observed = observedPromptScale(budget, promptTokens)
    if (observed === undefined) return
    if (budget.hosted)
    {
      this.setPromptScale(Math.max(this.promptScale, observed))
      return
    }
    this.lowestPromptScale = Math.min(
      this.lowestPromptScale ?? observed,
      observed
    )
    this.setPromptScale(calibratePromptScale(this.promptScale, observed))
  }

  // learn the true size of a refused prompt. false when the estimate already
  // allowed for it, so a retry would only be refused again
  private calibrateOverflow(
    budget: RequestBudgetBreakdown,
    error: PromptOverflowError,
    refusals: number
  ): boolean
  {
    // a refusal w/o a count still proves the prompt was larger than the window
    const estimated = Math.max(budget.promptTokens, 1)
    const observed =
      error.promptTokens === undefined
        ? Math.max(
            (this.effectiveContextWindow * UNCOUNTED_OVERFLOW_MARGIN) /
              estimated,
            this.promptScale *
              (refusals === 0
                ? UNCOUNTED_OVERFLOW_MARGIN
                : REPEATED_REFUSAL_FACTOR)
          )
        : error.promptTokens / estimated
    if (observed <= this.promptScale) return false
    this.setPromptScale(observed)
    return true
  }

  // a scale that alone rejects a request gives way to the lowest ratio seen,
  // since no later count could ever bring it down. true when the limit moved
  private relaxPromptScale(): boolean
  {
    if (this.isHostedModel()) return false
    const lowest = this.lowestPromptScale
    if (lowest === undefined || lowest >= this.promptScale) return false
    this.setPromptScale(lowest)
    return true
  }

  // snapshot mutable Agent inputs for one compaction operation
  private compactionRuntime(): CompactionRuntime
  {
    const currentScale = () => this.promptScale
    return {
      model: this.model,
      contextWindow: this.effectiveContextWindow,
      numCtx: this.contextWindowSize || undefined,
      hostedOutputTokens: this.hostedOutputTokens,
      maxPromptTokens: this.maxPromptTokens,
      get promptScale()
      {
        return currentScale()
      },
      toolDefinitionTokens: this.toolCatalog.definitionTokens,
    }
  }

  // MCP tools the current catalog carries
  private dynamicTools(): readonly Tool[]
  {
    return this.toolCatalog.tools.filter(
      (tool) => this.toolCatalog.getProfile(tool.name)?.source === 'dynamic'
    )
  }

  hasTool(name: string): boolean
  {
    return this.toolCatalog.has(name)
  }

  private createToolCatalog(
    dynamicTools: readonly Tool[] = [],
    model = this.model,
    missing = this.embeddingModelMissing
  ): ToolCatalog
  {
    const local = parseModelRef(model).provider === 'ollama'
    return new ToolCatalog({
      permissions: this.permissions,
      // retain the source tools so a provider switch can restore them
      trustedTools: this.baseTools.filter(
        (tool) => !local || this.offeredLocally(tool.name, missing)
      ),
      dynamicTools,
    })
  }

  // local models get a leaner tool set to keep the fixed prompt small; each
  // cut has its own opt-in or a concrete reason the tool cannot work
  private offeredLocally(name: string, missing: boolean): boolean
  {
    if (name === 'task') return this.toolsConfig.localTask
    if (LOCAL_GIT_WRITE_TOOLS.has(name)) return this.toolsConfig.localGitWrite
    if (name === 'search_code') return !missing
    return true
  }

  private embeddingModelListed(models: readonly Model[]): boolean
  {
    const { embeddingModel } = resolveRetrievalConfig(this.cwd)
    return models.some((candidate) =>
      matchesModelName(candidate, embeddingModel)
    )
  }

  private refreshTools(): void
  {
    const catalog = this.createToolCatalog()
    const nextSystem = this.buildSystemPair(
      this.model,
      this.projectContextBudget(this.contextWindowSize),
      catalog
    )
    this.toolCatalog = catalog
    this.baseSystemContent = nextSystem.baseContent
    this.replaceSystemPrompt(nextSystem.content)
  }

  private async initializeMcp(
    events: AgentEvents,
    signal?: AbortSignal
  ): Promise<void>
  {
    const provider = parseModelRef(this.model).provider
    await this.mcpScope.bootstrap({
      maxDynamicToolTokens: this.dynamicToolTokenBudget(),
      maxToolNameLength:
        provider === 'anthropic' || provider === 'google' ? 128 : undefined,
      signal,
      onLaunchApproval:
        this.mcpScope.getMode() === 'ask'
          ? events.onMcpLaunchApproval
          : undefined,
      admit: (tools) => this.admitMcpTools(tools),
    })
    if (signal?.aborted) return
    const notices = summarizeMcpNotices(this.mcpScope.getStatus())
    const text = notices.join('\n')
    if (!text || text === this.lastMcpNotices) return
    this.lastMcpNotices = text
    events.onMcpNotice?.(notices)
  }

  // commit one discovered tool catalog and its matching prompt atomically
  private admitMcpTools(tools: readonly Tool[]): void
  {
    const catalog = this.createToolCatalog(tools)
    let systemContent: string
    let baseSystemContent: string
    let promptLimit: number | undefined

    if (this.acceptedTurn)
    {
      const fitted = this.planSystemPromptFit(this.acceptedTurn.anchor, catalog)
      const { plan } = fitted
      if (!plan.budget.fits)
      {
        this.lastRequestBudget = plan.budget
        // name the schemas when the same turn would fit without them
        const mcpTokens =
          catalog.definitionTokens - catalog.trustedDefinitionTokens
        assertRequestBudget(
          plan.budget,
          mcpTokens > 0 && plan.budget.overflowTokens <= mcpTokens
            ? `the ${pluralize(tools.length, 'MCP tool schema')} (~${mcpTokens} tokens) cannot fit with this turn; shorten the turn, disable MCP servers, or raise the context limit`
            : undefined
        )
      }
      systemContent = plan.content
      baseSystemContent = fitted.baseSystemContent
      promptLimit = plan.promptLimit
    }
    else
    {
      const nextSystem = this.buildSystemPair(
        this.model,
        this.projectContextBudget(this.contextWindowSize),
        catalog
      )
      systemContent = nextSystem.content
      baseSystemContent = nextSystem.baseContent
    }

    this.toolCatalog = catalog
    this.baseSystemContent = baseSystemContent
    this.replaceSystemPrompt(systemContent)
    if (promptLimit !== undefined)
    {
      this.compactor.setPromptLimit(promptLimit)
    }
  }

  // build full and base system prompts from one project-context snapshot
  private buildSystemPair(
    model: string,
    projectContextBudget: number,
    catalog: ToolCatalog,
    window = this.effectiveContextWindow
  ): { content: string; baseContent: string }
  {
    const snapshot = this.captureProjectContext(projectContextBudget)
    return {
      content: this.buildSystemContent(
        model,
        projectContextBudget,
        catalog,
        snapshot,
        window
      ),
      baseContent: this.buildSystemContent(model, 0, catalog, snapshot, window),
    }
  }

  // build the system prompt with the same wiring at construction and switch
  private buildSystemContent(
    model: string,
    projectContextBudget: number,
    catalog: ToolCatalog,
    projectContextSnapshot: ProjectContextSnapshot,
    window = this.effectiveContextWindow
  ): string
  {
    return buildSystemPrompt({
      model,
      cwd: this.cwd,
      catalog,
      projectContextBudget,
      projectContextSnapshot,
      skills: this.skills,
      userInstructions: this.userInstructions,
      supplementalBudget: supplementalBudgetForWindow(window),
      ...this.promptMode,
    })
  }

  // read instruction files each turn but reuse the session's root listing
  private captureProjectContext(
    maxTotalChars?: number
  ): ProjectContextSnapshot
  {
    const snapshot = captureProjectContext(this.cwd, { maxTotalChars })
    this.rootSummary ??= snapshot.rootSummary
    return { ...snapshot, rootSummary: this.rootSummary }
  }

  // fit the system prompt to one turn & catalog; callers own commit order
  private planSystemPromptFit(
    anchor: ConversationMessageAnchor,
    catalog: ToolCatalog
  ): { plan: SystemPromptPlan; baseSystemContent: string }
  {
    const activeMessage = this.state.getMessage(anchor)
    if (!activeMessage)
    {
      throw new Error('Accepted turn is no longer present in Agent history')
    }
    const contextWindow = this.effectiveContextWindow
    const projectContextSnapshot = this.captureProjectContext()
    let baseSystemContent = this.baseSystemContent
    const fit = () =>
      this.requestPlanner.fitSystemPrompt({
        contextWindow,
        activeContent: activeMessage.content,
        tools: catalog.ollamaTools,
        desiredProjectContextBudget: this.projectContextBudget(contextWindow),
        systemContentAt: (projectContextBudget) =>
        {
          const content = this.buildSystemContent(
            this.model,
            projectContextBudget,
            catalog,
            projectContextSnapshot
          )
          if (projectContextBudget === 0) baseSystemContent = content
          return content
        },
      })
    const plan = fit()
    return {
      plan: plan.budget.fits || !this.relaxPromptScale() ? plan : fit(),
      baseSystemContent,
    }
  }

  // shrink only auto-loaded project context until fixed request sources fit
  private fitSystemPromptToBudget(anchor: ConversationMessageAnchor): void
  {
    const { plan, baseSystemContent } = this.planSystemPromptFit(
      anchor,
      this.toolCatalog
    )
    this.baseSystemContent = baseSystemContent
    this.replaceSystemPrompt(plan.content)
    if (!plan.budget.fits)
    {
      this.lastRequestBudget = plan.budget
      assertRequestBudget(plan.budget)
    }
    this.compactor.setPromptLimit(plan.promptLimit)
  }

  private replaceSystemPrompt(systemContent: string): void
  {
    if (this.state.getSystemContent() !== systemContent)
    {
      this.fileNotices.clear()
    }
    this.state.replaceSystemMessage(systemContent)
  }

  // drop placed notices & re-align file undo stacks when compaction rewrites history
  private handleCompactionResult(): void
  {
    this.fileNotices.clear()
    // a summary inside a turn keeps the turns that can still be undone
    this.turnContext.trimFileUndoHistory(
      this.state.getUndoStack().length,
      this.state.getRedoStack().length
    )
  }

  // give explicit current-turn attachments half of the flexible prompt space
  private attachmentBudgetChars(
    anchor: ConversationMessageAnchor,
    cleanContent: string
  ): number
  {
    // tie this allocation to the admitted turn, never to historical attachments
    if (this.state.indexOf(anchor) < 0) return 0
    return this.requestPlanner.attachmentBudgetChars({
      contextWindow: this.effectiveContextWindow,
      systemContent: this.state.getSystemContent(),
      cleanActiveContent: cleanContent,
      tools: this.toolCatalog.ollamaTools,
    })
  }

  // categorize one allowlisted request without double-counting sources
  private buildRequestBudget(
    messages: readonly ModelRequestMessage[],
    anchor: ConversationMessageAnchor,
    cleanContent: string
  ): RequestBudgetBreakdown
  {
    const activeIndex = this.state.indexOf(anchor)
    const gitContext = this.state.getMessage(anchor)?.gitContext ?? null
    if (activeIndex < 0)
    {
      throw new Error('Accepted turn is no longer present in Agent history')
    }
    return this.requestPlanner.measureRequest({
      contextWindow: this.effectiveContextWindow,
      messages,
      activeIndex,
      cleanActiveContent: cleanContent,
      baseSystemContent: this.baseSystemContent,
      tools: this.toolCatalog.ollamaTools,
      gitContext,
    })
  }

  // reserve protocol replies before executing a tool round
  private async prepareToolResultRoundAllowance(input: {
    assistantMessage: OllamaMessage
    minimumMessages: readonly OllamaMessage[]
    anchor: ConversationMessageAnchor
    cleanContent: string
    fileNotices: readonly OllamaMessage[]
    callbacks: CompactionCallbacks
    earlyCompaction: { blocked: boolean }
    signal?: AbortSignal
  }): Promise<ToolResultRoundAllowance>
  {
    const {
      assistantMessage,
      minimumMessages,
      anchor,
      cleanContent,
      fileNotices,
      callbacks,
      earlyCompaction,
      signal,
    } = input
    let historyCompactionAvailable = true
    while (true)
    {
      const activeIndex = this.state.indexOf(anchor)
      if (activeIndex < 0)
      {
        throw new Error('Accepted turn is no longer present in Agent history')
      }

      const wantedResultTokens = (budget: RequestBudgetBreakdown) =>
        this.compactor.wantedResultTokens(
          budget,
          minimumMessages.length,
          (this.isHostedModel()
            ? MAX_TOOL_OUTPUT_CHARS
            : MAX_LOCAL_TOOL_OUTPUT_CHARS) / CHARS_PER_TOKEN
        )
      const plan = this.requestPlanner.reserveToolResults({
        allowDropThinking: !this.isHostedModel(),
        wantedResultTokens,
        contextWindow: this.effectiveContextWindow,
        storedMessages: this.state.getMessages(),
        activeIndex,
        cleanActiveContent: cleanContent,
        baseSystemContent: this.baseSystemContent,
        tools: this.toolCatalog.ollamaTools,
        assistantMessage,
        minimumResultMessages: minimumMessages,
        fileNotices,
        historyCompactionAvailable,
      })

      if (
        (plan.withoutThinking || plan.kind === 'overflow') &&
        this.relaxPromptScale()
      )
        continue
      if (plan.withoutThinking) delete assistantMessage.thinking
      if (plan.kind === 'overflow')
      {
        if (this.state.getSystemContent() !== plan.systemContent)
        {
          this.replaceSystemPrompt(plan.systemContent)
        }

        this.lastRequestBudget = plan.budget
        throw new RequestBudgetError('tool_round_overflow', plan.budget)
      }

      const systemContent =
        plan.kind === 'prepared'
          ? plan.reservation.systemContent
          : plan.systemContent
      if (this.state.getSystemContent() !== systemContent)
      {
        this.replaceSystemPrompt(systemContent)
      }

      if (plan.kind === 'prepared')
      {
        const { allowance, budget } = plan.reservation
        const freeTokens = allowance.remainingTokens
        const wantedTokens = wantedResultTokens(budget)
        if (
          !earlyCompaction.blocked &&
          historyCompactionAvailable &&
          freeTokens < wantedTokens
        )
        {
          const previousScale = this.promptScale
          const early = await this.compactor.makeResultRoom({
            runtime: this.compactionRuntime(),
            anchor,
            budget,
            wantedTokens,
            freeTokens,
            signal,
            callbacks,
          })
          signal?.throwIfAborted()
          if (early.summaryFailed) earlyCompaction.blocked = true
          historyCompactionAvailable = false
          if (early.changed || previousScale !== this.promptScale) continue
        }
        return allowance
      }

      await this.compactor.compactHistoryForHardFit({
        runtime: this.compactionRuntime(),
        anchor,
        budget: plan.budget,
        // the pending reply already read every stored result
        keepNewestRound: false,
        signal,
        callbacks,
      })
      signal?.throwIfAborted()
      historyCompactionAvailable = false
    }
  }

  // prompt space a held reply could use once compaction gave up all it can;
  // past it, history would be lost & the request would still not fit
  private heldReplyRoom(): number
  {
    const budget = this.lastAcceptedRequestBudget
    if (!budget) return 0
    const keptTokens =
      budget.promptTokens -
      budget.categories.heldReply -
      this.compactor.freeableTokens(budget)
    return this.promptLimitFor(this.effectiveContextWindow) - keptTokens
  }

  // signal completion on a clean run exit
  private finishRun(events: AgentEvents): void
  {
    events.onDone()
  }

  // retain streamed text without committing an unfinished tool invocation
  private recordPartialResponse({ content, thinking }: ReplyText): void
  {
    if (!content && !thinking) return
    const partial: OllamaMessage = {
      role: 'assistant',
      content: content || INTERRUPTED_REPLY_PLACEHOLDER,
    }
    if (thinking) partial.thinking = thinking
    this.pushMessage(partial)
    this.producedModels.add(this.model)
  }

  // accept one semantic turn before starting cancelable enrichment
  acceptTurn(input: string | TurnInput): AcceptedTurn
  {
    this.lifecycleAbort.signal.throwIfAborted()
    if (this.acceptedTurn)
    {
      throw new Error('Agent already has an accepted turn')
    }

    const semanticInput: TurnInput =
      typeof input === 'string'
        ? { content: input }
        : {
            content: input.content,
            displayContent: input.displayContent,
            ...(input.userGoal !== undefined
              ? { userGoal: input.userGoal }
              : {}),
            attachmentPaths: input.attachmentPaths
              ? Object.freeze([...input.attachmentPaths])
              : undefined,
          }
    const displayContent =
      semanticInput.displayContent ??
      (semanticInput.attachmentPaths?.length
        ? semanticInput.content
        : undefined)

    const handle: AcceptedTurn = Object.freeze({
      id: Symbol('accepted-turn'),
      input: Object.freeze(semanticInput),
    })
    const anchor = this.state.acceptUserMessage(
      semanticInput.content,
      displayContent,
      semanticInput.userGoal
    )
    this.acceptedTurn = { handle, anchor, running: false }
    return handle
  }

  // undo an accepted turn whose run never started (a host step between accept
  // and run threw): its user message never reached the model, so it is
  // dropped; a running turn stays owned by its own finalize
  releaseAcceptedTurn(accepted: AcceptedTurn): boolean
  {
    const active = this.acceptedTurn
    if (!active || active.handle !== accepted || active.running) return false
    this.acceptedTurn = undefined
    this.state.discardActiveUserMessage(active.anchor)
    return true
  }

  // history replacement & replay would orphan the accepted turn's anchor
  private assertNoAcceptedTurn(action: string): void
  {
    if (this.acceptedTurn)
    {
      throw new Error(`Cannot ${action} during an active turn`)
    }
  }

  run(
    input: string | TurnInput,
    events: AgentEvents,
    signal?: AbortSignal
  ): Promise<AgentRunOutcome>
  {
    if (this.lifecycleAbort.signal.aborted)
    {
      this.finishRun(events)
      return Promise.resolve({ status: 'stopped' })
    }

    const accepted = this.acceptTurn(input)
    return this.runAcceptedTurn(accepted, events, signal)
  }

  // join cancelable enrichment and inference to an admitted turn
  runAcceptedTurn(
    accepted: AcceptedTurn,
    events: AgentEvents,
    signal?: AbortSignal
  ): Promise<AgentRunOutcome>
  {
    const active = this.acceptedTurn
    if (!active || active.handle !== accepted)
    {
      throw new Error('Accepted turn does not belong to this Agent')
    }
    if (active.running)
    {
      throw new Error('Accepted turn is already running')
    }
    active.running = true

    const runPromise = this.runInternal(active, events, signal)
    this.activeRuns.add(runPromise)
    const removeRun = () => this.activeRuns.delete(runPromise)
    void runPromise.then(removeRun, removeRun)
    return runPromise
  }

  // run a user message through the agent loop with Agent-owned cancellation
  private async runInternal(
    accepted: ActiveAcceptedTurn,
    events: AgentEvents,
    externalSignal?: AbortSignal
  ): Promise<AgentRunOutcome>
  {
    const signal = externalSignal
      ? AbortSignal.any([externalSignal, this.lifecycleAbort.signal])
      : this.lifecycleAbort.signal
    const runAnchor = accepted.anchor
    const userMessage = accepted.handle.input.content
    this.turnContext.startFileTurn()
    // collect diffs from edit-producing tools for the self-check
    const editDiffs: EditDiff[] = []
    // work since the last self-check; w/o any it would only repeat its answer
    let uncheckedWork = false
    const fileChanges: UndoFileChange[] = []
    const todoChange: TodoChangeTracker = { before: null, after: null }
    this.activeTurnUndo = () =>
      this.previewTurnUndo(runAnchor, fileChanges, todoChange)
    const cutReply = new CutReply()
    // store what the user has seen as one message, held pieces included
    const savePartial = (piece: ReplyText) =>
      this.recordPartialResponse(cutReply.take(piece))
    let undoRecorded = false
    let terminalCallbackStarted = false
    const finalize = () =>
    {
      try
      {
        if (!undoRecorded)
        {
          // mark first so an undo-write failure cannot be retried into duplicate state
          undoRecorded = true
          // every exit saves a reply that was still being continued
          savePartial({ content: '', thinking: '' })
          const { recorded } = this.state.finalizeActiveTurn(
            runAnchor,
            fileChanges,
            finalizedTodoChange(todoChange)
          )
          this.turnContext.finishFileTurn(recorded)
        }
      }
      finally
      {
        // the terminal callback may already have started the next turn
        if (this.acceptedTurn === accepted)
        {
          this.acceptedTurn = undefined
          this.activeTurnUndo = undefined
        }
      }
    }
    const finish = (
      status:
        | 'completed'
        | 'iteration_limit'
        | 'stopped'
        | 'doom_loop_stopped' = 'completed'
    ): AgentRunOutcome =>
    {
      finalize()
      terminalCallbackStarted = true
      this.finishRun(events)
      return {
        status: signal.aborted
          ? this.lifecycleAbort.signal.aborted
            ? 'stopped'
            : 'cancelled'
          : status,
      }
    }
    const fail = (error: Error, reason?: 'length_limit'): AgentRunOutcome =>
    {
      finalize()
      terminalCallbackStarted = true
      events.onError(error)
      return { status: 'failed', error, ...(reason ? { reason } : {}) }
    }

    try
    {
      if (signal.aborted)
      {
        return finish()
      }

      let capturedTurn: CapturedTurn
      let attachmentBudgetChars = 0
      // resolve context and MCP capabilities before reading attachments
      try
      {
        await this.fetchContextWindow(signal)
        signal.throwIfAborted()
        await this.initializeMcp(events, signal)
        signal.throwIfAborted()
        this.fitSystemPromptToBudget(runAnchor)
        if (events.onInstructionNotice)
        {
          const notice = this.personalNotice()
          if (notice && notice !== this.lastInstructionNotice)
            events.onInstructionNotice(notice)
          this.lastInstructionNotice = notice
        }
        attachmentBudgetChars = this.attachmentBudgetChars(
          runAnchor,
          userMessage
        )
        capturedTurn = await this.turnContext.capture(
          accepted.handle.input,
          signal,
          attachmentBudgetChars
        )
        signal.throwIfAborted()
      }
      catch (err)
      {
        if (signal.aborted || this.lifecycleAbort.signal.aborted)
        {
          return finish()
        }
        // a rejected launch setting or a prompt that cannot fit must not
        // leave an unsent request in the next turn's history
        if (
          err instanceof ModelConfigurationError ||
          (err instanceof RequestBudgetError &&
            err.code === 'fixed_cost_overflow')
        )
        {
          this.state.discardActiveUserMessage(runAnchor)
        }
        return fail(toError(err))
      }

      const doomLoop = new DoomLoopDetector()
      const compactionCallbacks: CompactionCallbacks = {
        onStart: events.onCompactionStart,
        onResult: (result) =>
        {
          this.handleCompactionResult()
          doomLoop.noteCompaction(this.state.getMessages())
          events.onCompaction?.(result)
        },
        onStop: events.onCompactionStop,
      }

      const hasTools = this.toolCatalog.names.length > 0
      const turnGitContext =
        hasTools || this.customGitContext
          ? await this.turnContext.gatherGit(signal)
          : null
      signal.throwIfAborted()
      // store the snapshot w/ its turn so later turns replay the same bytes;
      // an unchanged one is skipped because the newest stored copy still holds
      if (
        turnGitContext &&
        turnGitContext.content !== this.state.newestGitContext()
      )
      {
        this.state.setActiveGitContext(runAnchor, turnGitContext.content)
      }

      let iterations = 0
      let stallNudges = 0
      let reprompts = 0
      let actionNudged = false
      let lengthRetried = false
      // one round w/o thinking after thinking spent the whole output cap
      let answerOnlyRound = false
      let requestReason: TokenUsage['requestReason']
      // a refused or window-cut request is replanned once before it fails
      let overflowRetried = false
      // refusals since the last request the server accepted
      let refusals = 0
      // one failed early summary stops further early attempts this turn
      const earlyCompaction = { blocked: false }
      let verifyReprompts = 0
      let attachmentsCommitted = false
      while (true)
      {
        if (signal?.aborted)
        {
          return finish()
        }

        // cap tool-call rounds for subagents
        iterations++
        if (
          this.maxIterations !== undefined &&
          iterations > this.maxIterations
        )
        {
          events.onIterationLimit?.()
          return finish('iteration_limit')
        }

        let fullContent = ''
        let fullThinking = ''
        let doneReason: string | undefined
        let toolCalls: OllamaToolCall[] = []
        let providerState: ProviderState | undefined
        let sentFileNotices: readonly OllamaMessage[] = []
        // the window, not the output cap, ended this reply
        let windowCut = false
        // a window cut that replanning w/ the measured prompt size can fix
        let replanCut = false

        try
        {
          const emptyGathered: GatheredFileNotice = {
            message: null,
            covered: new Map(),
            deliveredDeleted: [],
            hasStaleFiles: false,
          }
          // keep a cut continuation on its exact prefix; new notices wait until it settles
          let gatheredFiles = cutReply.pending
            ? emptyGathered
            : await this.turnContext.gatherFileChanges(
                signal,
                this.fileNotices.coveredFor(this.state.getMessages())
              )
          signal.throwIfAborted()
          const activeMessage = this.state.getMessage(runAnchor)
          if (!activeMessage)
          {
            throw new Error(
              'Accepted turn is no longer present in Agent history'
            )
          }

          // account for the complete attachment block during compaction without storing it early
          const pendingMaterialization = attachmentsCommitted
            ? null
            : this.turnContext.materialize(capturedTurn, attachmentBudgetChars)
          const pendingContent = pendingMaterialization
            ? appendAttachmentContext(
                userMessage,
                pendingMaterialization.context
              )
            : activeMessage.content
          const pendingAttachmentTokens = attachmentsCommitted
            ? 0
            : estimateModelRequestMessageDeltaTokens(activeMessage, {
                ...activeMessage,
                content: pendingContent,
              })
          const heldReply = cutReply.requestMessages(this.renderer)
          const carriedNoticeTokens = this.fileNotices
            .activeFor(this.state.getMessages())
            .reduce(
              (total, notice) => total + estimateMessageTokens(notice.message),
              0
            )
          // the Git snapshot is stored w/ the turn, so only these stay volatile
          const volatileTokens =
            carriedNoticeTokens +
            (gatheredFiles.message
              ? estimateMessageTokens(gatheredFiles.message)
              : 0) +
            pendingAttachmentTokens +
            estimateModelRequestMessagesTokens(heldReply)

          let refreshFileChanges = await this.compactor.compactIfNeeded({
            runtime: this.compactionRuntime(),
            volatileTokens,
            signal,
            callbacks: compactionCallbacks,
          })
          signal.throwIfAborted()

          // the message-count guard keeps the active turn & surviving undo
          this.compactor.enforceHistoryLimit(
            this.compactionRuntime(),
            compactionCallbacks
          )

          let preparedRequest: PreparedModelRequest | null = null
          let historyCompactionAvailable = true
          let plannedNewNotice: {
            at: number
            message: OllamaMessage
            covered: ReadonlyMap<string, string>
          } | null = null
          while (!preparedRequest)
          {
            // compaction can await inference while external edits keep arriving
            if (refreshFileChanges)
            {
              gatheredFiles = cutReply.pending
                ? emptyGathered
                : await this.turnContext.gatherFileChanges(
                    signal,
                    this.fileNotices.coveredFor(this.state.getMessages())
                  )
              signal.throwIfAborted()
              refreshFileChanges = false
            }
            const activeIndex = this.state.indexOf(runAnchor)
            if (activeIndex < 0)
            {
              throw new Error(
                'Accepted turn is no longer present in Agent history'
              )
            }

            const storedMessages = this.state.getMessages()
            const activeNotices = this.fileNotices.activeFor(storedMessages)
            plannedNewNotice = gatheredFiles.message
              ? {
                  at: storedMessages.length,
                  message: gatheredFiles.message,
                  covered: gatheredFiles.covered,
                }
              : null
            const candidateNotices: PlacedFileNotice[] = plannedNewNotice
              ? [
                  ...activeNotices,
                  {
                    at: plannedNewNotice.at,
                    message: plannedNewNotice.message,
                  },
                ]
              : [...activeNotices]
            const plan = this.requestPlanner.planModelRequest({
              contextWindow: this.effectiveContextWindow,
              storedMessages,
              activeIndex,
              cleanActiveContent: userMessage,
              baseSystemContent: this.baseSystemContent,
              tools: this.toolCatalog.ollamaTools,
              fileNotices: candidateNotices,
              hasStaleFiles: gatheredFiles.hasStaleFiles,
              heldReply,
              ...(attachmentsCommitted
                ? {}
                : {
                    pendingAttachments: {
                      capture: capturedTurn.attachments,
                      maxChars: attachmentBudgetChars,
                    },
                  }),
              historyCompactionAvailable,
            })

            if (plan.kind === 'prepared')
            {
              const { fits, overflowTokens } = plan.request.budget
              // a refusal proved the scale, so the results the model has not
              // read give way instead; otherwise a dense count may be eased
              if (
                !fits &&
                (refusals > 0
                  ? this.state.shortenNewestResults(overflowTokens)
                  : this.relaxPromptScale())
              )
              {
                if (refusals > 0)
                {
                  this.fileNotices.clear()
                  refreshFileChanges = true
                }
                continue
              }
              preparedRequest = plan.request
              break
            }

            if (this.state.getSystemContent() !== plan.systemContent)
            {
              this.replaceSystemPrompt(plan.systemContent)
            }
            await this.compactor.compactHistoryForHardFit({
              runtime: this.compactionRuntime(),
              anchor: runAnchor,
              budget: plan.budget,
              keepNewestRound: true,
              signal,
              callbacks: compactionCallbacks,
            })
            signal.throwIfAborted()
            historyCompactionAvailable = false
            refreshFileChanges = true
          }

          if (this.state.getSystemContent() !== preparedRequest.systemContent)
          {
            this.replaceSystemPrompt(preparedRequest.systemContent)
          }

          const requestMessages = preparedRequest.messages
          const requestBudget = preparedRequest.budget
          sentFileNotices = preparedRequest.fileNotices.map(
            (notice) => notice.message
          )
          this.lastRequestBudget = requestBudget
          assertRequestBudget(requestBudget)
          signal.throwIfAborted()

          // keep the stored snapshot equal to what this request sends, so a
          // budget degrade does not make later requests diverge from it
          if (
            !this.state.setActiveGitContext(
              runAnchor,
              preparedRequest.gitContext
            )
          )
          {
            throw new Error(
              'Accepted turn is no longer present in Agent history'
            )
          }

          if (!attachmentsCommitted)
          {
            const attachmentCommit = preparedRequest.attachmentCommit
            if (!attachmentCommit)
            {
              throw new Error('Pending attachment request was not prepared')
            }
            const attachmentMaterialization =
              (accepted.handle.input.attachmentPaths?.length ?? 0) > 0
                ? attachmentCommit.materialization
                : undefined
            const committed = this.state.commitActiveUserMessage(
              runAnchor,
              attachmentCommit.content,
              attachmentMaterialization
                ? attachmentReportFromMaterialization(attachmentMaterialization)
                : undefined
            )
            if (!committed)
            {
              throw new Error(
                'Accepted turn is no longer present in Agent history'
              )
            }
            attachmentsCommitted = true
            if (attachmentMaterialization)
            {
              this.turnContext.commitAttachments(
                capturedTurn,
                attachmentMaterialization
              )
              events.onAttachments?.(attachmentMaterialization)
            }
          }

          // lock notice positions & drop delivered deletions once the request is accepted
          let fileNoticesCommitted = false
          const commitFileNotices = () =>
          {
            if (fileNoticesCommitted) return
            fileNoticesCommitted = true
            const keptFull = this.fileNotices.record({
              sent: preparedRequest!.fileNotices,
              newNotice: plannedNewNotice,
              storedMessages: this.state.getMessages(),
            })
            if (keptFull && plannedNewNotice)
            {
              this.turnContext.acknowledgeDeletedFiles(
                gatheredFiles.deliveredDeleted
              )
            }
          }

          // capture the accepted plan right before inference so rejected attempts
          // cannot overwrite it
          this.lastAcceptedRequestBudget = requestBudget
          const promptScale = this.promptScale
          const requestedThinking = answerOnlyRound ? false : this.thinkMode
          const replyLimit = replyTokenLimit(requestBudget, promptScale)
          const dispatchStartedAt = performance.now()
          let firstTokenMs: number | undefined
          let firstThinkingMs: number | undefined
          let firstContentMs: number | undefined
          for await (const chunk of this.client.chatStream(
            {
              model: this.model,
              messages: requestMessages,
              tools: [...this.toolCatalog.ollamaTools],
              think: requestedThinking,
              effort: this.effort,
              num_ctx: this.contextWindowSize || undefined,
              num_predict: replyLimit,
              strictContext: true,
              seed: this.sampling?.seed,
              temperature: this.sampling?.temperature,
            },
            signal
          ))
          {
            if (signal?.aborted) break
            commitFileNotices()

            const rawThinking = chunk.message.thinking
            const rawContent = chunk.message.content ?? ''
            const text = cutReply.dropRepeatedSpace(rawContent)
            const hasToolCalls = Boolean(chunk.message.tool_calls?.length)
            if (rawThinking || rawContent || hasToolCalls)
            {
              const sinceDispatch = Math.max(
                0,
                performance.now() - dispatchStartedAt
              )
              firstTokenMs ??= sinceDispatch
              if (rawThinking) firstThinkingMs ??= sinceDispatch
              if (text) firstContentMs ??= sinceDispatch
            }

            if (rawThinking)
            {
              fullThinking += rawThinking
              events.onThinking?.(rawThinking)
            }
            if (text)
            {
              fullContent += text
              events.onToken(text)
            }
            if (chunk.message.tool_calls?.length)
            {
              toolCalls = mergeToolCalls(toolCalls, chunk.message.tool_calls)
            }
            if (chunk.message.providerState)
            {
              providerState = chunk.message.providerState
            }
            // capture token usage and model time from the final chunk
            if (chunk.done)
            {
              const elapsedMs = Math.max(
                0,
                performance.now() - dispatchStartedAt
              )
              doneReason = chunk.done_reason
              const missingPromptTokens = chunk.prompt_eval_count === undefined
              const missingCompletionTokens = chunk.eval_count === undefined
              const promptTokens = chunk.prompt_eval_count ?? 0
              const completionTokens = chunk.eval_count ?? 0
              const promptEvalDurationNs = chunk.prompt_eval_duration
              const evalDurationNs = chunk.eval_duration
              const loadDurationNs = chunk.load_duration
              const cachedPromptTokens = chunk.cached_prompt_count
              this.calibratePrompt(requestBudget, promptTokens)
              windowCut =
                !this.isHostedModel() &&
                doneReason === 'length' &&
                cutByContextWindow(
                  requestBudget,
                  promptTokens,
                  completionTokens,
                  replyLimit
                )
              replanCut =
                windowCut && promptAteReserve(requestBudget, promptTokens)
              this.addUsage({
                promptTokens,
                completionTokens,
                promptEvalDurationNs,
                evalDurationNs,
                cachedPromptTokens,
                droppedThinkingBlocks: chunk.dropped_thinking_count,
              })
              events.onUsage?.({
                doneReason,
                requestedThinking,
                promptScale,
                ...(requestReason ? { requestReason } : {}),
                promptTokens,
                completionTokens,
                totalPromptTokens: this.tokenUsage.promptTokens,
                totalCompletionTokens: this.tokenUsage.completionTokens,
                contextTokens: requestBudget.promptTokens,
                cachedPromptTokens,
                cacheWriteTokens: chunk.cache_write_count,
                totalCachedPromptTokens: this.tokenUsage.cachedPromptTokens,
                promptEvalDurationNs,
                evalDurationNs,
                ...(loadDurationNs !== undefined ? { loadDurationNs } : {}),
                totalPromptEvalDurationNs: this.tokenUsage.promptEvalDurationNs,
                totalEvalDurationNs: this.tokenUsage.evalDurationNs,
                ...(firstTokenMs !== undefined ? { firstTokenMs } : {}),
                ...(firstThinkingMs !== undefined ? { firstThinkingMs } : {}),
                ...(firstContentMs !== undefined ? { firstContentMs } : {}),
                elapsedMs,
                ...(chunk.requestCostUsd !== undefined
                  ? { requestCostUsd: chunk.requestCostUsd }
                  : {}),
                ...(chunk.thinkingOmitted ? { thinkingOmitted: true } : {}),
                ...(missingPromptTokens ? { missingPromptTokens: true } : {}),
                ...(missingCompletionTokens
                  ? { missingCompletionTokens: true }
                  : {}),
              })
            }
          }
          if (!signal?.aborted) commitFileNotices()
        }
        catch (err)
        {
          // treat fetch abort as clean cancellation
          if (signal?.aborted)
          {
            // preserve streamed content as a partial message
            savePartial({ content: fullContent, thinking: fullThinking })
            return finish()
          }

          // text already streamed cannot be taken back, so only a request that
          // emitted none is sent again
          if (
            err instanceof PromptOverflowError &&
            !fullContent &&
            !overflowRetried &&
            refusals < MAX_UNCOUNTED_REFUSALS &&
            this.lastAcceptedRequestBudget &&
            this.calibrateOverflow(
              this.lastAcceptedRequestBudget,
              err,
              refusals
            )
          )
          {
            refusals++
            // a counted size is exact, so it is worth one retry only
            overflowRetried = err.promptTokens !== undefined
            requestReason = 'overflow_retry'
            continue
          }

          const continuing = cutReply.pending
          // keep visible text only; reasoning alone never becomes an assistant reply
          if (fullContent)
            savePartial({ content: fullContent, thinking: fullThinking })
          // compaction could not make room to continue, so the cut stands
          if (
            continuing &&
            (err instanceof RequestBudgetError ||
              err instanceof PromptOverflowError)
          )
          {
            return fail(
              cutReply.error(undefined, this.getContextCap()),
              'length_limit'
            )
          }
          if (err instanceof PromptOverflowError)
            err.message = namePromptCap(err.message, this.getContextCap())
          // record undo for prior mutations without signaling clean completion
          return fail(toError(err))
        }

        const piece: ReplyText = {
          content: fullContent,
          thinking: fullThinking,
        }
        // save partial content and stop after a mid-stream abort
        if (signal?.aborted)
        {
          savePartial(piece)
          return finish()
        }

        refusals = 0
        answerOnlyRound = false
        requestReason = undefined
        if (doneReason === 'context_length')
        {
          savePartial(piece)
          return fail(cutReply.error('context_length'), 'length_limit')
        }
        if (doneReason === 'length')
        {
          // the count just calibrated the scale, so a replan leaves room to
          // answer. a continuation is replanned only if nothing was streamed
          if (
            replanCut &&
            !overflowRetried &&
            !(cutReply.pending ? fullContent : fullContent.trim())
          )
          {
            overflowRetried = true
            answerOnlyRound = cutReply.pending
            requestReason = 'window_replan'
            continue
          }

          // retry the same request once when thinking left no room to answer
          if (
            !lengthRetried &&
            !cutReply.pending &&
            !this.isHostedModel() &&
            this.thinkMode !== false &&
            toolCalls.length === 0 &&
            !fullContent.trim() &&
            fullThinking.trim()
          )
          {
            lengthRetried = true
            answerOnlyRound = true
            requestReason = 'answer_only'
            continue
          }

          // ask for the rest of a cut answer; a cut tool call still ends the
          // turn. the piece is held before it is parsed, so it is never lost
          const held =
            !this.isHostedModel() &&
            toolCalls.length === 0 &&
            cutReply.extend(
              piece,
              windowCut,
              this.heldReplyRoom(),
              this.renderer
            )
          if (
            held &&
            !parseToolCallsFromContent(
              fullContent,
              this.toolCatalog.names,
              this.toolCatalog.deniedNames
            )
          )
          {
            answerOnlyRound = true
            requestReason = 'continuation'
            // the continuation is a new request, so it gets its own replan
            overflowRetried = false
            continue
          }

          if (!held && fullContent) savePartial(piece)
          return fail(
            cutReply.error(windowCut, this.getContextCap()),
            'length_limit'
          )
        }

        // earlier pieces of a continued reply rejoin here, so it is stored &
        // judged whole; only the newest piece is searched for tool calls
        const continuing = cutReply.pending
        const reply = cutReply.settle(piece)

        // the model had nothing to add, so the reply stays cut
        if (continuing && toolCalls.length === 0 && !fullContent.trim())
        {
          return fail(
            cutReply.error(undefined, this.getContextCap()),
            'length_limit'
          )
        }

        overflowRetried = false
        lengthRetried = false

        // what the reply said apart from a call written as text
        let spoken = fullContent
        // recover tool calls emitted as text content; hosted models call
        // tools natively, so JSON in their answers is never executed
        if (
          toolCalls.length === 0 &&
          !this.isHostedModel() &&
          fullContent.trim()
        )
        {
          const repaired = parseToolCallsFromContent(
            fullContent,
            this.toolCatalog.names,
            this.toolCatalog.deniedNames
          )

          if (repaired)
          {
            toolCalls = repaired
            spoken = stripTrailingToolCallsFromContent(
              fullContent,
              this.toolCatalog.names,
              this.toolCatalog.deniedNames
            )
            this.reliabilityStats.repairedToolCalls += repaired.length
          }
        }

        // keep what the user saw when the round is not stored; its calls are not
        // part of it, since the model would read them as done
        const saveSpoken = () =>
        {
          const held = reply.content.length - fullContent.length
          const content = reply.content.slice(0, held) + spoken
          cutReply.clear()
          if (content) savePartial({ ...reply, content })
        }

        const preparedToolRound =
          toolCalls.length > 0
            ? this.toolRounds.prepare(toolCalls, this.toolCatalog)
            : undefined
        if (preparedToolRound)
        {
          this.reliabilityStats.nameRepairs += preparedToolRound.nameRepairs
        }

        // record the repaired assistant message so history carries tool calls
        const assistantMessage: OllamaMessage = {
          role: 'assistant',
          content: reply.content,
        }
        if (reply.thinking)
        {
          assistantMessage.thinking = reply.thinking
        }
        if (preparedToolRound)
        {
          assistantMessage.tool_calls = [...preparedToolRound.storedCalls]
        }
        if (providerState)
        {
          assistantMessage.providerState = providerState
        }

        let toolResultAllowance: ToolResultRoundAllowance | undefined
        // defer doomLoop.noteCompaction during pre-execution reservation so
        // calls the model just emitted are judged against what it actually saw
        let compactedDuringReserve = false
        if (preparedToolRound)
        {
          const reserveCallbacks: CompactionCallbacks = {
            onStart: events.onCompactionStart,
            onResult: (result) =>
            {
              this.handleCompactionResult()
              compactedDuringReserve = true
              events.onCompaction?.(result)
            },
            onStop: events.onCompactionStop,
          }
          try
          {
            toolResultAllowance = await this.prepareToolResultRoundAllowance({
              assistantMessage,
              minimumMessages: preparedToolRound.minimumResultMessages,
              anchor: runAnchor,
              cleanContent: userMessage,
              fileNotices: sentFileNotices,
              callbacks: reserveCallbacks,
              earlyCompaction,
              signal,
            })
          }
          catch (err)
          {
            saveSpoken()
            if (signal?.aborted)
            {
              return finish()
            }
            return fail(toError(err))
          }
        }
        this.producedModels.add(this.model)

        if (toolCalls.length === 0)
        {
          this.pushMessage(assistantMessage)
          cutReply.clear()
          // local thinking without visible content is also a stalled response
          if (
            !reply.content.trim() &&
            (!reply.thinking.trim() || !this.isHostedModel()) &&
            stallNudges < MAX_STALL_NUDGES
          )
          {
            stallNudges++
            this.reliabilityStats.stallNudges++
            this.pushMessage({
              role: 'user',
              syntheticKind: 'retry',
              content: stallNudgeMessage(hasTools),
            })
            events.onRetryBoundary?.()
            continue
          }

          if (
            hasTools &&
            !actionNudged &&
            !this.isHostedModel() &&
            looksLikeUnfinishedAction(reply.content)
          )
          {
            actionNudged = true
            this.reliabilityStats.stallNudges++
            this.pushMessage({
              role: 'user',
              syntheticKind: 'retry',
              content: ACTION_NUDGE_MESSAGE,
            })
            events.onRetryBoundary?.()
            continue
          }

          // reprompt a botched call that repair could not recover
          if (
            hasTools &&
            reprompts < MAX_REPROMPTS &&
            !this.isHostedModel() &&
            reply.content.trim() &&
            looksLikeAttemptedToolCall(reply.content, [
              ...this.toolCatalog.names,
              ...this.toolCatalog.deniedNames,
            ])
          )
          {
            reprompts++
            this.reliabilityStats.reprompts++
            this.pushMessage({
              role: 'user',
              syntheticKind: 'retry',
              content: REPROMPT_MESSAGE,
            })
            events.onRetryBoundary?.()
            continue
          }

          // optionally self-check edits before clean completion
          if (
            this.verifyEditsActive() &&
            uncheckedWork &&
            editDiffs.length > 0 &&
            !signal?.aborted
          )
          {
            uncheckedWork = false
            const verdict = await this.runEditVerification(
              userMessage,
              editDiffs,
              signal
            )
            if (verdict)
            {
              if (verdict.status !== 'pass') this.reliabilityStats.verifyFlags++

              // feed a failed verdict back to the model within the retry cap
              const willRetry =
                verdict.status === 'fail' &&
                verifyReprompts < MAX_VERIFY_REPROMPTS &&
                !signal?.aborted
              verdict.retrying = willRetry
              events.onVerification?.(verdict)

              if (willRetry)
              {
                verifyReprompts++
                this.reliabilityStats.verifyReprompts++
                this.pushMessage({
                  role: 'user',
                  syntheticKind: 'retry',
                  content: buildVerifyReprompt(verdict.reason),
                })
                events.onRetryBoundary?.()
                continue
              }
            }
          }

          if (reply.content.trim() && !signal?.aborted) events.onAnswer?.()
          return finish()
        }

        if (!preparedToolRound || !toolResultAllowance)
        {
          return fail(new Error('Prepared tool round lost its reservation'))
        }

        const toolExecution = await this.toolRounds.execute({
          model: this.model,
          round: preparedToolRound,
          allowance: toolResultAllowance,
          events,
          doomLoop,
          signal,
        })
        const { outcome } = toolExecution

        // fold all completed mutations before honoring an executor failure
        editDiffs.push(...outcome.effects.editDiffs)
        // a command can repair a flagged file w/o an edit of its own
        uncheckedWork ||=
          outcome.effects.editDiffs.length > 0 ||
          preparedToolRound.calls.some((call) => call.function.name === 'bash')
        fileChanges.push(
          ...outcome.effects.fileChanges.map((change) => ({ ...change }))
        )
        if (outcome.effects.todoChange)
        {
          todoChange.before ??= cloneTodoItems(
            outcome.effects.todoChange.before
          )
          todoChange.after = cloneTodoItems(outcome.effects.todoChange.after)
        }
        this.reliabilityStats.validationFailures +=
          outcome.reliability.validationFailures
        this.reliabilityStats.editRepairs += outcome.reliability.editRepairs

        const toolResults = [...outcome.toolResults]
        const projectRound = () =>
          this.buildRequestBudget(
            [...this.state.getMessages(), assistantMessage, ...toolResults].map(
              toModelRequestMessage
            ),
            runAnchor,
            userMessage
          )

        if (toolExecution.status === 'failed')
        {
          if (
            this.commitFailedToolRound(
              assistantMessage,
              toolResults,
              projectRound
            )
          )
          {
            cutReply.clear()
          }
          else saveSpoken()
          if (signal.aborted || this.lifecycleAbort.signal.aborted)
          {
            return finish()
          }
          return fail(toolExecution.error)
        }

        // stage the assistant call and results as one protected round before history commit
        const projectedRound = projectRound()
        if (!projectedRound.fits)
        {
          saveSpoken()
          this.lastRequestBudget = projectedRound
          return fail(
            new RequestBudgetError(
              requestBudgetOverflowCode(projectedRound),
              projectedRound
            )
          )
        }
        this.pushMessages([assistantMessage, ...toolResults])
        if (compactedDuringReserve)
        {
          doomLoop.noteCompaction(this.state.getMessages())
        }
        cutReply.clear()
        // tool progress ends any prior stall/reprompt episode
        stallNudges = 0
        reprompts = 0
        actionNudged = false

        if (outcome.aborted)
        {
          return finish('stopped')
        }
        // before the doom prompt, which can stay open for a long time
        events.onToolRound?.()
        // pause for user confirmation when the interactive loop shows a stuck pattern
        if (outcome.doomTrip && events.onDoomLoop)
        {
          this.reliabilityStats.doomLoopTrips++
          let proceed: boolean
          try
          {
            proceed = await raceAbort(
              events.onDoomLoop(describeDoomLoop(outcome.doomTrip)),
              signal
            )
          }
          catch (err)
          {
            // an abort is the expected rejection; any other host failure fails the turn
            if (signal.aborted) return finish('stopped')
            return fail(toError(err))
          }

          if (!proceed)
          {
            return finish('doom_loop_stopped')
          }
          // fresh streak required before tripping again
          doomLoop.reset()
        }
      }
    }
    catch (err)
    {
      // route host callback failures through the normal failure channel after releasing ownership
      if (terminalCallbackStarted) throw err
      if (signal.aborted || this.lifecycleAbort.signal.aborted)
      {
        return finish()
      }
      return fail(toError(err))
    }
    finally
    {
      // release the accepted turn after all callback and internal failure paths
      finalize()
    }
  }
}
