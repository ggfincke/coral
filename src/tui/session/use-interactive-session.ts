// src/tui/session/use-interactive-session.ts
// own the interactive Agent, session, prompt, model, permission, and shutdown lifetime

import { isSessionDirectory } from '../../session/resume.js'
import { useCallback, useEffect, useRef, useState } from 'react'
import { ModelConfigurationError, type Agent } from '../../agent/agent.js'
import { ProjectWatcher } from '../../agent/watcher.js'
import { resolveMcpConfig } from '../../config/mcp.js'
import type { OllamaThinkingLevel } from '../../ollama/metadata.js'
import { createInferenceClient } from '../../providers/router.js'
import type { ActiveMcpMode } from '../../mcp/types.js'
import { SessionPersistenceError } from '../../session/errors.js'
import { loadSession, renameSession } from '../../session/store.js'
import type { SessionData, SessionMeta } from '../../session/types.js'
import { recordReliability } from '../../telemetry/store.js'
import type { ThinkingMode } from '../../types/inference.js'
import type { TodoItem } from '../../types/todo.js'
import type { SessionCostSnapshot } from '../../types/session-cost.js'
import { toErrorMessage } from '../../utils/errors.js'
import {
  createShutdownCoordinator,
  registerSignalHandlers,
} from '../shell/shutdown.js'
import {
  InteractiveSessionRuntime,
  type ActivePrompt,
  type LifecycleChangeResult,
  type LifecycleTransitionSnapshot,
  type OperationCompletion,
  type OperationHandle,
  type PromptRequest,
  type PromptSettlement,
  type SessionSaveResult,
  type ToolApprovalRequest,
  type ToolApprovalResult,
  type ToolGrantPersistence,
} from './interactive-runtime.js'
import type { ProjectFileSuggestions } from '../prompt/file-suggestions.js'
import { ProjectFileCatalog } from './project-file-catalog.js'
import {
  buildPrimaryAgent,
  forkAgentSession,
  type ForkSessionResult,
  persistAgentSession,
  SessionTitleGenerator,
} from './agent-session.js'

export interface InteractiveSessionView
{
  restoreSession: (session: SessionData, agent: Agent) => void
  clearSession: () => void
  resetTokenUsage: (estimatedTokens: number) => void
}

export interface UseInteractiveSessionOptions
{
  model?: string
  cwd?: string
  host: string
  think: boolean
  thinking?: OllamaThinkingLevel
  initialYolo: boolean
  initialSession: SessionData | null
  exit: () => void
  view: InteractiveSessionView
  // persistent tool grants for the workspace of the Agent asking
  toolGrants?: (agent: Agent) => ToolGrantPersistence
}

export interface TurnCompletion extends OperationCompletion
{
  // the store refused this snapshot as one it would not load back; set once
  // per run of refusals so the transcript names the cause a single time
  saveRefused: boolean
  // why a failed save failed, in the store's own words
  saveFailure?: string
  // the session this conversation left for a new one, since another process
  // changed its file
  copiedFrom?: string
  // non-fatal notices from saving, such as an oversized undo turn
  saveNotices?: string[]
}

export type PermissionTransitionResult =
  | { status: 'changed' }
  | { status: 'unchanged' }
  | { status: 'busy' }
  | { status: 'aborted' }
  | { status: 'stale' }
  | { status: 'error'; error: unknown; committed: boolean }

export type ModelTransitionResult =
  | { status: 'changed'; persistence: SessionSaveResult }
  | Exclude<LifecycleChangeResult, { status: 'changed' }>

export interface LaunchConfigError
{
  generation: number
  message: string
}

