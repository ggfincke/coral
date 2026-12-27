// src/tui/session/agent-session.ts
// construct primary Agents, bridge persisted sessions, & generate titles

import { createHash } from 'node:crypto'
import { SessionPersistenceError } from '../../session/errors.js'
import { isSessionDirectory } from '../../session/resume.js'
import { Agent } from '../../agent/agent.js'
import type { AgentInferenceClient } from '../../agent/inference-client.js'
import { isPruneMarker } from '../../agent/state/compaction.js'
import { AgentTodoState } from '../../agent/state/todos.js'
import { SessionCostTracker } from '../../agent/session-cost.js'
import type { McpConfigResolution } from '../../config/mcp.js'
import type { McpMode } from '../../mcp/types.js'
import { parseModelRef } from '../../providers/model-ref.js'
import {
  createSession,
  derivedSessionTitle,
  findSessionFile,
  loadSession,
  saveSession,
} from '../../session/store.js'
import {
  isValidSessionId,
  type SessionData,
  type SessionMeta,
  type SessionMetaHint,
} from '../../session/types.js'
import { discoverSkills, loadUserInstructions } from '../../skills/discover.js'
import type { OllamaMessage, ThinkingMode } from '../../types/inference.js'
import { syntheticKindOf } from '../../types/synthetic-messages.js'
import { findUserTurnStarts, type UndoTurn } from '../../types/undo.js'
import { toErrorMessage } from '../../utils/errors.js'
import { ellipsize } from '../../utils/ellipsize.js'
import { isOscStripped } from '../shell/notify.js'
import { agentsHomePath } from '../../utils/agents-home.js'

export interface StartupSession
{
  session: SessionData | null
}

export interface PrimaryAgentOptions
{
  model: string
  host: string
  cwd?: string
  think: ThinkingMode
  mcpMode: McpMode
  mcpConfig: McpConfigResolution
  restored?: SessionData | null
  // composition-root transport injection; one shared client per session hook
  inferenceClient?: AgentInferenceClient
}

export function resolveStartupSession(
  resumeSessionId?: string
): StartupSession
{
  if (!resumeSessionId || !isValidSessionId(resumeSessionId))
  {
    return { session: null }
  }

  const session = loadSession(resumeSessionId)
  if (!session || !isSessionDirectory(session.meta.cwd))
    return { session: null }
  return { session }
}

export function buildPrimaryAgent(options: PrimaryAgentOptions): Agent
{
  // the picker may supply the model after CLI argument validation
  if (
    typeof options.think === 'string' &&
    parseModelRef(options.model).provider !== 'ollama'
  )
    throw new Error('--thinking requires an Ollama model')
  // interactive launch always threads a concrete cwd; the Agent keeps its own
  // ambient fallback when none is given, matching pre-skills behavior
  const agentsHome = agentsHomePath()
  const skills = discoverSkills({
    cwd: options.cwd ?? process.cwd(),
    agentsHome,
  })
  const agent = new Agent(options.model, options.host, options.cwd, {
    think: options.think,
    mcpMode: options.mcpMode,
    mcpConfig: options.mcpConfig,
    todoState: new AgentTodoState(options.restored?.todos),
    inferenceClient: options.inferenceClient,
    sessionCost: options.restored?.sessionCost,
    historicalUsageUnknown: Boolean(
      options.restored?.meta.messageCount && !options.restored.sessionCost
    ),
    trackFileChanges: true,
    skills,
    userInstructions: loadUserInstructions(agentsHome),
  })
  if (options.restored)
  {
    agent.restoreMessages(options.restored.messages)
    agent.restoreSuccessfulCompactionMetrics({
      successfulCount: options.restored.meta.compactionCount,
      lastCompactedAt: options.restored.meta.lastCompactedAt,
    })
    agent.restoreUndoStack(options.restored.undo, options.restored.redo)
    savedStates.set(agent, {
      id: options.restored.meta.id,
      print: statePrint(captureSessionState(agent)),
      settled: true,
    })
  }
  return agent
}

type AgentSessionState = ReturnType<typeof captureSessionState>

function captureSessionState(agent: Agent)
{
  return {
    model: agent.getModel(),
    cwd: agent.getCwd(),
    messages: agent.getMessages(),
    todos: agent.getTodos(),
    ...agent.exportUndoStateForPersistence(),
    sessionCost: agent.getSessionCost(),
    compactionCount: agent.getCompactionCount(),
    lastCompactedAt: agent.getLastCompactedAt() ?? undefined,
  }
}

