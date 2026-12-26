// src/runtime/interactive-session.ts
// coordinate Agent generations, operations, prompts, sessions, and cleanup

import type { ReliabilityStats } from '../types/inference.js'
import type { SessionMeta } from '../session/types.js'
import type { McpLaunchApprovalRequest } from '../mcp/types.js'
import type { ToolCallPresentation } from '../tools/tool.js'

export interface InteractiveLifetimeAgent
{
  dispose(): Promise<void>
  hasProducedTurn(): boolean
  getReliabilityTelemetry(): Array<{
    model: string
    stats: ReliabilityStats
  }>
}

export type ActivePrompt =
  | {
      id: number
      kind: 'tool'
      toolName: string
      args: Record<string, unknown>
      diff?: string
      previewMessage?: string
      // the message stands in for content the user cannot read here
      previewOmitted?: boolean
      // where a write or edit through a link really lands
      resolvedPath?: string
      presentation?: ToolCallPresentation
      // the path leaves the workspace; grants for it stay per session & scope
      promoted?: boolean
      // a file write to git internals or Coral control files; never granted
      protectedPath?: boolean
    }
  | {
      id: number
      kind: 'mcp'
      request: McpLaunchApprovalRequest
    }
  | {
      id: number
      kind: 'doom'
      message: string
    }

export type PromptRequest =
  | Omit<Extract<ActivePrompt, { kind: 'tool' }>, 'id'>
  | Omit<Extract<ActivePrompt, { kind: 'mcp' }>, 'id'>
  | Omit<Extract<ActivePrompt, { kind: 'doom' }>, 'id'>

export interface OperationHandle<A extends InteractiveLifetimeAgent>
{
  readonly id: number
  readonly generation: number
  readonly kind: 'turn' | 'command'
  readonly agent: A
  readonly signal: AbortSignal
}

export interface LifecycleTransition<A extends InteractiveLifetimeAgent>
{
  readonly id: number
  readonly kind: LifecycleTransitionKind
  readonly owner: OperationHandle<A> | null
  readonly signal: AbortSignal
}

export type LifecycleTransitionKind = 'model' | 'permission' | 'session'

export interface LifecycleTransitionSnapshot
{
  kind: LifecycleTransitionKind
  owner: 'command' | 'external'
  phase: 'precommit' | 'committed_cleanup'
}

export type LifecycleChangeResult =
  | { status: 'changed'; persistence?: SessionSaveResult }
  | { status: 'unchanged' }
  | { status: 'busy' }
  | { status: 'aborted' }
  | { status: 'stale' }

interface SessionBinding
{
  meta: SessionMeta | null
}

// minimum gap between mid-turn checkpoints so tight tool loops don't hammer disk
export const CHECKPOINT_INTERVAL_MS = 1_000

interface ActiveOperation<A extends InteractiveLifetimeAgent>
{
  handle: OperationHandle<A>
  controller: AbortController
  binding: SessionBinding
  phase: 'running' | 'aborting'
  handedOff: boolean
  lastCheckpointAt: number | null
  // saves a round that finished inside the gap once the gap is over
  lateCheckpoint?: NodeJS.Timeout
  task: Promise<void> | null
}

interface ActiveLifecycleTransition<A extends InteractiveLifetimeAgent>
{
  handle: LifecycleTransition<A>
  controller: AbortController
  phase: LifecycleTransitionSnapshot['phase']
  task: Promise<void> | null
}

interface PendingPrompt<A extends InteractiveLifetimeAgent>
{
  prompt: ActivePrompt
  // the Agent whose operation asked; its workspace owns persisted grants
  agent: A
  settled: boolean
  resolve: (settlement: PromptSettlement) => void
}

// answer object form of an approval settlement; plain booleans remain valid
export interface ToolPromptAnswer
{
  approved: boolean
  // approve & grant this tool identity in the prompt's scope (inside or
  // outside the workspace) for the rest of the session
  always?: boolean
  // also remember the grant for this workspace; implies always
  persist?: boolean
  // free-text feedback for the model on a rejection; ignored on approval
  reason?: string
}

export type PromptSettlement = boolean | ToolPromptAnswer