export interface InteractiveSession
{
  agent: Agent | null
  activeModel: string
  yolo: boolean
  contextWindow: number
  launchConfigError: LaunchConfigError | null
  transition: LifecycleTransitionSnapshot | null
  activePrompt: ActivePrompt | null
  sessionLabelId: string | null
  todos: TodoItem[]
  sessionCost: SessionCostSnapshot | null
  refreshProjectFiles: (cwd: string) => Promise<ProjectFileSuggestions>
  activateModel: (
    model: string,
    restored: SessionData | null
  ) => Promise<ModelTransitionResult>
  switchModel: (
    model: string,
    owner?: OperationHandle<Agent>
  ) => Promise<ModelTransitionResult>
  setThinking: (
    thinking: ThinkingMode | undefined,
    owner?: OperationHandle<Agent>
  ) => Promise<LifecycleChangeResult>
  resumeSession: (id: string, owner?: OperationHandle<Agent>) => boolean
  forkSessionAtTurn: (
    startIndex: number,
    owner: OperationHandle<Agent>
  ) => ForkSessionResult
  saveOperationSession: (handle: OperationHandle<Agent>) => SessionSaveResult
  renameCurrentSession: (title: string) => boolean
  clearCurrentSession: () => void
  resetTokenUsage: () => void
  setPermissionMode: (
    yolo: boolean,
    owner?: OperationHandle<Agent>
  ) => Promise<PermissionTransitionResult>
  beginOperation: (kind: 'turn' | 'command') => OperationHandle<Agent> | null
  acceptsEvent: (handle: OperationHandle<Agent>) => boolean
  // still true while an interrupted operation settles
  isCurrentOperation: (handle: OperationHandle<Agent>) => boolean
  acceptsCommandEvent: (handle: OperationHandle<Agent>) => boolean
  acceptsCommandTerminal: (handle: OperationHandle<Agent>) => boolean
  requestPrompt: (
    handle: OperationHandle<Agent>,
    prompt: PromptRequest
  ) => Promise<PromptSettlement>
  // grant-aware tool approval; consults & records session-scoped grants
  requestToolApproval: (
    handle: OperationHandle<Agent>,
    request: ToolApprovalRequest
  ) => Promise<ToolApprovalResult>
  settlePrompt: (id: number, settlement: PromptSettlement) => boolean
  // drop a session grant after its persistent grant is revoked
  forgetSessionToolGrant: (toolName: string) => void
  // drop every session grant; returns how many there were
  clearSessionToolGrants: () => number
  checkpointTurn: (handle: OperationHandle<Agent>) => SessionMeta | null
  completeTurn: (handle: OperationHandle<Agent>) => TurnCompletion
  finishCommand: (handle: OperationHandle<Agent>) => boolean
  runOperation: <T>(
    handle: OperationHandle<Agent>,
    work: () => Promise<T> | T
  ) => Promise<T>
  abortActive: () => boolean
  hasActiveOperation: () => boolean
  getSessionTitle: () => string | undefined
  getSessionId: () => string | null
  isYolo: () => boolean
  isAcceptingTransitions: () => boolean
  shutdown: () => Promise<void>
}

// persist through the store & remember why the latest save failed, & whether it
// was refused as a snapshot the codec would not load back; a success re-arms it
class SaveRefusalTracker
{
  failure?: string
  private refused = false
  private claimed = false
  // new session id -> the one it left, until a turn or the exit says so
  private readonly moves = new Map<string, string>()
  private notices: string[] = []
  private titleGenerator?: SessionTitleGenerator

  setTitleGenerator(generator: SessionTitleGenerator): void
  {
    this.titleGenerator = generator
  }

  // mid-turn checkpoints stay silent & leave refusal/notice state for the
  // settled save; a split to a new id still carries over to turn end
  readonly persistCheckpoint = (
    agent: Agent,
    target: SessionMeta | null
  ): SessionMeta | null =>
  {
    const saved = persistAgentSession(agent, target, undefined, undefined, {
      checkpoint: true,
    })
    if (saved && target && saved.id !== target.id)
    {
      this.moves.set(saved.id, this.claimMove(target.id) ?? target.id)
    }
    return saved
  }

  readonly persist = (
    agent: Agent,
    target: SessionMeta | null
  ): SessionMeta | null =>
  {
    this.refused = false
    this.failure = undefined
    this.notices = []
    const saved = persistAgentSession(
      agent,
      target,
      (error) =>
      {
        this.failure = toErrorMessage(error)
        this.refused =
          error instanceof SessionPersistenceError &&
          error.code === 'invalid_snapshot'
      },
      (notice) => this.notices.push(notice),
      this.titleGenerator
        ? {
            isGeneratedTitle: (id, title) =>
              this.titleGenerator!.isGeneratedTitle(id, title),
            onTitleReset: (id) => this.titleGenerator!.reset(id),
          }
        : undefined
    )
    if (saved) this.claimed = false
    if (saved && target && saved.id !== target.id)
    {
      this.moves.set(saved.id, this.claimMove(target.id) ?? target.id)
    }
    return saved
  }

  claimNotices(): string[]
  {
    const current = this.notices
    this.notices = []
    return current
  }

  // the session that `id` was split from, told once
  claimMove(id: string): string | undefined
  {
    const from = this.moves.get(id)
    this.moves.delete(id)
    return from
  }