// what each Agent last loaded or saved, so an idle one never rewrites its file;
// settled is false for mid-turn checkpoints so turn completion still runs once
const savedStates = new WeakMap<
  Agent,
  { id: string; print: string; settled: boolean }
>()

// the system message follows project files, so a change there is no new work
function statePrint(state: AgentSessionState): string
{
  const messages = state.messages.filter(({ role }) => role !== 'system')
  return createHash('sha256')
    .update(JSON.stringify({ ...state, messages }))
    .digest('hex')
}

export interface PersistAgentSessionOptions
{
  checkpoint?: boolean
  isGeneratedTitle?: (sessionId: string, title: string) => boolean
  onTitleReset?: (sessionId: string) => void
}

// drop an auto-assigned title when undoing back to an empty session so the
// next prompt can name it; explicit /rename & (fork) titles stay put
function shouldDropEmptyTitle(
  state: AgentSessionState,
  target: SessionMeta,
  isGeneratedTitle?: (sessionId: string, title: string) => boolean
): boolean
{
  if (state.messages.some((message) => message.role === 'user')) return false
  if (state.redo.length === 0) return false
  if (target.title === derivedSessionTitle([])) return false
  if (isGeneratedTitle?.(target.id, target.title)) return true
  const undoneFirst = state.redo.at(-1)
  return (
    undoneFirst !== undefined &&
    target.title === derivedSessionTitle(undoneFirst.messages)
  )
}

// save the conversation unless it is the one already on disk. returns the
// session it is bound to now, which is a new one if the file was changed
// elsewhere, or null after reporting a failure
export function persistAgentSession(
  agent: Agent,
  target: SessionMeta | null,
  onError?: (error: unknown) => void,
  onNotice?: (notice: string) => void,
  options?: PersistAgentSessionOptions
): SessionMeta | null
{
  try
  {
    const checkpoint = options?.checkpoint === true
    const state = captureSessionState(agent)
    const print = statePrint(state)
    const known = savedStates.get(agent)
    if (
      target &&
      known?.id === target.id &&
      known.print === print &&
      (checkpoint || known.settled) &&
      findSessionFile(target.id)
    )
      return target
    const resetTitle =
      !checkpoint &&
      target !== null &&
      shouldDropEmptyTitle(state, target, options?.isGeneratedTitle)
    const saveTarget =
      target && resetTitle
        ? { ...target, title: derivedSessionTitle([]) }
        : target
    const noticeCallback = checkpoint ? undefined : onNotice
    const saved = saveTarget
      ? saveOrCopySession(state, saveTarget, noticeCallback)
      : createFromState(state, undefined, noticeCallback)
    savedStates.set(agent, { id: saved.id, print, settled: !checkpoint })
    if (resetTitle && target)
    {
      options?.onTitleReset?.(target.id)
      if (saved.id !== target.id) options?.onTitleReset?.(saved.id)
    }
    return saved
  }
  catch (error)
  {
    // session save failure is non-fatal; the caller decides what to show
    onError?.(error)
    return null
  }
}

// both sides keep their turns when another process saved this session since:
// the file stays as it is & this conversation goes on under a new id
function saveOrCopySession(
  state: AgentSessionState,
  target: SessionMeta,
  onNotice?: (notice: string) => void
): SessionMeta
{
  try
  {
    return saveSession(
      target.id,
      state.model,
      state.cwd,
      state.messages,
      {
        createdAt: target.createdAt,
        title: target.title,
        compactionCount: state.compactionCount,
        lastCompactedAt: state.lastCompactedAt,
      },
      state.todos,
      state.undo,
      state.redo,
      state.sessionCost,
      target.updatedAt,
      onNotice
    )
  }
  catch (error)
  {
    if (
      error instanceof SessionPersistenceError &&
      error.code === 'session_changed'
    )
      return createFromState(state, target.title, onNotice)
    throw error
  }
}

function createFromState(
  state: AgentSessionState,
  title?: string,
  onNotice?: (notice: string) => void
): SessionMeta
{
  return createSession(
    state.model,
    state.cwd,
    state.messages,
    state.todos,
    state.undo,
    state.redo,
    title,
    state,
    state.sessionCost,
    onNotice
  )
}

export type ForkSessionResult =
  | { status: 'forked'; parentId: string; childId: string }
  | { status: 'error'; message: string; childId?: string }