export type ToolApprovalRequest = Omit<
  Extract<ActivePrompt, { kind: 'tool' }>,
  'id' | 'kind'
>

// grants fingerprint tool identity & scope, never args; dynamic MCP names
// carry their stable server qualifier so they can never collide w/ a built-in,
// and an outside-workspace grant never covers in-workspace calls or vice versa
export function sessionToolGrantFingerprint(
  toolName: string,
  presentation?: ToolCallPresentation,
  outsideWorkspace = false
): string
{
  const identity =
    presentation?.mcp === true || toolName.startsWith('mcp__')
      ? `mcp:${toolName}`
      : toolName
  return outsideWorkspace ? `outside:${identity}` : identity
}

export function settlementApproved(settlement: PromptSettlement): boolean
{
  return typeof settlement === 'object' ? settlement.approved : settlement
}

// a rejection keeps its reason; approvals and plain answers stay booleans
export type ToolApprovalResult = boolean | { approved: false; reason: string }

function toolApprovalResult(settlement: PromptSettlement): ToolApprovalResult
{
  if (typeof settlement === 'object' && !settlement.approved)
  {
    const reason = settlement.reason?.trim()
    if (reason) return { approved: false, reason }
  }
  return settlementApproved(settlement)
}

// protected writes always prompt, so no session or persisted grant covers them
export function isSessionGrantEligible(
  prompt: Pick<ToolApprovalRequest, 'protectedPath'>
): boolean
{
  return prompt.protectedPath !== true
}

// persistent grants cover trusted built-ins gated by policy alone; dynamic
// MCP tools keep their authority in user config and launch trust, and
// outside-workspace promotions stay per-session
export function isPersistentGrantEligible(
  prompt: Pick<
    ToolApprovalRequest,
    'toolName' | 'presentation' | 'promoted' | 'protectedPath'
  >
): boolean
{
  return (
    isSessionGrantEligible(prompt) &&
    prompt.promoted !== true &&
    prompt.presentation?.mcp !== true &&
    !prompt.toolName.startsWith('mcp__')
  )
}

// user-owned persistent grant store bound to the session workspace. the
// adapter owns failure reporting, so trust must not throw into the runtime
export interface ToolGrantPersistence
{
  isTrusted: (toolName: string) => boolean
  trust: (toolName: string) => void
}

export interface InteractiveRuntimeDependencies<
  A extends InteractiveLifetimeAgent,
>
{
  persist: (agent: A, target: SessionMeta | null) => SessionMeta | null
  // optional mid-turn save hook; defaults to persist when omitted
  persistCheckpoint?: (
    agent: A,
    target: SessionMeta | null
  ) => SessionMeta | null
  recordTelemetry: (model: string, stats: ReliabilityStats) => void
  onPromptChange: (prompt: ActivePrompt | null) => void
  onSessionChange: (meta: SessionMeta | null) => void
  onTransitionChange: (transition: LifecycleTransitionSnapshot | null) => void
  // resolved from the Agent that owns each call, so persisted grants follow
  // its workspace across resumes instead of the launch directory
  toolGrants?: (agent: A) => ToolGrantPersistence
}

export interface OperationCompletion
{
  accepted: boolean
  aborted: boolean
  session: SessionMeta | null
  persistence: 'saved' | 'error' | 'not_attempted'
}

export type SessionSaveResult =
  | { status: 'saved'; id: string }
  | { status: 'empty' }
  | { status: 'error' }
  | { status: 'stale' }

function cloneSessionMeta(meta: SessionMeta | null): SessionMeta | null
{
  return meta ? { ...meta } : null
}

// * owns the non-visual lifetime invariants shared by the TUI hook
export class InteractiveSessionRuntime<A extends InteractiveLifetimeAgent>
{
  private agent: A | null
  private generation = 0
  private nextOperationId = 1
  private nextPromptId = 1
  private nextTransitionId = 1
  private binding: SessionBinding
  private operation: ActiveOperation<A> | null = null
  private prompt: PendingPrompt<A> | null = null
  private transition: ActiveLifecycleTransition<A> | null = null
  // session-scoped tool approval grants; cleared whenever the binding changes
  private readonly sessionToolGrants = new Set<string>()
  private readonly cleanups = new WeakMap<A, Promise<void>>()
  private readonly pendingCleanups = new Set<Promise<void>>()
  private readonly pendingOperationTasks = new Set<Promise<void>>()
  private closing = false
  private shutdownPromise?: Promise<void>

