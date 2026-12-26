// src/acp/controller.ts
// own one ACP connection, one leased Coral session, and strict turn settlement

import { realpathSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { isAbsolute } from 'node:path'
import * as acp from '@agentclientprotocol/sdk/unstable'
import {
  controlOptions,
  isControl,
  readControlChange,
  SETTINGS_KEY,
} from './model-controls.js'
import {
  SessionInsights,
  INSIGHTS_KEY,
  COMPACT_KEY,
} from './session-insights.js'
import { Agent, ModelConfigurationError } from '../agent/agent.js'
import {
  SURFACE_MAX_ITERATIONS,
  type AcceptedTurn,
  type AgentEvents,
  type AgentRunOutcome,
} from '../agent/contracts.js'
import type { ListModelsOptions } from '../agent/inference-client.js'
import {
  isEmbeddingOnlyModel,
  resolvePreferredLocalModel,
} from '../config/model-controls.js'
import { coralConfigIssues } from '../config/permissions.js'
import { AgentTodoState } from '../agent/state/todos.js'
import { modelLookupKey } from '../ollama/model-name.js'
import { parseModelRef } from '../providers/model-ref.js'
import {
  createInferenceClient,
  type ListedModelsByBackend,
} from '../providers/router.js'
import {
  InteractiveSessionRuntime,
  type InteractiveLifetimeAgent,
} from '../runtime/interactive-session.js'
import { SessionPersistenceError } from '../session/errors.js'
import {
  acquireSessionLease,
  createSessionRuntimeIdentity,
  type SessionLease,
} from '../session/lease.js'
import { isSessionDirectoryGone } from '../session/resume.js'
import {
  createProviderSession,
  findSessionFile,
  loadSession,
  retryProviderSessionSave,
  saveProviderSession,
  saveProviderSessionMetadata,
  type ProviderSessionMetadataSaveInput,
  type ProviderSessionSaveInput,
} from '../session/store.js'
import type {
  ProcessSessionRuntimeIdentity,
  SessionData,
} from '../session/types.js'
import { discoverSkills, loadUserInstructions } from '../skills/discover.js'
import { recordReliability } from '../telemetry/store.js'
import type { HostedEffort, Model } from '../types/inference.js'
import type { UndoTurn } from '../types/undo.js'
import { agentsHomePath } from '../utils/agents-home.js'
import { isAbortError } from '../utils/abort.js'
import { toError } from '../utils/errors.js'
import { isPlainObject } from '../utils/guards.js'
import { revealUntrustedText } from '../utils/untrusted-text.js'
import {
  buildEffortConfigOption,
  isEffortConfigRequest,
  selectedEffort,
} from './effort-config.js'
import { coralAcpError, invalidAcpParams, boundedDiagnostic } from './errors.js'
import {
  AcpEventProjection,
  AcpIdAllocator,
  buildPlanUpdate,
} from './events.js'
import {
  availableModelNames,
  buildModelConfigOption,
  requestedModelFromConfigOption,
  selectedModelFromRequest,
} from './model-config.js'
import {
  buildProviderTurnSaveInput,
  type ProviderTurnSnapshotAgent,
} from './persistence.js'
import { normalizeAcpPrompt } from './prompt.js'
import {
  buildInteractionModes,
  buildRuntimeModeConfigOption,
  isRuntimeModeConfigRequest,
  selectedInteractionMode,
  selectedRuntimeMode,
} from './session-policy.js'
import type { CoralRuntimeMode } from './session-policy.js'

const require = createRequire(import.meta.url)
const { version: CORAL_VERSION } = require('../../package.json') as {
  version: string
}

export interface CoralAcpControllerOptions
{
  host: string
  model?: string
  think?: boolean
}

interface CoralAcpAgent
  extends InteractiveLifetimeAgent, ProviderTurnSnapshotAgent
  {
  acceptTurn(input: string): AcceptedTurn
  releaseAcceptedTurn(accepted: AcceptedTurn): boolean
  runAcceptedTurn(
    accepted: AcceptedTurn,
    events: AgentEvents,
    signal?: AbortSignal
  ): Promise<AgentRunOutcome>
  switchModel(model: string, signal?: AbortSignal): Promise<void>
  setEffort(effort: HostedEffort | undefined): void
  restoreMessages(messages: SessionData['messages']): void
  restoreUndoStack(undo?: UndoTurn[], redo?: UndoTurn[]): void
  getFrozenPrefix(): { contextWindow: number }
  forceCompactOutcome?: Agent['forceCompactOutcome']
  configureModel?: Agent['configureModel']
  getModelControls?: Agent['getModelControls']
  getIdleBudget?: Agent['getIdleBudget']
  fetchContextWindow?: Agent['fetchContextWindow']
  getContextCap?: Agent['getContextCap']
  getEstimatedTokens?: Agent['getEstimatedTokens']
}

interface CoralAcpControllerDependencies
{
  createAgent: (
    model: string,
    cwd: string,
    restored: SessionData | undefined
  ) => CoralAcpAgent
  listModels: (
    signal?: AbortSignal,
    options?: ListModelsOptions
  ) => Promise<Model[]>
  listByBackend?: (signal?: AbortSignal) => Promise<ListedModelsByBackend>
  createRuntimeIdentity: () => ProcessSessionRuntimeIdentity
  acquireLease: typeof acquireSessionLease
  createSession: typeof createProviderSession
  findSessionFile: typeof findSessionFile
  loadSession: typeof loadSession
  saveTurn: typeof saveProviderSession
  retryTurn: typeof retryProviderSessionSave
  saveMetadata: typeof saveProviderSessionMetadata
  recordTelemetry: typeof recordReliability
}

type PendingWrite =
  | { kind: 'turn'; input: ProviderSessionSaveInput }
  | { kind: 'metadata'; input: ProviderSessionMetadataSaveInput }

interface BoundSession
{
  agent: CoralAcpAgent
  modelNames: string[]
  session: SessionData
  lease: SessionLease
  runtimeIdentity: ProcessSessionRuntimeIdentity
  runtime: InteractiveSessionRuntime<CoralAcpAgent>
  ids: AcpIdAllocator
  insights?: SessionInsights
  pendingWrite?: PendingWrite
  dirtyError?: Error
  // what binding & saving had to say, told in the next or the running turn
  notices: string[]
  activeTask?: Promise<unknown>
  // set while activeTask is a turn, which may still change effort
  turnActive?: boolean
  // close and shutdown share one release per binding
  releaseTask?: Promise<void>
  // in-memory permission state; never persisted & reset on every binding
  runtimeMode: CoralRuntimeMode
  sessionToolGrants: Set<string>
  // in-memory hosted effort override; unset means the provider's config value
  effort?: HostedEffort
  // option list the client saw last, to announce a change it did not ask for
  shownOptions?: string
}

// a slow Ollama must not hold up session setup; a later turn announces the rest
const CHOICE_LOOKUP_MS = 2_000

type ControllerPhase =
  'uninitialized' | 'ready_unbound' | 'binding' | 'bound' | 'closing' | 'closed'

function canonicalDirectory(path: string): string
{
  if (!isAbsolute(path))
  {
    throw invalidAcpParams(
      `Working directory must be an absolute path: ${path}`
    )
  }
  let canonical: string
  try
  {
    // native gives the case on disk, so 'app' & 'App' are one folder on a Mac
    canonical = realpathSync.native(path)
  }
  catch
  {
    throw invalidAcpParams(`Working directory does not exist: ${path}`)
  }
  if (!statSync(canonical).isDirectory())
  {
    throw invalidAcpParams(`Working directory is not a directory: ${path}`)
  }
  return canonical
}

function assertBaselineSessionRequest(request: {
  additionalDirectories?: string[]
  mcpServers?: unknown[]
}): void
{
  if ((request.mcpServers?.length ?? 0) > 0)
    throw invalidAcpParams(
      'Client-supplied MCP servers are not supported by Coral ACP'
    )
  if ((request.additionalDirectories?.length ?? 0) > 0)
  {
    throw coralAcpError(
      'unsupported_capability',
      'Coral ACP does not support additional directories yet'
    )
  }
}

function persistenceRequestError(
  error: SessionPersistenceError
): acp.RequestError
{
  if (error.code === 'session_in_use')
  {
    return coralAcpError('session_in_use', error.message)
  }
  if (error.code === 'session_not_found')
  {
    return coralAcpError('session_not_found', error.message)
  }
  if (error.code === 'invalid_session')
  {
    return coralAcpError('invalid_session', error.message)
  }
  return coralAcpError(
    'session_persistence_failed',
    `Coral could not persist the session: ${boundedDiagnostic(error)}`
  )
}

// map a settled outcome to its stop reason when no cancel was requested
function acpStopReason(outcome: AgentRunOutcome | undefined): acp.StopReason
{
  switch (outcome?.status)
  {
    case 'completed':
      return 'end_turn'
    // ACP has no doom-loop reason; the projection already said why it stopped
    case 'iteration_limit':
    case 'doom_loop_stopped':
      return 'max_turn_requests'
    case 'cancelled':
    case 'stopped':
      return 'cancelled'
    case 'failed':
    case undefined:
      throw new Error('Coral turn ended without a settled outcome')
  }
}

function defaultCreateAgent(
  options: CoralAcpControllerOptions,
  model: string,
  cwd: string,
  restored: SessionData | undefined
): CoralAcpAgent
{
  const agentsHome = agentsHomePath()
  // ACP projects no self-check, caps rounds like exec, and, as an interactive
  // surface whose client edits files between turns, tracks file changes
  const agent = new Agent(model, options.host, cwd, {
    think: options.think ?? true,
    maxIterations: SURFACE_MAX_ITERATIONS,
    verifyEdits: false,
    trackFileChanges: true,
    mcpMode: 'off',
    // ACP has no MCP capability, including user-configured servers; an
    // explicit empty config keeps the scope from reading the user's
    mcpConfig: { servers: [], issues: [] },
    todoState: new AgentTodoState(restored?.todos),
    sessionCost: restored?.sessionCost,
    historicalUsageUnknown: Boolean(
      restored?.meta.messageCount && !restored.sessionCost
    ),
    skills: discoverSkills({ cwd, agentsHome }),
    userInstructions: loadUserInstructions(agentsHome),
  })
  if (restored)
  {
    const currentSystem = agent.getMessages()[0]!
    const restoredTail =
      restored.messages[0]?.role === 'system'
        ? restored.messages.slice(1)
        : restored.messages
    agent.restoreMessages([currentSystem, ...restoredTail])
    agent.restoreSuccessfulCompactionMetrics({
      successfulCount: restored.meta.compactionCount,
      lastCompactedAt: restored.meta.lastCompactedAt,
    })
    agent.restoreUndoStack(restored.undo, restored.redo)
  }
  return agent
}

// * connection-scoped Coral ACP session authority
export class CoralAcpController
{
  private phase: ControllerPhase = 'uninitialized'
  private clientSupportsCompaction = false
  private insightsEnabled = false
  private settingsEnabled = false
  private compactEnabled = false
  private binding?: BoundSession
  private shutdownPromise?: Promise<void>
  // a release that already detached its binding; shutdown joins it
  private releasing?: Promise<void>
  private setupTask?: Promise<unknown>
  private readonly setupAbort = new AbortController()
  private readonly dependencies: CoralAcpControllerDependencies

  constructor(
    private readonly options: CoralAcpControllerOptions,
    dependencies: Partial<CoralAcpControllerDependencies> = {}
  )
  {
    const client = createInferenceClient(options.host)
    this.dependencies = {
      createAgent: (model, cwd, restored) =>
        defaultCreateAgent(options, model, cwd, restored),
      listModels: (signal, listOptions) =>
        client.listModels(signal, listOptions),
      listByBackend: dependencies.listModels
        ? undefined
        : (signal) => client.listModelsByBackend(signal),
      createRuntimeIdentity: createSessionRuntimeIdentity,
      acquireLease: acquireSessionLease,
      createSession: createProviderSession,
      findSessionFile,
      loadSession,
      saveTurn: saveProviderSession,
      retryTurn: retryProviderSessionSave,
      saveMetadata: saveProviderSessionMetadata,
      recordTelemetry: recordReliability,
      ...dependencies,
    }
  }

  createApp(): acp.AgentApp
  {
    return acp
      .agent({ name: 'coral' })
      .onRequest(acp.methods.agent.initialize, (context) =>
        this.initialize(context.params)
      )
      .onRequest(acp.methods.agent.session.new, (context) =>
        this.runSetup(() =>
          this.newSession(
            context.params,
            context.client,
            AbortSignal.any([context.signal, this.setupAbort.signal])
          )
        )
      )
      .onRequest(acp.methods.agent.session.resume, (context) =>
        this.runSetup(() =>
          this.resumeSession(
            context.params,
            context.client,
            AbortSignal.any([context.signal, this.setupAbort.signal])
          )
        )
      )
      .onRequest(
        '_coral/compact',
        (params: unknown) =>
        {
          if (
            !isPlainObject(params) ||
            typeof params.sessionId !== 'string' ||
            Object.keys(params).some(
              (key) => key !== 'sessionId' && key !== '_meta'
            )
          )
            throw invalidAcpParams(
              'Compact expects a session id without arguments'
            )
          return params.sessionId
        },
        ({ params, client, signal }) => this.compact(params, client, signal)
      )
      .onRequest(acp.methods.agent.session.prompt, (context) =>
        this.prompt(context.params, context.client, context.signal)
      )
      .onNotification(acp.methods.agent.session.cancel, (context) =>
        this.cancel(context.params)
      )
      .onRequest(acp.methods.agent.session.close, (context) =>
        this.close(context.params)
      )
      .onRequest(acp.methods.agent.session.setConfigOption, (context) =>
        this.setConfigOption(context.params, context.signal, context.client)
      )
      .onRequest(acp.methods.agent.session.setMode, (context) =>
        this.setMode(context.params, context.signal)
      )
  }

  private async runSetup<T>(start: () => Promise<T>): Promise<T>
  {
    if (this.setupTask)
      throw coralAcpError('session_busy', 'A session is being prepared')
    const task = start()
    this.setupTask = task
    try
    {
      return await task
    }
    finally
    {
      if (this.setupTask === task) this.setupTask = undefined
    }
  }

  private initialize(request: acp.InitializeRequest): acp.InitializeResponse
  {
    if (this.phase !== 'uninitialized')
    {
      throw coralAcpError('invalid_session', 'ACP is already initialized')
    }
    this.settingsEnabled =
      request.clientCapabilities?._meta?.[SETTINGS_KEY] === 1
    this.insightsEnabled =
      request.clientCapabilities?._meta?.[INSIGHTS_KEY] === 1
    this.compactEnabled =
      this.insightsEnabled &&
      request.clientCapabilities?._meta?.[COMPACT_KEY] === 1
    this.clientSupportsCompaction = isPlainObject(
      request.clientCapabilities?.session?.compaction
    )
    this.phase = 'ready_unbound'
    return {
      protocolVersion: acp.PROTOCOL_VERSION,
      agentInfo: {
        name: 'coral',
        title: 'Coral',
        version: CORAL_VERSION,
      },
      agentCapabilities: {
        ...(this.insightsEnabled || this.settingsEnabled
          ? {
              _meta: {
                ...(this.insightsEnabled ? { [INSIGHTS_KEY]: 1 } : {}),
                ...(this.compactEnabled ? { [COMPACT_KEY]: 1 } : {}),
                ...(this.settingsEnabled ? { [SETTINGS_KEY]: 1 } : {}),
              },
            }
          : {}),
        loadSession: false,
        promptCapabilities: {},
        mcpCapabilities: {},
        sessionCapabilities: {
          resume: {},
          close: {},
        },
      },
    }
  }

  private assertReadyUnbound(): void
  {
    if (this.phase === 'uninitialized')
    {
      throw coralAcpError('invalid_session', 'ACP is not initialized')
    }
    if (this.phase === 'closing')
    {
      throw coralAcpError('session_busy', 'The ACP session is closing')
    }
    if (this.phase === 'closed')
    {
      throw coralAcpError('invalid_session', 'The ACP connection is closed')
    }
    if (this.phase !== 'ready_unbound')
    {
      throw coralAcpError('session_busy', 'An ACP session is already bound')
    }
  }

  private requireBinding(sessionId: string): BoundSession
  {
    if (this.phase === 'uninitialized')
    {
      throw coralAcpError('invalid_session', 'ACP is not initialized')
    }
    if (this.phase === 'closing')
    {
      throw coralAcpError('session_busy', 'The ACP session is closing')
    }
    if (this.phase === 'binding')
    {
      throw coralAcpError('session_busy', 'A session is being prepared')
    }
    if (this.phase !== 'bound')
    {
      throw coralAcpError(
        'session_not_bound',
        'No ACP session is currently bound'
      )
    }
    const binding = this.binding
    if (!binding || binding.session.meta.id !== sessionId)
    {
      throw coralAcpError(
        'session_not_bound',
        `Session ${sessionId} is not bound to this ACP connection`
      )
    }
    return binding
  }

  private checkListing(model: string, listing?: ListedModelsByBackend): void
  {
    if (!listing) return
    const { provider } = parseModelRef(model)
    if (provider === 'ollama')
    {
      if (listing.ollamaError) throw listing.ollamaError
      return
    }
    const error = listing.hostedErrors?.[provider]
    if (error !== undefined)
      throw coralAcpError('invalid_session', boundedDiagnostic(error))
    if (!listing.backends[provider])
      throw coralAcpError(
        'invalid_session',
        `No API key is set for ${provider}/ models`
      )
    if (
      !listing.models.some(
        (entry) => parseModelRef(entry.name).provider === provider
      )
    )
      throw coralAcpError(
        'invalid_session',
        `The ${provider}/ listing has no chat models`
      )
  }

  private async listAvailableModels(signal?: AbortSignal)
  {
    const listing = await this.dependencies.listByBackend?.(signal)
    const models =
      listing?.models ?? (await this.dependencies.listModels(signal))
    const names = availableModelNames(models)
    if (names.length === 0)
    {
      if (this.options.model) this.checkListing(this.options.model, listing)
      const errors = Object.values(listing?.hostedErrors ?? {}).map(
        boundedDiagnostic
      )
      if (listing?.ollamaError)
        errors.push(boundedDiagnostic(listing.ollamaError))
      throw coralAcpError(
        'invalid_session',
        errors.join(' ') ||
          'No chat models are available from the configured backends'
      )
    }
    return { models, names, listing }
  }

  private async modelNames(signal?: AbortSignal): Promise<string[]>
  {
    return (await this.listAvailableModels(signal)).names
  }

  private async selectedNewModel(
    models: readonly Model[],
    names: readonly string[],
    signal: AbortSignal,
    listing?: ListedModelsByBackend
  ): Promise<string>
  {
    const configured = this.options.model
    if (configured)
    {
      if (names.includes(configured)) return configured
      const { provider } = parseModelRef(configured)
      if (provider === 'ollama')
      {
        // Ollama reads a bare name as :latest, so the listed name may be longer
        const key = modelLookupKey(configured)
        const listed = names.find(
          (name) =>
            parseModelRef(name).provider === 'ollama' &&
            modelLookupKey(name) === key
        )
        if (listed) return listed
        if (!listing)
          await this.dependencies.listModels(signal, { localOnly: true })
        signal.throwIfAborted()
      }
      this.checkListing(configured, listing)
      if (isEmbeddingOnlyModel(configured))
      {
        throw invalidAcpParams(
          `Model ${configured} is an embedding model and cannot be used for chat`
        )
      }
      throw invalidAcpParams(`Unknown model: ${configured}`)
    }
    const preferred = resolvePreferredLocalModel(models)
    if (!preferred)
    {
      // surface an Ollama outage instead of silently picking a hosted or cloud model
      if (listing?.ollamaError) throw listing.ollamaError
      if (!listing)
        await this.dependencies.listModels(signal, { localOnly: true })
      signal.throwIfAborted()
      throw coralAcpError(
        'invalid_session',
        'No local Ollama chat models are installed; pull a local model or pass --model for a cloud or hosted model'
      )
    }
    return preferred
  }

  private configOptions(
    agent: CoralAcpAgent,
    names: readonly string[],
    runtimeMode: CoralRuntimeMode,
    effort: HostedEffort | undefined
  ): acp.SessionConfigOption[]
  {
    // --no-think always wins over effort, so the option would do nothing
    const effortOption =
      this.options.think === false
        ? undefined
        : buildEffortConfigOption(
            agent.getModel(),
            effort,
            this.settingsEnabled,
            agent.getModelControls?.().effortLevels
          )
    return [
      buildModelConfigOption(agent.getModel(), names),
      buildRuntimeModeConfigOption(runtimeMode),
      ...controlOptions(agent.getModelControls?.()),
      ...(effortOption ? [effortOption] : []),
    ]
  }

  // thinking & profile choices exist only once the model's limits are known
  private async loadChoices(
    agent: CoralAcpAgent,
    signal: AbortSignal
  ): Promise<void>
  {
    if (agent.getFrozenPrefix().contextWindow > 0 || !agent.fetchContextWindow)
      return
    const timeout = new AbortController()
    const timer = setTimeout(() => timeout.abort(), CHOICE_LOOKUP_MS)
    timer.unref?.()
    try
    {
      await agent.fetchContextWindow(AbortSignal.any([signal, timeout.signal]))
    }
    catch
    {
      // a slow or failed lookup does not block setup; a later turn retries
    }
    finally
    {
      clearTimeout(timer)
    }
  }

  private sessionOptions(binding: BoundSession): acp.SessionConfigOption[]
  {
    const options = this.configOptions(
      binding.agent,
      binding.modelNames,
      binding.runtimeMode,
      binding.effort
    )
    binding.shownOptions = JSON.stringify(options)
    return options
  }

  // tell the client about options that a turn or compaction filled in
  private async announceOptions(
    binding: BoundSession,
    client: acp.AgentContext
  ): Promise<void>
  {
    const shown = binding.shownOptions
    const configOptions = this.sessionOptions(binding)
    if (binding.shownOptions === shown) return
    await client
      .notify(acp.methods.client.session.update, {
        sessionId: binding.session.meta.id,
        update: { sessionUpdate: 'config_option_update', configOptions },
      })
      .catch(() => undefined)
  }

  // outside a turn there is no message a client would show
  private async tellNotices(
    binding: BoundSession,
    client: acp.AgentContext
  ): Promise<void>
  {
    const text = binding.notices.splice(0).join('\n')
    if (!text) return
    await client
      .notify(acp.methods.client.session.update, {
        sessionId: binding.session.meta.id,
        update: {
          sessionUpdate: 'agent_message_chunk',
          messageId: binding.ids.next('message'),
          content: { type: 'text', text },
        },
      })
      .catch(() => undefined)
  }

  private bind(
    session: SessionData,
    lease: SessionLease,
    runtimeIdentity: ProcessSessionRuntimeIdentity,
    agent: CoralAcpAgent,
    modelNames: readonly string[]
  ): BoundSession
  {
    const holder: { binding?: BoundSession } = {}
    const runtime = new InteractiveSessionRuntime<CoralAcpAgent>(
      {
        persist: (targetAgent, target) =>
        {
          const binding = holder.binding
          if (!binding) throw new Error('ACP session binding is unavailable')
          if (targetAgent !== agent)
          {
            throw new Error('ACP runtime attempted to persist a retired Agent')
          }
          if (!binding.pendingWrite || binding.pendingWrite.kind !== 'turn')
          {
            throw new Error('ACP turn completed without a strict save input')
          }
          if (target?.id !== binding.session.meta.id)
          {
            throw new Error('ACP runtime session binding changed during save')
          }
          const saved = this.dependencies.saveTurn(binding.pendingWrite.input)
          binding.session = saved
          binding.pendingWrite = undefined
          binding.dirtyError = undefined
          return saved.meta
        },
        recordTelemetry: (model, stats) =>
          this.dependencies.recordTelemetry(model, stats),
        onPromptChange: () =>
        {},
        onSessionChange: (meta) =>
        {
          const binding = holder.binding
          if (!binding) return
          if (meta) binding.session = { ...binding.session, meta }
        },
        onTransitionChange: () =>
        {},
      },
      agent,
      session.meta
    )
    const binding: BoundSession = {
      agent,
      modelNames: [...modelNames],
      session,
      lease,
      runtimeIdentity,
      runtime,
      ids: new AcpIdAllocator(session.meta.id),
      // the client has no other place for a rule or setting Coral ignores
      notices: coralConfigIssues(session.meta.cwd).map(revealUntrustedText),
      runtimeMode: 'approval-required',
      sessionToolGrants: new Set(),
    }
    if (this.insightsEnabled)
      binding.insights = new SessionInsights(agent, this.compactEnabled)
    holder.binding = binding
    this.binding = binding
    return binding
  }

  // a client that cancelled setup may never learn the session id, so a binding
  // that cannot be announced must not keep the connection & lease
  private async announceBinding(
    binding: BoundSession,
    client: acp.AgentContext,
    signal: AbortSignal
  ): Promise<acp.ResumeSessionResponse>
  {
    try
    {
      await this.loadChoices(binding.agent, signal)
      signal.throwIfAborted()
      await binding.insights?.publish(client, binding.session.meta.id)
      signal.throwIfAborted()
      const todos = binding.agent.getTodos()
      if (todos.length > 0)
      {
        await client
          .notify(acp.methods.client.session.update, {
            sessionId: binding.session.meta.id,
            update: buildPlanUpdate(todos),
          })
          .catch(() => undefined)
        signal.throwIfAborted()
      }
      const response = {
        modes: buildInteractionModes('default'),
        configOptions: this.sessionOptions(binding),
      }
      if (this.phase === 'binding') this.phase = 'bound'
      return response
    }
    catch (error)
    {
      await this.releaseBinding(binding)
      throw error
    }
  }

  private async newSession(
    request: acp.NewSessionRequest,
    client: acp.AgentContext,
    signal: AbortSignal
  ): Promise<acp.NewSessionResponse>
  {
    try
    {
      this.assertReadyUnbound()
      this.phase = 'binding'
      assertBaselineSessionRequest(request)
      const cwd = canonicalDirectory(request.cwd)
      const { models, names, listing } = await this.listAvailableModels(signal)
      signal.throwIfAborted()
      const model = await this.selectedNewModel(models, names, signal, listing)
      // build the Agent first so a construction failure leaves no session file
      const agent = this.dependencies.createAgent(model, cwd, undefined)
      const runtimeIdentity = this.dependencies.createRuntimeIdentity()
      let created: ReturnType<typeof createProviderSession>
      try
      {
        created = this.dependencies.createSession({
          model,
          cwd,
          runtime: runtimeIdentity,
        })
      }
      catch (error)
      {
        await agent.dispose().catch(() => undefined)
        throw error
      }
      let binding: BoundSession
      try
      {
        binding = this.bind(
          created.session,
          created.lease,
          runtimeIdentity,
          agent,
          names
        )
      }
      catch (error)
      {
        await agent.dispose().catch(() => undefined)
        await created.lease.release()
        throw error
      }
      return {
        sessionId: binding.session.meta.id,
        ...(await this.announceBinding(binding, client, signal)),
      }
    }
    catch (error)
    {
      if (this.phase === 'binding') this.phase = 'ready_unbound'
      this.throwRequestError(error, signal)
    }
  }

  private async resumeSession(
    request: acp.ResumeSessionRequest,
    client: acp.AgentContext,
    signal: AbortSignal
  ): Promise<acp.ResumeSessionResponse>
  {
    try
    {
      this.assertReadyUnbound()
      this.phase = 'binding'
      assertBaselineSessionRequest(request)
      const cwd = canonicalDirectory(request.cwd)
      const initial = this.dependencies.loadSession(request.sessionId)
      if (!initial)
      {
        const existingPath = this.dependencies.findSessionFile(
          request.sessionId
        )
        if (existingPath)
        {
          throw coralAcpError(
            'invalid_session',
            `Session ${request.sessionId} exists but cannot be read (damaged or from a newer Coral): ${revealUntrustedText(existingPath)}`
          )
        }
        throw coralAcpError(
          'session_not_found',
          `Session ${request.sessionId} was not found`
        )
      }
      // a session moves to the requested folder only when its own is gone
      if (
        !isSessionDirectoryGone(initial.meta.cwd) &&
        canonicalDirectory(initial.meta.cwd) !== cwd
      )
      {
        throw coralAcpError(
          'invalid_session',
          `Session ${request.sessionId} belongs to a different working directory`
        )
      }
      const names = await this.modelNames(signal)
      signal.throwIfAborted()
      const runtimeIdentity = this.dependencies.createRuntimeIdentity()
      const lease = this.dependencies.acquireLease(
        request.sessionId,
        runtimeIdentity
      )
      let binding: BoundSession
      let agent: CoralAcpAgent | undefined
      try
      {
        const stored = this.dependencies.loadSession(request.sessionId)
        const moved = stored && isSessionDirectoryGone(stored.meta.cwd)
        if (
          !stored ||
          (!moved && canonicalDirectory(stored.meta.cwd) !== cwd)
        )
        {
          throw coralAcpError(
            'invalid_session',
            `Session ${request.sessionId} changed while it was being resumed`
          )
        }
        // leave an unmoved session's file alone, so its saved time still says
        // when it was last used
        const session = moved
          ? this.dependencies.saveMetadata({
              sessionId: stored.meta.id,
              lease,
              runtime: runtimeIdentity,
              model: stored.meta.model,
              cwd,
              metaHint: {},
            })
          : stored
        agent = this.dependencies.createAgent(
          session.meta.model,
          session.meta.cwd,
          session
        )
        binding = this.bind(session, lease, runtimeIdentity, agent, names)
        if (moved)
        {
          binding.notices.push(
            `Moved this session from missing directory ${revealUntrustedText(stored.meta.cwd)} to ${revealUntrustedText(cwd)}.`
          )
        }
      }
      catch (error)
      {
        await agent?.dispose().catch(() => undefined)
        await lease.release()
        throw error
      }
      return await this.announceBinding(binding, client, signal)
    }
    catch (error)
    {
      if (this.phase === 'binding') this.phase = 'ready_unbound'
      this.throwRequestError(error, signal)
    }
  }

  private saveMetadataWithRecovery(
    binding: BoundSession,
    input: ProviderSessionMetadataSaveInput
  ): SessionData
  {
    try
    {
      return this.dependencies.saveMetadata(input)
    }
    catch (error)
    {
      if (
        !(error instanceof SessionPersistenceError) ||
        error.code !== 'session_not_found'
      )
      {
        throw error
      }
      // the lease is still held; rebuild the file from live in-memory state
      return this.dependencies.saveTurn({
        ...buildProviderTurnSaveInput(
          binding.agent,
          binding.session,
          binding.lease
        ),
        onNotice: (notice) => binding.notices.push(notice),
      })
    }
  }

  private recoverPendingWrite(binding: BoundSession): void
  {
    const pending = binding.pendingWrite
    if (!pending)
    {
      if (binding.dirtyError) throw binding.dirtyError
      return
    }
    try
    {
      const saved =
        pending.kind === 'turn'
          ? this.dependencies.retryTurn(pending.input)
          : this.saveMetadataWithRecovery(binding, pending.input)
      binding.session = saved
      binding.pendingWrite = undefined
      binding.dirtyError = undefined
      binding.runtime.updateCurrentSession(saved.meta)
    }
    catch (error)
    {
      binding.dirtyError = toError(error)
      throw error
    }
  }

  private async prompt(
    request: acp.PromptRequest,
    client: acp.AgentContext,
    signal: AbortSignal
  ): Promise<acp.PromptResponse>
  {
    let binding: BoundSession | undefined
    try
    {
      binding = this.requireBinding(request.sessionId)
      this.recoverPendingWrite(binding)
      if (binding.activeTask)
      {
        throw coralAcpError(
          'session_busy',
          'A Coral operation is already active'
        )
      }
      const prompt = normalizeAcpPrompt(request.prompt)
      const task = this.executePrompt(binding, prompt, client, signal)
      binding.activeTask = task
      binding.turnActive = true
      try
      {
        return await task
      }
      finally
      {
        binding.turnActive = false
        if (binding.activeTask === task) binding.activeTask = undefined
      }
    }
    catch (error)
    {
      this.throwRequestError(error)
    }
  }

  private async executePrompt(
    binding: BoundSession,
    prompt: string,
    client: acp.AgentContext,
    requestSignal: AbortSignal
  ): Promise<acp.PromptResponse>
  {
    const handle = binding.runtime.beginOperation('turn')
    if (!handle)
    {
      throw coralAcpError('session_busy', 'A Coral operation is already active')
    }
    const signal = AbortSignal.any([handle.signal, requestSignal])
    binding.insights?.beginTurn()
    await this.tellNotices(binding, client)
    const projection = new AcpEventProjection(
      {
        sessionId: binding.session.meta.id,
        cwd: binding.session.meta.cwd,
        client,
        signal,
        // the handle does not see a cancel of the request itself
        isCurrent: () =>
          !signal.aborted && binding.runtime.acceptsEvent(handle),
        getTodos: () => handle.agent.getTodos(),
        getContextWindow: () => handle.agent.getFrozenPrefix().contextWindow,
        getSessionCost: () =>
          parseModelRef(handle.agent.getModel()).provider === 'ollama'
            ? undefined
            : handle.agent.getSessionCost?.(),
        getRuntimeMode: () => binding.runtimeMode,
        sessionToolGrants: binding.sessionToolGrants,
        supportsCompaction: this.clientSupportsCompaction,
        insights: binding.insights,
      },
      binding.ids
    )

    // a refused turn settles its operation so the session is not left busy;
    // a turn whose run never started is released, not wedged
    let accepted: AcceptedTurn
    try
    {
      accepted = handle.agent.acceptTurn(prompt)
    }
    catch (error)
    {
      try
      {
        binding.runtime.completeTurn(handle)
      }
      catch
      {
        // the refusal below is the error the client needs
      }
      throw error
    }
    let failure: Error | undefined
    let outcome: AgentRunOutcome | undefined
    try
    {
      outcome = await binding.runtime.runOperation(handle, () =>
        handle.agent.runAcceptedTurn(accepted, projection.events(), signal)
      )
    }
    catch (error)
    {
      failure = toError(error)
      handle.agent.releaseAcceptedTurn(accepted)
    }

    let notificationError: Error | undefined
    try
    {
      await projection.settle()
    }
    catch (error)
    {
      notificationError = toError(error)
    }

    let saveInput: ProviderSessionSaveInput
    try
    {
      saveInput = {
        ...buildProviderTurnSaveInput(
          handle.agent,
          binding.session,
          binding.lease
        ),
        // kept on the binding, so a save that works on retry still tells it
        onNotice: (notice) => binding.notices.push(notice),
      }
    }
    catch (error)
    {
      binding.pendingWrite = undefined
      binding.dirtyError = toError(error)
      try
      {
        binding.runtime.completeTurn(handle)
      }
      catch
      {
        // preserve the original snapshot error as dirty-fault authority
      }
      throw error
    }
    binding.pendingWrite = { kind: 'turn', input: saveInput }
    try
    {
      const completion = binding.runtime.completeTurn(handle)
      if (!completion.accepted || completion.persistence !== 'saved')
      {
        throw new Error('Coral runtime did not settle the accepted turn')
      }
    }
    catch (error)
    {
      binding.dirtyError = toError(error)
      throw error
    }

    if (!notificationError)
    {
      await this.tellNotices(binding, client)
      await binding.insights?.publish(client, binding.session.meta.id)
      await this.announceOptions(binding, client)
    }
    if (notificationError)
    {
      throw acp.RequestError.internalError(
        { code: 'session_update_failed' },
        boundedDiagnostic(notificationError)
      )
    }
    // ACP requires `cancelled` once the client sent session/cancel, even when
    // the Agent had already settled or failed while stopping
    const cancelled = signal.aborted
    // a length cutoff settles as max_tokens rather than as a request error
    const lengthLimited =
      !failure &&
      outcome?.status === 'failed' &&
      outcome.reason === 'length_limit'
    if (!cancelled && !lengthLimited && (failure || projection.getAgentError()))
      throw failure ?? projection.getAgentError()
    if (!cancelled && !lengthLimited && outcome?.status === 'failed')
      throw outcome.error
    return {
      stopReason: cancelled
        ? 'cancelled'
        : lengthLimited
          ? 'max_tokens'
          : acpStopReason(outcome),
      ...(projection.getUsage() ? { usage: projection.getUsage() } : {}),
    }
  }

  private async compact(
    sessionId: string,
    client: acp.AgentContext,
    signal: AbortSignal
  )
  {
    try
    {
      const binding = this.requireBinding(sessionId)
      if (!this.compactEnabled || !binding.agent.forceCompactOutcome)
        throw coralAcpError(
          'unsupported_capability',
          'Compact was not negotiated'
        )
      if (binding.activeTask)
        throw coralAcpError('session_busy', 'Wait for Coral to finish first')
      this.recoverPendingWrite(binding)
      const task = this.compactIdle(binding, client, signal)
      binding.activeTask = task
      try
      {
        return await task
      }
      finally
      {
        if (binding.activeTask === task) binding.activeTask = undefined
      }
    }
    catch (error)
    {
      return this.throwRequestError(error)
    }
  }

  private async compactIdle(
    binding: BoundSession,
    client: acp.AgentContext,
    signal: AbortSignal
  )
  {
    const handle = binding.runtime.beginOperation('command')
    if (!handle)
      throw coralAcpError('session_busy', 'Wait for Coral to finish first')
    binding.insights?.beginTurn()
    let saveFailed = false
    const sessionId = binding.session.meta.id
    const compactionId = binding.ids.next('compaction')
    const report = (status: 'completed' | 'failed', text: string) =>
      this.clientSupportsCompaction
        ? client
            .notify(acp.methods.client.session.update, {
              sessionId,
              update: {
                sessionUpdate: 'compaction_update',
                compactionId,
                status,
                ...(status === 'failed'
                  ? { error: text }
                  : { summary: [{ type: 'text' as const, text }] }),
              },
            })
            .catch(() => undefined)
        : Promise.resolve()
    try
    {
      const outcome = await binding.runtime.runOperation(handle, () =>
        handle.agent.forceCompactOutcome!(
          AbortSignal.any([handle.signal, signal])
        )
      )
      const { status } = outcome
      if (status === 'replaced')
      {
        const { result } = outcome
        try
        {
          binding.pendingWrite = {
            kind: 'turn',
            input: {
              ...buildProviderTurnSaveInput(
                handle.agent,
                binding.session,
                binding.lease
              ),
              onNotice: (notice) => binding.notices.push(notice),
            },
          }
          if (!binding.runtime.saveOperation(handle))
            throw new Error('Could not save compacted history')
        }
        catch (error)
        {
          saveFailed = true
          binding.pendingWrite = undefined
          if (!outcome.rollback()) binding.dirtyError = toError(error)
          throw error
        }
        binding.insights?.record(result.type, result, true)
        await report(
          'completed',
          `History summarized manually (~${result.beforeTokens} to ~${result.afterTokens} tokens)`
        )
        return { status: 'saved' }
      }
      if (status === 'failed')
      {
        const detail = outcome.error.trim()
          ? boundedDiagnostic(outcome.error)
          : 'Coral could not summarize the conversation'
        throw new Error(detail)
      }
      binding.insights?.record(status, undefined, true)
      return { status }
    }
    catch (error)
    {
      binding.insights?.record('failed', undefined, true)
      const reason = saveFailed
        ? 'Saving failed. The previous conversation is still on disk.'
        : boundedDiagnostic(error) || 'Compaction failed'
      await report('failed', reason)
      if (saveFailed) throw coralAcpError('session_persistence_failed', reason)
      throw error
    }
    finally
    {
      binding.runtime.finishCommand(handle)
      if (!binding.dirtyError)
      {
        await binding.insights?.publish(client, sessionId)
        await this.announceOptions(binding, client)
      }
    }
  }

  private cancel(request: acp.CancelNotification): void
  {
    const binding = this.binding
    if (!binding || binding.session.meta.id !== request.sessionId) return
    binding.runtime.abortActive()
  }

  private async close(request: acp.CloseSessionRequest): Promise<void>
  {
    try
    {
      const binding = this.requireBinding(request.sessionId)
      this.phase = 'closing'
      binding.runtime.abortActive()
      await binding.activeTask?.catch(() => undefined)
      let persistenceError: Error | undefined
      try
      {
        this.recoverPendingWrite(binding)
      }
      catch (error)
      {
        persistenceError = toError(error)
      }
      try
      {
        await this.releaseBinding(binding)
      }
      finally
      {
        // a shutdown that started meanwhile owns the final phase
        if (!this.shutdownPromise) this.phase = 'ready_unbound'
      }
      if (persistenceError) throw persistenceError
    }
    catch (error)
    {
      this.throwRequestError(error)
    }
  }

  private async setConfigOption(
    request: acp.SetSessionConfigOptionRequest,
    requestSignal: AbortSignal,
    client: acp.AgentContext
  ): Promise<acp.SetSessionConfigOptionResponse>
  {
    try
    {
      const binding = this.requireBinding(request.sessionId)
      this.recoverPendingWrite(binding)
      // runtime mode can still change at approval time
      if (isRuntimeModeConfigRequest(request))
        return this.setRuntimeMode(binding, request, requestSignal)
      // each model request reads effort afresh, so a turn can take a change; a
      // model switch or a compaction still refuses it
      const setsEffort = isEffortConfigRequest(request)
      if (binding.activeTask && !(setsEffort && binding.turnActive))
      {
        throw coralAcpError(
          'session_busy',
          'Session configuration is available only while Coral is idle'
        )
      }
      if (setsEffort) return this.setEffort(binding, request, requestSignal)
      const task = this.executeSetConfigOption(
        binding,
        request,
        requestSignal
      ).then(async (result) =>
      {
        if (!requestSignal.aborted)
          await binding.insights?.publish(client, request.sessionId)
        return result
      })
      binding.activeTask = task
      try
      {
        return await task
      }
      finally
      {
        if (binding.activeTask === task) binding.activeTask = undefined
      }
    }
    catch (error)
    {
      return this.throwRequestError(error, requestSignal)
    }
  }

  private async selectedConfigModel(
    request: acp.SetSessionConfigOptionRequest,
    names: readonly string[],
    signal: AbortSignal,
    listing?: ListedModelsByBackend
  ): Promise<string>
  {
    const requested = requestedModelFromConfigOption(request)
    if (!names.includes(requested)) this.checkListing(requested, listing)
    if (
      !listing &&
      !names.includes(requested) &&
      parseModelRef(requested).provider === 'ollama'
    )
    {
      // surface an Ollama outage instead of reporting a local model as unknown
      await this.dependencies.listModels(signal, { localOnly: true })
      signal.throwIfAborted()
    }
    return selectedModelFromRequest(request, names)
  }

  private async executeSetConfigOption(
    binding: BoundSession,
    request: acp.SetSessionConfigOptionRequest,
    requestSignal: AbortSignal
  ): Promise<acp.SetSessionConfigOptionResponse>
  {
    const handle = binding.runtime.beginOperation('command')
    if (!handle)
    {
      throw coralAcpError(
        'session_busy',
        'Model configuration is available only while Coral is idle'
      )
    }
    const signal = AbortSignal.any([handle.signal, requestSignal])
    try
    {
      const configOptions = await binding.runtime.runOperation(
        handle,
        async () =>
        {
          const { names, listing } = await this.listAvailableModels(signal)
          const agent = handle.agent
          const model = isControl(request.configId)
            ? agent.getModel()
            : await this.selectedConfigModel(request, names, signal, listing)
          binding.modelNames = [...names]
          const changed = model !== agent.getModel()
          const hasSettings = request._meta?.[SETTINGS_KEY] !== undefined
          if (hasSettings && !this.settingsEnabled)
            throw invalidAcpParams('Model settings were not negotiated')
          // picking the current model again w/o settings changes nothing
          if (!changed && !hasSettings && !isControl(request.configId))
          {
            await this.loadChoices(agent, signal)
            signal.throwIfAborted()
            return this.sessionOptions(binding)
          }
          if (
            agent.configureModel &&
            (isControl(request.configId) ||
              this.settingsEnabled ||
              this.insightsEnabled)
          )
          {
            const controls = readControlChange(
              request,
              model,
              agent.getModelControls?.()
            )
            if (controls.effort) this.assertEffortApplies()
            try
            {
              await agent.configureModel(
                model,
                { ...controls, canCompact: this.compactEnabled },
                signal
              )
            }
            catch (error)
            {
              signal.throwIfAborted()
              // backend lookup failures stay ordinary errors
              if (error instanceof ModelConfigurationError)
              {
                throw invalidAcpParams(boundedDiagnostic(error))
              }
              throw error
            }
            // only a settings bundle speaks for effort; otherwise the choice
            // holds for the session
            if (hasSettings)
            {
              binding.effort = controls.effort
              agent.setEffort(controls.effort)
            }
          }
          else if (isControl(request.configId))
            throw invalidAcpParams('This model does not support local controls')
          else
          {
            await agent.switchModel(model, signal)
            // the switch holds from here on, so a cancel must still save it
            await this.loadChoices(agent, signal)
          }
          if (!changed) return this.sessionOptions(binding)
          const input: ProviderSessionMetadataSaveInput = {
            sessionId: binding.session.meta.id,
            lease: binding.lease,
            runtime: binding.runtimeIdentity,
            model,
            cwd: handle.agent.getCwd(),
            metaHint: {
              createdAt: binding.session.meta.createdAt,
              title: binding.session.meta.title,
              compactionCount: handle.agent.getCompactionCount(),
              lastCompactedAt: handle.agent.getLastCompactedAt() ?? undefined,
            },
          }
          binding.pendingWrite = { kind: 'metadata', input }
          try
          {
            const saved = this.saveMetadataWithRecovery(binding, input)
            binding.session = saved
            binding.pendingWrite = undefined
            binding.dirtyError = undefined
            binding.runtime.updateCurrentSession(saved.meta)
          }
          catch (error)
          {
            binding.dirtyError = toError(error)
            throw error
          }
          return this.sessionOptions(binding)
        }
      )
      return { configOptions }
    }
    catch (error)
    {
      if (signal.aborted && isAbortError(error))
      {
        throw acp.RequestError.requestCancelled()
      }
      throw error
    }
    finally
    {
      binding.runtime.finishCommand(handle)
    }
  }

  // synchronous so it cannot interleave w/ the turn or command it runs beside
  private setRuntimeMode(
    binding: BoundSession,
    request: acp.SetSessionConfigOptionRequest,
    requestSignal: AbortSignal
  ): acp.SetSessionConfigOptionResponse
  {
    requestSignal.throwIfAborted()
    binding.runtimeMode = selectedRuntimeMode(request)
    // going back to asking for every call takes earlier always-allow answers back
    if (binding.runtimeMode === 'approval-required')
      binding.sessionToolGrants.clear()
    return {
      configOptions: this.sessionOptions(binding),
    }
  }

  private assertEffortApplies(): void
  {
    if (this.options.think === false)
      throw invalidAcpParams(
        'Reasoning effort is not available because Coral was started with --no-think'
      )
  }

  // synchronous for the same reason; the next model request uses the new value
  private setEffort(
    binding: BoundSession,
    request: acp.SetSessionConfigOptionRequest,
    requestSignal: AbortSignal
  ): acp.SetSessionConfigOptionResponse
  {
    requestSignal.throwIfAborted()
    this.assertEffortApplies()
    const effort = selectedEffort(
      request,
      binding.agent.getModel(),
      this.settingsEnabled,
      binding.agent.getModelControls?.().effortLevels,
      binding.effort
    )
    binding.effort = effort
    binding.agent.setEffort(effort)
    return {
      configOptions: this.sessionOptions(binding),
    }
  }

  private async setMode(
    request: acp.SetSessionModeRequest,
    requestSignal: AbortSignal
  ): Promise<acp.SetSessionModeResponse>
  {
    let binding: BoundSession | undefined
    try
    {
      binding = this.requireBinding(request.sessionId)
      this.recoverPendingWrite(binding)
      if (binding.activeTask)
      {
        throw coralAcpError(
          'session_busy',
          'Session mode is available only while Coral is idle'
        )
      }
      const task = this.executeSetMode(binding, request, requestSignal)
      binding.activeTask = task
      try
      {
        return await task
      }
      finally
      {
        if (binding.activeTask === task) binding.activeTask = undefined
      }
    }
    catch (error)
    {
      return this.throwRequestError(error, requestSignal)
    }
  }

  private async executeSetMode(
    binding: BoundSession,
    request: acp.SetSessionModeRequest,
    requestSignal: AbortSignal
  ): Promise<acp.SetSessionModeResponse>
  {
    const handle = binding.runtime.beginOperation('command')
    if (!handle)
    {
      throw coralAcpError(
        'session_busy',
        'Session mode is available only while Coral is idle'
      )
    }
    const signal = AbortSignal.any([handle.signal, requestSignal])
    try
    {
      signal.throwIfAborted()
      selectedInteractionMode(request.modeId)
      return {}
    }
    catch (error)
    {
      if (signal.aborted && isAbortError(error))
      {
        throw acp.RequestError.requestCancelled()
      }
      throw error
    }
    finally
    {
      binding.runtime.finishCommand(handle)
    }
  }

  private releaseBinding(binding: BoundSession): Promise<void>
  {
    if (binding.releaseTask) return binding.releaseTask
    const task = this.releaseDetachedBinding(binding)
    binding.releaseTask = task
    this.releasing = task.catch(() => undefined)
    return task
  }

  private async releaseDetachedBinding(binding: BoundSession): Promise<void>
  {
    if (this.binding === binding) this.binding = undefined
    let runtimeError: unknown
    try
    {
      await binding.runtime.shutdown()
    }
    catch (error)
    {
      runtimeError = error
    }

    try
    {
      await binding.lease.release()
    }
    catch (leaseError)
    {
      if (runtimeError)
      {
        throw new AggregateError(
          [runtimeError, leaseError],
          'ACP session runtime and lease cleanup failed',
          { cause: leaseError }
        )
      }
      throw leaseError
    }
    if (runtimeError) throw runtimeError
  }

  shutdown(): Promise<void>
  {
    this.shutdownPromise ??= this.shutdownInternal()
    return this.shutdownPromise
  }

  private async shutdownInternal(): Promise<void>
  {
    if (this.phase === 'closed') return
    this.phase = 'closing'
    this.setupAbort.abort()
    await this.setupTask?.catch(() => undefined)
    const binding = this.binding
    let persistenceError: Error | undefined
    try
    {
      if (binding)
      {
        binding.runtime.abortActive()
        await binding.activeTask?.catch(() => undefined)
        try
        {
          this.recoverPendingWrite(binding)
        }
        catch (error)
        {
          persistenceError = toError(error)
        }
        await this.releaseBinding(binding)
      }
      // session/close may have detached its binding and still be releasing it
      else await this.releasing
    }
    finally
    {
      this.phase = 'closed'
    }
    if (persistenceError) throw persistenceError
  }

  private throwRequestError(error: unknown, signal?: AbortSignal): never
  {
    if (error instanceof acp.RequestError) throw error
    if (error instanceof SessionPersistenceError)
    {
      throw persistenceRequestError(error)
    }
    if (signal?.aborted && isAbortError(error))
    {
      throw acp.RequestError.requestCancelled()
    }
    throw acp.RequestError.internalError(
      { code: 'coral_internal_error' },
      boundedDiagnostic(error)
    )
  }
}