// carry compaction metrics onto a fork only when the kept prefix still holds a
// frozen handoff, an in-turn summary, or pruned content from the parent
function forkCompactionMetrics(
  agent: Agent,
  prefix: readonly OllamaMessage[]
): Pick<SessionMetaHint, 'compactionCount' | 'lastCompactedAt'>
{
  const count = agent.getCompactionCount()
  if (count === 0 || prefix.length <= 1)
  {
    return { compactionCount: 0, lastCompactedAt: undefined }
  }
  const hasCompactedPrefix =
    agent.getFrozenPrefix().summaryBlocks > 0 ||
    prefix.some(
      (message) =>
        (message.role === 'tool' && isPruneMarker(message.content)) ||
        (message.role === 'assistant' &&
          message.content === '[reasoning pruned]') ||
        syntheticKindOf(message) === 'summary'
    )
  if (!hasCompactedPrefix)
  {
    return { compactionCount: 0, lastCompactedAt: undefined }
  }
  return {
    compactionCount: count,
    lastCompactedAt: agent.getLastCompactedAt() ?? undefined,
  }
}

// persist the whole parent before creating a separate conversation-only child
export function forkAgentSession(
  agent: Agent,
  startIndex: number,
  actions: {
    isCurrent: () => boolean
    saveParent: () => SessionMeta | null
    adopt: (child: SessionData) => boolean
  }
): ForkSessionResult
{
  let childId: string | undefined
  try
  {
    const messages = agent.getMessages()
    if (
      !actions.isCurrent() ||
      !Number.isInteger(startIndex) ||
      startIndex < agent.getFrozenPrefix().messages ||
      !findUserTurnStarts(messages, agent.getUndoStack()).includes(startIndex)
    )
    {
      return {
        status: 'error',
        message: 'Cannot fork after compaction or history changes.',
      }
    }
    const parent = actions.saveParent()
    if (!parent || !actions.isCurrent())
    {
      return {
        status: 'error',
        message: 'Current session could not be saved; fork was canceled.',
      }
    }
    const prefix = structuredClone(messages.slice(0, startIndex))
    const todos = structuredClone(agent.getTodos())
    const sessionCost = new SessionCostTracker().snapshot()
    const meta = createSession(
      agent.getModel(),
      agent.getCwd(),
      prefix,
      todos,
      [],
      [],
      `${parent.title} (fork)`,
      forkCompactionMetrics(agent, prefix),
      sessionCost
    )
    childId = meta.id
    if (
      !actions.adopt({
        meta,
        messages: prefix,
        todos,
        undo: [],
        redo: [],
        sessionCost,
      })
    )
    {
      throw new Error('could not activate the fork')
    }
    return { status: 'forked', parentId: parent.id, childId }
  }
  catch (error)
  {
    return {
      status: 'error',
      childId,
      message: `Fork failed: ${toErrorMessage(error)}${childId ? `. Saved child ${childId} is available through /resume.` : ''}`,
    }
  }
}

// --- background session-title generation ---

// prompt payload bounds; stored titles get their own tighter cap
const TITLE_PROMPT_USER_CHARS = 500
const TITLE_PROMPT_REPLY_CHARS = 300
const TITLE_MAX_CHARS = 60

const TITLE_SYSTEM_PROMPT =
  'Write a 3-6 word title for this coding session based on the exchange. Reply with ONLY the title.'

// strip control chars/newlines, collapse whitespace, and cap; null skips apply
export function sanitizeSessionTitle(raw: string): string | null
{
  let cleaned = ''
  for (const char of raw)
  {
    const code = char.codePointAt(0)!
    // controls (C0 incl newlines, DEL, C1) & bidi controls become separators
    // so multi-line replies flatten and the title can't end or reorder a row
    cleaned += isOscStripped(code) ? ' ' : char
  }
  const collapsed = cleaned.replace(/\s+/g, ' ').trim()
  if (!collapsed) return null
  return ellipsize(collapsed, TITLE_MAX_CHARS)
}

// first exchange reduced to bounded plain text; tool traffic in between is
// skipped so the prompt carries only what the user asked and the final reply
export function extractFirstExchange(
  messages: readonly OllamaMessage[],
  undo: readonly UndoTurn[] = []
): { user: string; assistant: string } | null
{
  const flat = (text: string) => text.replace(/\s+/g, ' ').trim()
  const [userIndex, nextUserIndex = messages.length] = findUserTurnStarts(
    messages,
    undo
  )
  if (userIndex === undefined) return null

  const userMessage = messages[userIndex]!
  const reply = messages.findLast(
    (message, index) =>
      index > userIndex &&
      index < nextUserIndex &&
      message.role === 'assistant' &&
      message.content.trim()
  )
  if (!reply) return null

  const user = ellipsize(
    flat(userMessage.displayContent ?? userMessage.content),
    TITLE_PROMPT_USER_CHARS
  )
  const assistant = ellipsize(flat(reply.content), TITLE_PROMPT_REPLY_CHARS)
  if (!user || !assistant) return null
  return { user, assistant }
}