  constructor(
    private readonly dependencies: InteractiveRuntimeDependencies<A>,
    initialAgent: A | null,
    initialSession: SessionMeta | null
  )
  {
    this.agent = initialAgent
    if (initialAgent) this.generation = 1
    this.binding = this.createBinding(initialSession)
  }

  getAgent(): A | null
  {
    return this.agent
  }

  getGeneration(): number
  {
    return this.generation
  }

  getSessionMeta(): SessionMeta | null
  {
    return cloneSessionMeta(this.binding.meta)
  }

  getSessionId(): string | null
  {
    return this.binding.meta?.id ?? null
  }

  isClosing(): boolean
  {
    return this.closing
  }

  hasActiveOperation(): boolean
  {
    return this.operation !== null
  }

  hasActiveTransition(): boolean
  {
    return this.transition !== null
  }

  isCurrentAgent(agent: A, generation: number): boolean
  {
    return (
      !this.closing && this.agent === agent && this.generation === generation
    )
  }

  beginOperation(kind: 'turn' | 'command'): OperationHandle<A> | null
  {
    if (this.closing || !this.agent || this.operation || this.transition)
      return null

    const controller = new AbortController()
    const handle: OperationHandle<A> = Object.freeze({
      id: this.nextOperationId++,
      generation: this.generation,
      kind,
      agent: this.agent,
      signal: controller.signal,
    })
    this.operation = {
      handle,
      controller,
      binding: this.binding,
      phase: 'running',
      handedOff: false,
      lastCheckpointAt: null,
      task: null,
    }
    return handle
  }

  runOperation<T>(
    handle: OperationHandle<A>,
    work: () => Promise<T> | T
  ): Promise<T>
  {
    const active = this.operation
    if (this.closing || !active || active.handle !== handle || active.task)
    {
      return Promise.reject(new Error('Operation is no longer active'))
    }

    // install the join before invoking user code so /exit cannot start
    // shutdown in the gap between dispatch and task registration. an operation
    // that requests shutdown must not await its own joined shutdown promise
    const task = Promise.resolve().then(work)
    const joined = task.then(
      () => undefined,
      () => undefined
    )
    active.task = joined
    this.pendingOperationTasks.add(joined)
    const untrack = () => this.pendingOperationTasks.delete(joined)
    joined.then(untrack, untrack)
    return task
  }

  beginTransition(
    kind: LifecycleTransitionKind,
    owner?: OperationHandle<A>
  ): LifecycleTransition<A> | null
  {
    if (this.closing || this.transition) return null

    const operation = this.operation
    if (operation)
    {
      if (
        !owner ||
        operation.handle !== owner ||
        owner.kind !== 'command' ||
        operation.phase !== 'running' ||
        owner.signal.aborted ||
        !this.isCurrentAgent(owner.agent, owner.generation)
      )
      {
        return null
      }
    }
    else if (owner) return null

    const controller = new AbortController()
    const signal = owner
      ? AbortSignal.any([owner.signal, controller.signal])
      : controller.signal
    const handle = Object.freeze({
      id: this.nextTransitionId++,
      kind,
      owner: owner ?? null,
      signal,
    })
    this.transition = {
      handle,
      controller,
      phase: 'precommit',
      task: null,
    }
    this.publishTransition()
    return handle
  }

  markTransitionCommitted(transition: LifecycleTransition<A>): boolean
  {
    const active = this.transition
    if (!active || active.handle !== transition) return false
    if (active.phase === 'committed_cleanup') return true
    active.phase = 'committed_cleanup'
    this.publishTransition()
    return true
  }