  // what the user has not been told by the time Coral exits
  exitNotices(): string[]
  {
    const notices = [
      ...[...this.moves].map(
        ([to, from]) =>
          `Another Coral process changed session ${from}, so your conversation was saved as session ${to}.`
      ),
      ...this.notices,
    ]
    return this.failure
      ? [...notices, `Session save failed on exit: ${this.failure}`]
      : notices
  }

  // another conversation has not been told about its own refusals yet
  forgetRefusals(): void
  {
    this.refused = false
    this.claimed = false
  }

  // true once for the first refused save after a success
  claimRefusal(): boolean
  {
    if (!this.refused || this.claimed) return false
    this.claimed = true
    return true
  }
}

// stderr shares the screen with the UI, so wait until it has been torn down
function reportAtExit(message: string): void
{
  process.once('exit', () => process.stderr.write(`${message}\n`))
}

function activeMcpMode(yolo: boolean): ActiveMcpMode
{
  return yolo ? 'yolo' : 'ask'
}

export function useInteractiveSession(
  options: UseInteractiveSessionOptions
): InteractiveSession
{
  const [mcpConfig] = useState(resolveMcpConfig)
  // one shared transport for every primary Agent this hook builds; the Agent
  // owns it, subagents inherit it, and background titles reuse the same one
  const [inferenceClient] = useState(() => createInferenceClient(options.host))
  // launch --thinking applies only to the first selected primary Agent
  const pendingLaunchThinkingRef = useRef<OllamaThinkingLevel | undefined>(
    options.model || !options.think ? undefined : options.thinking
  )
  const [initialAgent] = useState(() =>
  {
    if (!options.model) return null
    return buildPrimaryAgent({
      model: options.model,
      host: options.host,
      cwd: options.initialSession?.meta.cwd ?? options.cwd,
      think: options.think ? (options.thinking ?? true) : false,
      mcpMode: activeMcpMode(options.initialYolo),
      mcpConfig,
      restored: options.initialSession,
      inferenceClient,
    })
  })
  const [agent, setAgent] = useState<Agent | null>(initialAgent)
  const [sessionCost, setSessionCost] = useState<SessionCostSnapshot | null>(
    () => initialAgent?.getSessionCost() ?? null
  )
  const [activeModel, setActiveModel] = useState(
    options.model ?? options.initialSession?.meta.model ?? ''
  )
  const [yolo, setYolo] = useState(options.initialYolo)
  const [contextWindow, setContextWindow] = useState(0)
  const [launchConfigError, setLaunchConfigError] =
    useState<LaunchConfigError | null>(null)
  const blockedWindowLookupRef = useRef<{
    agent: Agent
    generation: number
  } | null>(null)
  const [transition, setTransition] =
    useState<LifecycleTransitionSnapshot | null>(null)
  const [activePrompt, setActivePrompt] = useState<ActivePrompt | null>(null)
  const [sessionMeta, setSessionMeta] = useState<SessionMeta | null>(
    options.initialSession?.meta ?? null
  )
  const [todos, setTodos] = useState<TodoItem[]>(initialAgent?.getTodos() ?? [])
  const yoloRef = useRef(yolo)
  const viewRef = useRef(options.view)
  const [saveRefusals] = useState(() => new SaveRefusalTracker())
  const contextWindowRef = useRef(contextWindow)
  const closingRef = useRef(false)
  const closeRuntimeRef = useRef<Promise<void> | null>(null)
  const [projectFileCatalog] = useState(() => new ProjectFileCatalog())
  const projectWatcherRef = useRef<ProjectWatcher | null>(null)
  const watcherCleanups = useRef(new Set<Promise<void>>())
  const retireProjectWatcher = useCallback(
    (watcher = projectWatcherRef.current): Promise<void> =>
    {
      if (!watcher) return Promise.resolve()
      if (projectWatcherRef.current === watcher)
        projectWatcherRef.current = null
      const cleanup = watcher.dispose()
      watcherCleanups.current.add(cleanup)
      const untrack = () => watcherCleanups.current.delete(cleanup)
      void cleanup.then(untrack, untrack)
      return cleanup
    },
    []
  )

  const [runtime] = useState(
    () =>
      new InteractiveSessionRuntime<Agent>(
        {
          persist: saveRefusals.persist,
          persistCheckpoint: saveRefusals.persistCheckpoint,
          recordTelemetry: (model, stats) => recordReliability(model, stats),
          onPromptChange: setActivePrompt,
          onSessionChange: setSessionMeta,
          onTransitionChange: setTransition,
          toolGrants: options.toolGrants,
        },
        initialAgent,
        options.initialSession?.meta ?? null
      )
  )

  // one-shot background titles ride the shared client; failures stay silent
  const [titleGenerator] = useState(() =>
  {
    const generator = new SessionTitleGenerator({
      client: inferenceClient,
      isActiveSession: (id) => runtime.getSessionId() === id,
      applyTitle: (id, title) =>
      {
        const renamed = renameSession(
          id,
          title,
          runtime.getSessionMeta()?.updatedAt
        )
        if (renamed) runtime.updateCurrentSession(renamed)
      },
      // a settlement that lands inside the next turn leaves the save to that
      // turn's completion instead of writing a mid-turn snapshot
      onSettled: (id) =>
      {
        if (runtime.getSessionId() === id && !runtime.hasActiveOperation())
          runtime.saveCurrent()
      },
    })
    saveRefusals.setTitleGenerator(generator)
    return generator
  })

  const fetchContextWindow = useCallback(
    (target: Agent) =>
    {
      const generation = runtime.getGeneration()
      void target
        .fetchContextWindow()
        .then((size) =>
        {
          if (size > 0 && runtime.isCurrentAgent(target, generation))
          {
            blockedWindowLookupRef.current = null
            setContextWindow(size)
            setLaunchConfigError(null)
          }
        })
        .catch((error: unknown) =>
        {
          if (
            !(error instanceof ModelConfigurationError) ||
            !runtime.isCurrentAgent(target, generation)
          )
          {
            return
          }
          const blocked = blockedWindowLookupRef.current
          if (blocked?.agent === target && blocked.generation === generation)
          {
            return
          }
          blockedWindowLookupRef.current = { agent: target, generation }
          setLaunchConfigError({
            generation,
            message: toErrorMessage(error),
          })
        })
    },
    [runtime]
  )

  const persistCurrent = useCallback((): SessionSaveResult =>
  {
    const current = runtime.getAgent()
    if (!current || closingRef.current || runtime.isClosing())
      return { status: 'stale' }
    if (current.getMessageCount() === 0 && !runtime.getSessionId())
      return { status: 'empty' }
    const saved = runtime.saveCurrent()
    return saved ? { status: 'saved', id: saved.id } : { status: 'error' }
  }, [runtime])

  const adoptAgent = useCallback(
    (
      createAgent: () => Agent,
      restored: SessionData | null,
      preserveCommand = false,
      owner?: OperationHandle<Agent>
    ): boolean =>
    {
      if (closingRef.current || runtime.isClosing()) return false
      const transition = runtime.beginTransition(
        restored ? 'session' : 'model',
        owner
      )
      if (!transition) return false
      void titleGenerator.cancel()

      let nextAgent: Agent
      try
      {
        nextAgent = createAgent()
      }
      catch (error)
      {
        runtime.finishTransition(transition)
        throw error
      }

      saveRefusals.forgetRefusals()
      const previous = runtime.getAgent()
      const watcherCleanup = retireProjectWatcher()
      if (previous && previous.getCwd() !== nextAgent.getCwd())
      {
        projectFileCatalog.invalidate()
      }
      const cleanup = runtime.replaceAgent(nextAgent, restored?.meta ?? null, {
        preserveCommand,
      })
      runtime.markTransitionCommitted(transition)
      const transitionTask = Promise.all([cleanup, watcherCleanup]).then(
        () => undefined
      )
      void runtime
        .trackTransition(transition, transitionTask)
        .catch(() => undefined)
      setTodos(nextAgent.getTodos())
      setAgent(nextAgent)
      setSessionCost(nextAgent.getSessionCost())
      setActiveModel(nextAgent.getModel())
      blockedWindowLookupRef.current = null
      setLaunchConfigError(null)
      setContextWindow(0)
      if (restored) viewRef.current.restoreSession(restored, nextAgent)
      else viewRef.current.resetTokenUsage(nextAgent.getEstimatedTokens())
      fetchContextWindow(nextAgent)
      return true
    },
    [
      fetchContextWindow,
      projectFileCatalog,
      retireProjectWatcher,
      runtime,
      saveRefusals,
      titleGenerator,
    ]
  )

  const updateModel = useCallback(
    (
      change: { model: string } | { thinking: ThinkingMode | undefined },
      owner?: OperationHandle<Agent>
    ): Promise<ModelTransitionResult> =>
    {
      if (owner && !runtime.acceptsCommandEvent(owner))
      {
        return Promise.resolve({
          status: owner.signal.aborted ? 'aborted' : 'stale',
        })
      }
      const target = runtime.getAgent()
      if (!target || closingRef.current || runtime.isClosing())
        return Promise.resolve({ status: 'stale' })
      if (
        'model' in change
          ? target.getModel() === change.model
          : target.getModelControls().thinking === change.thinking &&
            target.getFrozenPrefix().contextWindow > 0
      )
        return Promise.resolve({ status: 'unchanged' })

      const transition = runtime.beginTransition('model', owner)
      if (!transition)
      {
        return Promise.resolve({
          status: owner?.signal.aborted ? 'aborted' : 'busy',
        })
      }
      const generation = runtime.getGeneration()
      void titleGenerator.cancel()

      const task: Promise<ModelTransitionResult> = (async () =>
      {
        await titleGenerator.cancel()
        if (transition.signal.aborted) return { status: 'aborted' }
        try
        {
          if ('model' in change)
            await target.switchModel(change.model, transition.signal)
          else
            await target.configureModel(
              target.getModel(),
              {
                thinking: change.thinking,
                contextProfile: target.getModelControls().contextProfile,
                inheritedContextProfile: true,
              },
              transition.signal
            )
        }
        catch (error)
        {
          if (transition.signal.aborted) return { status: 'aborted' }
          throw error
        }
        if (closingRef.current || !runtime.isCurrentAgent(target, generation))
        {
          return { status: 'stale' }
        }
        setActiveModel(target.getModel())
        blockedWindowLookupRef.current = null
        setLaunchConfigError(null)
        setContextWindow(target.getFrozenPrefix().contextWindow)
        runtime.markTransitionCommitted(transition)
        const persistence: SessionSaveResult =
          'model' in change ? persistCurrent() : { status: 'empty' }
        fetchContextWindow(target)
        return { status: 'changed', persistence }
      })()
      return runtime.trackTransition(transition, task)
    },
    [fetchContextWindow, persistCurrent, runtime, titleGenerator]
  )

  const switchModel = useCallback<InteractiveSession['switchModel']>(
    (model, owner) => updateModel({ model }, owner),
    [updateModel]
  )
  const setThinking = useCallback<InteractiveSession['setThinking']>(
    (thinking, owner) => updateModel({ thinking }, owner),
    [updateModel]
  )

  // every primary Agent built after mount shares one host, think lock, MCP
  // mode source, MCP config, and inference client; launch thinking is passed
  // only for the first selected Agent
  const buildAgent = useCallback(
    (
      model: string,
      cwd: string | undefined,
      restored: SessionData | null,
      launchThinking?: OllamaThinkingLevel
    ) =>
      buildPrimaryAgent({
        model,
        host: options.host,
        cwd,
        think: options.think ? (launchThinking ?? true) : false,
        mcpMode: activeMcpMode(yoloRef.current),
        mcpConfig,
        restored,
        inferenceClient,
      }),
    [inferenceClient, mcpConfig, options.host, options.think]
  )

  const activateModel = useCallback(
    // async, so an Agent that cannot be built rejects instead of throwing
    async (
      nextModel: string,
      restored: SessionData | null
    ): Promise<ModelTransitionResult> =>
    {
      const existing = runtime.getAgent()
      if (existing)
      {
        return switchModel(nextModel)
      }
      if (closingRef.current || runtime.isClosing()) return { status: 'stale' }

      const launchThinking = pendingLaunchThinkingRef.current
      const adopted = adoptAgent(
        () =>
          buildAgent(
            nextModel,
            restored?.meta.cwd ?? options.cwd,
            restored,
            launchThinking
          ),
        restored
      )
      if (adopted) pendingLaunchThinkingRef.current = undefined
      return adopted
        ? { status: 'changed', persistence: { status: 'empty' } }
        : { status: 'busy' }
    },
    [adoptAgent, buildAgent, options.cwd, runtime, switchModel]
  )

  const renameCurrentSession = useCallback(
    (title: string): boolean =>
    {
      const current = runtime.getSessionMeta()
      if (!current) return false
      const renamed = renameSession(current.id, title, current.updatedAt)
      if (!renamed) return false
      titleGenerator.markRenamed(current.id)
      runtime.updateCurrentSession(renamed)
      return true
    },
    [runtime, titleGenerator]
  )

  const saveOperationSession = useCallback(
    (handle: OperationHandle<Agent>): SessionSaveResult =>
    {
      if (!runtime.acceptsCommandTerminal(handle)) return { status: 'stale' }
      if (handle.agent.getMessageCount() === 0 && !runtime.getSessionId())
        return { status: 'empty' }
      const saved = runtime.saveOperation(handle)
      return saved ? { status: 'saved', id: saved.id } : { status: 'error' }
    },
    [runtime]
  )

  const forkSessionAtTurn = useCallback(
    (startIndex: number, owner: OperationHandle<Agent>) =>
      forkAgentSession(owner.agent, startIndex, {
        isCurrent: () =>
          runtime.acceptsCommandEvent(owner) && !owner.signal.aborted,
        saveParent: () => runtime.saveOperation(owner),
        adopt: (child) =>
          adoptAgent(
            () => buildAgent(child.meta.model, child.meta.cwd, child),
            child,
            true,
            owner
          ),
      }),
    [adoptAgent, buildAgent, runtime]
  )

  const clearCurrentSession = useCallback(() =>
  {
    const current = runtime.getAgent()
    // clear history alongside todos & binding so aborting can never split them
    current?.clearHistory()
    current?.clearTodos()
    current?.resetSessionMetrics()
    blockedWindowLookupRef.current = null
    setLaunchConfigError(null)
    saveRefusals.forgetRefusals()
    runtime.replaceSession(null)
    viewRef.current.clearSession()
    viewRef.current.resetTokenUsage(current?.getEstimatedTokens() ?? 0)
    if (current)
    {
      setContextWindow(current.getFrozenPrefix().contextWindow)
      fetchContextWindow(current)
    }
  }, [fetchContextWindow, runtime, saveRefusals])

  const resetTokenUsage = useCallback(() =>
  {
    runtime.getAgent()?.resetTokenUsage()
    viewRef.current.resetTokenUsage(
      runtime.getAgent()?.getEstimatedTokens() ?? 0
    )
  }, [runtime])

  const resumeSession = useCallback(
    (id: string, owner?: OperationHandle<Agent>): boolean =>
    {
      const target = loadSession(id)
      if (
        !target ||
        !isSessionDirectory(target.meta.cwd) ||
        closingRef.current ||
        runtime.isClosing()
      )
        return false

      return adoptAgent(
        () => buildAgent(target.meta.model, target.meta.cwd, target),
        target,
        true,
        owner
      )
    },
    [adoptAgent, buildAgent, runtime]
  )

  const setPermissionMode = useCallback(
    (
      nextYolo: boolean,
      owner?: OperationHandle<Agent>
    ): Promise<PermissionTransitionResult> =>
    {
      if (owner && !runtime.acceptsCommandEvent(owner))
      {
        return Promise.resolve({
          status: owner.signal.aborted ? 'aborted' : 'stale',
        })
      }
      if (yoloRef.current === nextYolo)
        return Promise.resolve({ status: 'unchanged' })
      if (closingRef.current || runtime.isClosing())
        return Promise.resolve({ status: 'stale' })
      const target = runtime.getAgent()
      if (!target) return Promise.resolve({ status: 'stale' })

      const transition = runtime.beginTransition('permission', owner)
      if (!transition)
      {
        return Promise.resolve({
          status: owner?.signal.aborted ? 'aborted' : 'busy',
        })
      }
      const generation = runtime.getGeneration()

      const task: Promise<PermissionTransitionResult> = (async () =>
      {
        if (transition.signal.aborted) return { status: 'aborted' }
        let committed = false
        try
        {
          // publish the mode commit synchronously before returning its joined
          // cleanup promise; publish that commit immediately so cancellation
          // during retirement cannot split the runtime and visible mode
          const nextMcpMode = activeMcpMode(nextYolo)
          const cleanup = target.setMcpMode(nextMcpMode, transition.signal)
          committed = target.getMcpMode() === nextMcpMode
          if (committed)
          {
            runtime.markTransitionCommitted(transition)
            yoloRef.current = nextYolo
            setYolo(nextYolo)
          }
          await cleanup
          if (
            closingRef.current ||
            runtime.isClosing() ||
            !runtime.isCurrentAgent(target, generation)
          )
          {
            return { status: 'stale' }
          }
          if (committed) return { status: 'changed' }
          return transition.signal.aborted
            ? { status: 'aborted' }
            : { status: 'stale' }
        }
        catch (error)
        {
          if (transition.signal.aborted && !committed)
            return { status: 'aborted' }
          return { status: 'error', error, committed }
        }
      })()
      return runtime.trackTransition(transition, task)
    },
    [runtime]
  )

  const closeRuntime = useCallback((): Promise<void> =>
  {
    closingRef.current = true
    const finalAgent = runtime.getAgent()
    void retireProjectWatcher()
    closeRuntimeRef.current ??= Promise.allSettled([
      titleGenerator.cancel(),
      runtime.shutdown(),
      projectFileCatalog.dispose(),
      ...watcherCleanups.current,
    ]).then((results) =>
    {
      if (
        finalAgent &&
        (finalAgent.getMessageCount() > 0 || runtime.getSessionId())
      )
      {
        saveRefusals.persist(finalAgent, runtime.getSessionMeta())
        saveRefusals.exitNotices().forEach(reportAtExit)
      }
      const failure = results.find((result) => result.status === 'rejected')
      if (failure?.status === 'rejected') throw failure.reason
    })
    return closeRuntimeRef.current
  }, [
    projectFileCatalog,
    retireProjectWatcher,
    runtime,
    saveRefusals,
    titleGenerator,
  ])

  const shutdownCoordinatorRef = useRef<(() => Promise<void>) | null>(null)
  const shutdown = useCallback(() =>
  {
    shutdownCoordinatorRef.current ??= createShutdownCoordinator(
      closeRuntime,
      options.exit
    )
    return shutdownCoordinatorRef.current()
  }, [closeRuntime, options.exit])

  useEffect(() =>
  {
    viewRef.current = options.view
  }, [options.view])

  useEffect(() =>
  {
    contextWindowRef.current = contextWindow
  }, [contextWindow])

  useEffect(() =>
  {
    if (!agent) return

    const generation = runtime.getGeneration()
    return agent.subscribeTodos((nextTodos) =>
    {
      if (runtime.isCurrentAgent(agent, generation)) setTodos(nextTodos)
    })
  }, [agent, runtime])

  useEffect(() =>
  {
    if (!agent) return
    const generation = runtime.getGeneration()
    const update = () =>
    {
      if (runtime.isCurrentAgent(agent, generation))
        setSessionCost(agent.getSessionCost())
    }
    update()
    return agent.subscribeSessionCost(update)
  }, [agent, runtime])

  useEffect(() =>
  {
    if (!agent || closingRef.current || runtime.isClosing()) return
    const generation = runtime.getGeneration()
    const watcher = new ProjectWatcher(agent.getCwd(), {
      onFilesChanged: (paths) =>
      {
        if (runtime.isCurrentAgent(agent, generation))
          agent.notifyFileChanges(paths)
      },
      onProjectFilesChanged: () =>
      {
        if (runtime.isCurrentAgent(agent, generation))
          projectFileCatalog.invalidate(agent.getCwd())
      },
    })
    projectWatcherRef.current = watcher
    return () =>
    {
      void retireProjectWatcher(watcher)
    }
  }, [agent, projectFileCatalog, retireProjectWatcher, runtime])

  useEffect(() =>
  {
    const blocked = blockedWindowLookupRef.current
    if (
      agent &&
      contextWindow === 0 &&
      !(
        blocked?.agent === agent &&
        blocked.generation === runtime.getGeneration()
      )
    )
    {
      fetchContextWindow(agent)
    }
  }, [agent, contextWindow, fetchContextWindow, runtime])

  useEffect(() =>
  {
    const onSignal = () => void shutdown()
    return registerSignalHandlers(process, onSignal)
  }, [shutdown])

  useEffect(() =>
  {
    return () =>
    {
      void closeRuntime()
    }
  }, [closeRuntime])

  const beginOperation = useCallback(
    (kind: 'turn' | 'command') =>
    {
      const operation = runtime.beginOperation(kind)
      if (operation) void titleGenerator.cancel()
      return operation
    },
    [runtime, titleGenerator]
  )
  const acceptsEvent = useCallback(
    (handle: OperationHandle<Agent>) => runtime.acceptsEvent(handle),
    [runtime]
  )
  const isCurrentOperation = useCallback(
    (handle: OperationHandle<Agent>) => runtime.isCurrentOperation(handle),
    [runtime]
  )
  const acceptsCommandEvent = useCallback(
    (handle: OperationHandle<Agent>) => runtime.acceptsCommandEvent(handle),
    [runtime]
  )
  const acceptsCommandTerminal = useCallback(
    (handle: OperationHandle<Agent>) => runtime.acceptsCommandTerminal(handle),
    [runtime]
  )
  const requestPrompt = useCallback(
    (handle: OperationHandle<Agent>, prompt: PromptRequest) =>
      runtime.requestPrompt(handle, prompt),
    [runtime]
  )
  const requestToolApproval = useCallback(
    (handle: OperationHandle<Agent>, request: ToolApprovalRequest) =>
      runtime.requestToolApproval(handle, request),
    [runtime]
  )
  const settlePrompt = useCallback(
    (id: number, settlement: PromptSettlement) =>
      runtime.settlePrompt(id, settlement),
    [runtime]
  )
  const forgetSessionToolGrant = useCallback(
    (toolName: string) => runtime.forgetSessionToolGrant(toolName),
    [runtime]
  )
  const clearSessionToolGrants = useCallback(
    () => runtime.clearSessionToolGrants(),
    [runtime]
  )
  const checkpointTurn = useCallback(
    (handle: OperationHandle<Agent>) => runtime.checkpointTurn(handle),
    [runtime]
  )
  const completeTurn = useCallback(
    (handle: OperationHandle<Agent>): TurnCompletion =>
    {
      const completion = runtime.completeTurn(handle)
      const saveRefused =
        completion.persistence === 'error' && saveRefusals.claimRefusal()
      // a settled non-aborted turn may earn its background title; the offer is
      // fire-and-forget and can never affect the completion result
      if (completion.accepted && !completion.aborted && completion.session)
      {
        titleGenerator.offer(
          completion.session,
          handle.agent.getModel(),
          handle.agent.getFrozenPrefix().contextWindow,
          handle.agent.getSessionInferenceClient()
        )
      }
      // a failed window lookup (offline hosted provider) would otherwise hide
      // the context meter until the Agent changes; each turn retries it
      const blocked = blockedWindowLookupRef.current
      if (
        completion.accepted &&
        contextWindowRef.current === 0 &&
        !(
          blocked?.agent === handle.agent &&
          blocked.generation === handle.generation
        )
      )
      {
        fetchContextWindow(handle.agent)
      }
      return {
        ...completion,
        saveRefused,
        saveFailure:
          completion.persistence === 'error' ? saveRefusals.failure : undefined,
        copiedFrom:
          completion.accepted && completion.session
            ? saveRefusals.claimMove(completion.session.id)
            : undefined,
        saveNotices:
          completion.accepted && completion.persistence === 'saved'
            ? saveRefusals.claimNotices()
            : undefined,
      }
    },
    [fetchContextWindow, runtime, saveRefusals, titleGenerator]
  )
  const finishCommand = useCallback(
    (handle: OperationHandle<Agent>) => runtime.finishCommand(handle),
    [runtime]
  )
  const runOperation = useCallback(
    <T>(
      handle: OperationHandle<Agent>,
      work: () => Promise<T> | T
    ): Promise<T> =>
      runtime.runOperation(handle, async () =>
      {
        // join title accounting before commands can clear or replace its owner
        await titleGenerator.cancel()
        return work()
      }),
    [runtime, titleGenerator]
  )
  const abortActive = useCallback(() => runtime.abortActive(), [runtime])
  const hasActiveOperation = useCallback(
    () => runtime.hasActiveOperation(),
    [runtime]
  )
  const getSessionId = useCallback(() => runtime.getSessionId(), [runtime])
  const getSessionTitle = useCallback(
    () => runtime.getSessionMeta()?.title,
    [runtime]
  )
  const isYolo = useCallback(() => yoloRef.current, [])
  const isAcceptingTransitions = useCallback(
    () =>
      !closingRef.current &&
      !runtime.isClosing() &&
      !runtime.hasActiveTransition(),
    [runtime]
  )
  const refreshProjectFiles = useCallback(
    (cwd: string) => projectFileCatalog.listSuggestions(cwd),
    [projectFileCatalog]
  )

  return {
    agent,
    sessionCost,
    activeModel,
    yolo,
    contextWindow,
    launchConfigError,
    transition,
    activePrompt,
    sessionLabelId: sessionMeta?.id ?? null,
    todos,
    refreshProjectFiles,
    activateModel,
    switchModel,
    setThinking,
    resumeSession,
    forkSessionAtTurn,
    saveOperationSession,
    renameCurrentSession,
    clearCurrentSession,
    resetTokenUsage,
    setPermissionMode,
    beginOperation,
    acceptsEvent,
    isCurrentOperation,
    acceptsCommandEvent,
    acceptsCommandTerminal,
    requestPrompt,
    requestToolApproval,
    settlePrompt,
    forgetSessionToolGrant,
    clearSessionToolGrants,
    checkpointTurn,
    completeTurn,
    finishCommand,
    runOperation,
    abortActive,
    hasActiveOperation,
    getSessionId,
    getSessionTitle,
    isYolo,
    isAcceptingTransitions,
    shutdown,
  }
}