// one plain chat call collecting the full output; any failure -> null so the
// heuristic title simply stays
export async function requestSessionTitle(
  client: AgentInferenceClient,
  model: string,
  exchange: { user: string; assistant: string },
  signal?: AbortSignal,
  numCtx?: number
): Promise<string | null>
{
  let text = ''
  try
  {
    for await (const chunk of client.chatStream(
      {
        model,
        messages: [
          { role: 'system', content: TITLE_SYSTEM_PROMPT },
          {
            role: 'user',
            content: `User: ${exchange.user}\n\nAssistant: ${exchange.assistant}`,
          },
        ],
        // a title is a few words, but a model that thinks anyway needs the room
        num_predict: 512,
        think: false,
        // reuse the session pin & shift mode so this request does not reload the runner
        num_ctx: numCtx,
        strictContext: true,
      },
      signal
    ))
    {
      if (signal?.aborted) return null
      text += chunk.message.content ?? ''
      // a cut title is worse than the first prompt it would replace
      if (
        chunk.done_reason === 'length' ||
        chunk.done_reason === 'context_length'
      )
        return null
    }
  }
  catch
  {
    return null
  }
  return sanitizeSessionTitle(text)
}

export interface SessionTitleGeneratorDependencies
{
  client: AgentInferenceClient
  // write-back shares the /rename path (store rename + runtime meta update)
  applyTitle: (sessionId: string, title: string) => void
  // applies only while its session is still the active one
  isActiveSession: (sessionId: string) => boolean
  onSettled?: (sessionId: string) => void
}

// at-most-once background titles from the already-loaded local model; every
// path is fire-and-forget and error-swallowing by contract
export class SessionTitleGenerator
{
  private readonly attempted = new Set<string>()
  private readonly generated = new Map<string, string>()
  private readonly pending = new Map<AbortController, Promise<void>>()

  constructor(
    private readonly dependencies: SessionTitleGeneratorDependencies
  )
  {}

  hasAttempted(sessionId: string): boolean
  {
    return this.attempted.has(sessionId)
  }

  isGeneratedTitle(sessionId: string, title: string): boolean
  {
    return this.generated.get(sessionId) === title
  }

  // drop recorded title state when an undone first turn clears the title
  reset(sessionId: string): void
  {
    this.attempted.delete(sessionId)
    this.generated.delete(sessionId)
  }

  // explicit /rename supersedes any generated title for this session
  markRenamed(sessionId: string): void
  {
    this.generated.delete(sessionId)
  }

  // foreground work and shutdown retire the optional background inference
  cancel(): Promise<void>
  {
    for (const controller of this.pending.keys()) controller.abort()
    return Promise.all(this.pending.values()).then(() => undefined)
  }

  // offer a title after an accepted turn settles; never throws & never blocks
  offer(
    meta: SessionMeta,
    model: string,
    numCtx?: number,
    client = this.dependencies.client
  ): void
  {
    if (this.attempted.has(meta.id)) return

    const stored = loadSession(meta.id)
    if (!stored) return

    // only fresh first exchanges earn a generation: exactly one user prompt so
    // far keeps multi-tool openings eligible while resumed sessions skip
    const userPrompts = findUserTurnStarts(stored.messages, stored.undo).length
    if (userPrompts !== 1) return

    // heuristic-only titles are replaceable; explicit /rename wins forever
    if (stored.meta.title !== derivedSessionTitle(stored.messages)) return

    const exchange = extractFirstExchange(stored.messages, stored.undo)
    if (!exchange) return

    this.attempted.add(meta.id)
    const sampledTitle = stored.meta.title
    void this.cancel()
    const controller = new AbortController()
    const task = requestSessionTitle(
      client,
      model,
      exchange,
      controller.signal,
      numCtx
    )
      .then((title) =>
      {
        if (!title || controller.signal.aborted) return
        // re-check right before applying: renames mid-flight always win
        const current = loadSession(meta.id)
        if (!current || current.meta.title !== sampledTitle) return
        if (!this.dependencies.isActiveSession(meta.id)) return
        this.dependencies.applyTitle(meta.id, title)
        this.generated.set(meta.id, title)
      })
      .catch(() =>
      {
        // title generation must never disturb the turn loop
      })
      .finally(() =>
      {
        this.pending.delete(controller)
        try
        {
          this.dependencies.onSettled?.(meta.id)
        }
        catch
        {
          // title cleanup must never interrupt the next turn
        }
      })
    this.pending.set(controller, task)
  }
}