  trackTransition<T>(
    transition: LifecycleTransition<A>,
    task: Promise<T>
  ): Promise<T>
  {
    const active = this.transition
    if (!active || active.handle !== transition)
    {
      return Promise.reject(
        new Error('Lifecycle transition is no longer active')
      )
    }
    if (active.task)
    {
      return Promise.reject(
        new Error('Lifecycle transition already has a task')
      )
    }

    const tracked = task.then(
      (value) =>
      {
        this.finishTransition(transition)
        return value
      },
      (error: unknown) =>
      {
        this.finishTransition(transition)
        throw error
      }
    )
    active.task = tracked.then(
      () => undefined,
      () => undefined
    )
    return tracked
  }

  finishTransition(transition: LifecycleTransition<A>): boolean
  {
    if (this.transition?.handle !== transition) return false
    this.transition = null
    this.dependencies.onTransitionChange(null)
    return true
  }

  acceptsEvent(handle: OperationHandle<A>): boolean
  {
    return (
      handle.kind === 'turn' &&
      this.operation?.handle === handle &&
      this.operation.phase === 'running' &&
      !handle.signal.aborted &&
      this.isCurrentAgent(handle.agent, handle.generation)
    )
  }

  acceptsCommandEvent(handle: OperationHandle<A>): boolean
  {
    const operation = this.operation
    return Boolean(
      handle.kind === 'command' &&
      operation?.handle === handle &&
      operation.phase === 'running' &&
      !handle.signal.aborted &&
      (operation.handedOff ||
        this.isCurrentAgent(handle.agent, handle.generation))
    )
  }

  acceptsCommandTerminal(handle: OperationHandle<A>): boolean
  {
    const operation = this.operation
    return Boolean(
      handle.kind === 'command' &&
      operation?.handle === handle &&
      (operation.handedOff ||
        (this.agent === handle.agent && this.generation === handle.generation))
    )
  }

  isCurrentOperation(handle: OperationHandle<A>): boolean
  {
    return (
      this.operation?.handle === handle &&
      this.isCurrentAgent(handle.agent, handle.generation)
    )
  }

  requestPrompt(
    handle: OperationHandle<A>,
    request: PromptRequest
  ): Promise<PromptSettlement>
  {
    if (!this.acceptsEvent(handle)) return Promise.resolve(false)

    this.settlePromptInternal(false)
    return new Promise<PromptSettlement>((resolve) =>
    {
      const prompt = { ...request, id: this.nextPromptId++ } as ActivePrompt
      this.prompt = {
        prompt,
        agent: handle.agent,
        settled: false,
        resolve,
      }
      this.dependencies.onPromptChange(prompt)
    })
  }

  // a session grant for the call's scope or a saved workspace grant approves
  // w/o a prompt; protected calls skip every grant. a saved grant is read on
  // each call & never copied here, so a revoke in another process counts too
  async requestToolApproval(
    handle: OperationHandle<A>,
    request: ToolApprovalRequest
  ): Promise<ToolApprovalResult>
  {
    if (!this.acceptsEvent(handle)) return false

    if (isSessionGrantEligible(request))
    {
      const fingerprint = sessionToolGrantFingerprint(
        request.toolName,
        request.presentation,
        request.promoted === true
      )
      if (this.sessionToolGrants.has(fingerprint)) return true
      if (
        isPersistentGrantEligible(request) &&
        this.dependencies
          .toolGrants?.(handle.agent)
          .isTrusted(request.toolName) === true
      )
      {
        return true
      }
    }

    const settlement = await this.requestPrompt(handle, {
      kind: 'tool',
      ...request,
    })
    return toolApprovalResult(settlement)
  }

  settlePrompt(promptId: number, settlement: PromptSettlement): boolean
  {
    if (!this.prompt || this.prompt.prompt.id !== promptId) return false
    if (
      typeof settlement === 'object' &&
      settlement.approved &&
      (settlement.always === true || settlement.persist === true) &&
      this.prompt.prompt.kind === 'tool' &&
      isSessionGrantEligible(this.prompt.prompt)
    )
    {
      const prompt = this.prompt.prompt
      const store =
        settlement.persist === true && isPersistentGrantEligible(prompt)
          ? this.dependencies.toolGrants?.(this.prompt.agent)
          : undefined
      store?.trust(prompt.toolName)
      // an ineligible prompt or a failed save falls back to a session grant
      if (store?.isTrusted(prompt.toolName) !== true)
      {
        this.sessionToolGrants.add(
          sessionToolGrantFingerprint(
            prompt.toolName,
            prompt.presentation,
            prompt.promoted === true
          )
        )
      }
    }
    return this.settlePromptInternal(settlement)
  }

  // drop a tool's session grants in both scopes so a revoked tool prompts
  // again on its next call
  forgetSessionToolGrant(toolName: string): void
  {
    this.sessionToolGrants.delete(sessionToolGrantFingerprint(toolName))
    this.sessionToolGrants.delete(
      sessionToolGrantFingerprint(toolName, undefined, true)
    )
  }

  // drop every session grant in both scopes; returns how many there were
  clearSessionToolGrants(): number
  {
    const count = this.sessionToolGrants.size
    this.sessionToolGrants.clear()
    return count
  }

  abortActive(): boolean
  {
    const active = this.operation
    if (!active) return this.abortTransition()
    if (active.phase === 'aborting') return false

    active.phase = 'aborting'
    active.controller.abort()
    this.settlePromptInternal(false)
    return true
  }

  // a model switch from the picker runs w/o an operation; once committed there
  // is nothing left to stop. one that is still stopping counts, so a second
  // press does nothing more
  private abortTransition(): boolean
  {
    const active = this.transition
    if (active?.phase !== 'precommit') return false
    active.controller.abort()
    return true
  }

  finishCommand(handle: OperationHandle<A>): boolean
  {
    if (handle.kind !== 'command' || this.operation?.handle !== handle)
      return false
    this.settlePromptInternal(false)
    this.operation = null
    return true
  }

  // save a settled tool round mid-turn, rate limited so rapid tool loops don't
  // thrash disk; never settles the operation or an open prompt. a round inside
  // the gap is saved late, since the next one may be minutes away
  checkpointTurn(
    handle: OperationHandle<A>,
    now = performance.now()
  ): SessionMeta | null
  {
    const active = this.operation
    if (!active || active.handle !== handle || !this.acceptsEvent(handle))
    {
      return null
    }
    const wait =
      active.lastCheckpointAt === null
        ? 0
        : active.lastCheckpointAt + CHECKPOINT_INTERVAL_MS - now
    if (wait > 0)
    {
      active.lateCheckpoint ??= setTimeout(() =>
      {
        active.lateCheckpoint = undefined
        this.checkpointTurn(handle)
      }, wait).unref()
      return null
    }
    clearTimeout(active.lateCheckpoint)
    active.lateCheckpoint = undefined
    active.lastCheckpointAt = now
    return this.persistToBinding(handle.agent, active.binding, true)
  }

  completeTurn(handle: OperationHandle<A>): OperationCompletion
  {
    const active = this.operation
    if (
      !active ||
      active.handle !== handle ||
      handle.kind !== 'turn' ||
      this.agent !== handle.agent ||
      this.generation !== handle.generation
    )
    {
      return {
        accepted: false,
        aborted: handle.signal.aborted,
        session: null,
        persistence: 'not_attempted',
      }
    }

    const aborted = active.phase === 'aborting' || handle.signal.aborted
    const initiatingBinding = active.binding
    this.settlePromptInternal(false)
    this.operation = null

    const persisted = this.persistToBinding(handle.agent, initiatingBinding)
    return {
      accepted: true,
      aborted,
      session: persisted,
      persistence: persisted ? 'saved' : 'error',
    }
  }

  saveCurrent(): SessionMeta | null
  {
    if (!this.agent || this.closing) return null
    return this.persistToBinding(this.agent, this.binding)
  }

  saveOperation(handle: OperationHandle<A>): SessionMeta | null
  {
    const active = this.operation
    if (!active || active.handle !== handle) return null
    if (handle.kind !== 'command' || !this.acceptsCommandTerminal(handle))
      return null
    return this.persistToBinding(handle.agent, active.binding)
  }

  replaceSession(meta: SessionMeta | null): void
  {
    this.clearSessionToolGrants()
    this.binding = this.createBinding(meta)
    this.dependencies.onSessionChange(cloneSessionMeta(meta))
  }

  updateCurrentSession(meta: SessionMeta): void
  {
    this.binding.meta = cloneSessionMeta(meta)
    this.dependencies.onSessionChange(cloneSessionMeta(meta))
  }

  replaceAgent(
    nextAgent: A,
    session: SessionMeta | null,
    options: { preserveCommand?: boolean } = {}
  ): Promise<void>
  {
    if (this.closing)
    {
      return this.closeAgent(nextAgent)
    }

    const previous = this.agent
    this.retireOperation(options.preserveCommand === true)
    this.agent = nextAgent
    this.generation++
    this.replaceSession(session)

    if (!previous || previous === nextAgent) return Promise.resolve()
    return this.closeAgent(previous)
  }

  shutdown(): Promise<void>
  {
    this.shutdownPromise ??= this.shutdownInternal()
    return this.shutdownPromise
  }

  private async shutdownInternal(): Promise<void>
  {
    this.closing = true
    this.clearSessionToolGrants()
    const operation = this.operation
    if (operation)
    {
      operation.phase = 'aborting'
      operation.controller.abort()
      this.settlePromptInternal(false)
    }
    const transition = this.transition
    transition?.controller.abort()
    if (transition && !transition.task)
    {
      this.finishTransition(transition.handle)
    }

    await Promise.all([
      ...(transition?.task ? [transition.task] : []),
      ...this.pendingOperationTasks,
    ])
    this.operation = null
    const current = this.agent
    this.agent = null
    this.generation++
    await this.closeAgent(current)

    await Promise.all([...this.pendingCleanups])
  }

  private createBinding(meta: SessionMeta | null): SessionBinding
  {
    return { meta: cloneSessionMeta(meta) }
  }

  private publishTransition(): void
  {
    const active = this.transition
    if (!active)
    {
      this.dependencies.onTransitionChange(null)
      return
    }
    this.dependencies.onTransitionChange({
      kind: active.handle.kind,
      owner: active.handle.owner ? 'command' : 'external',
      phase: active.phase,
    })
  }

  private persistToBinding(
    agent: A,
    binding: SessionBinding,
    checkpoint = false
  ): SessionMeta | null
  {
    const writer = checkpoint
      ? (this.dependencies.persistCheckpoint ?? this.dependencies.persist)
      : this.dependencies.persist
    const persisted = writer(agent, cloneSessionMeta(binding.meta))
    if (!persisted) return null

    binding.meta = cloneSessionMeta(persisted)
    if (this.binding === binding)
    {
      this.dependencies.onSessionChange(cloneSessionMeta(persisted))
    }
    return cloneSessionMeta(persisted)
  }

  private settlePromptInternal(settlement: PromptSettlement): boolean
  {
    const pending = this.prompt
    if (!pending || pending.settled) return false

    pending.settled = true
    this.prompt = null
    this.dependencies.onPromptChange(null)
    pending.resolve(settlement)
    return true
  }

  private retireOperation(preserveCommand: boolean): void
  {
    const active = this.operation
    if (!active) return

    this.settlePromptInternal(false)
    if (preserveCommand && active.handle.kind === 'command')
    {
      active.handedOff = true
      return
    }

    active.controller.abort()
    this.operation = null
  }

  private closeAgent(agent: A | null): Promise<void>
  {
    if (!agent) return Promise.resolve()
    const existing = this.cleanups.get(agent)
    if (existing) return existing

    const cleanup = (async () =>
    {
      await agent.dispose().catch(() => undefined)

      try
      {
        if (agent.hasProducedTurn())
        {
          for (const entry of agent.getReliabilityTelemetry())
          {
            this.dependencies.recordTelemetry(entry.model, entry.stats)
          }
        }
      }
      catch
      {
        // telemetry persistence is non-fatal
      }
    })()

    this.cleanups.set(agent, cleanup)
    this.pendingCleanups.add(cleanup)
    const untrack = () => this.pendingCleanups.delete(cleanup)
    cleanup.then(untrack, untrack)
    return cleanup
  }
}
