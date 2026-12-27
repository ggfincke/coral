// src/tui/App.tsx
// render the interactive terminal view and route user input

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { Box, Static, Text, useApp, useStdout } from 'ink'
import type { OutputBlock } from './transcript/types.js'
import type { Agent } from '../agent/agent.js'
import type { OllamaThinkingLevel } from '../ollama/metadata.js'
import { parseModelRef } from '../providers/model-ref.js'
import { clamp } from '../utils/clamp.js'
import { buildModelPickerLines } from './model/model-picker.js'
import { buildWelcomeLines } from './shell/welcome.js'
import {
  buildTranscriptLayout,
  centerLinesVertical,
  maxScrollOffset,
  padLinesTop,
  sliceViewport,
} from './transcript/transcript.js'
import PromptInput, {
  InputCursor,
  type PromptReset,
  type PromptSubmitKind,
} from './prompt/prompt-input.js'
import { loadHighlighter } from './transcript/code-highlight.js'
import { formatBlockPlain } from './transcript/plain.js'
import {
  toggleNewestToolResult,
  isExpandableBlock,
  toolResultExpansionKey,
} from './transcript/expansion.js'
import { runInExternalEditor } from './prompt/editor-handoff.js'
import { loadPrefs, savePrefs } from '../config/prefs.js'
import { coralConfigIssues } from '../config/permissions.js'
import { workspaceToolGrants } from '../config/tool-grants.js'
import {
  buildBell,
  buildDesktopNotification,
  shouldNotifyFocusAware,
} from './shell/notify.js'
import {
  buildTerminalTitle,
  formatBlockedTitle,
  formatIdleTitle,
  formatRunningTitle,
  RESTORE_TERMINAL_TITLE,
  SAVE_TERMINAL_TITLE,
} from './shell/title.js'
import { useCoralInput } from './input/use-coral-input.js'
import { buildKey } from './input/terminal-input.js'
import { useLiveState } from './input/use-live-state.js'
import { useTerminalModes } from './input/use-terminal-modes.js'

// queued-message rows shown above the composer before an overflow summary
const QUEUE_PREVIEW_ROWS = 3
// tallest draft
const MAX_BOX_ROWS = 17
import CommandPalette from './palette/command-palette.js'
import { panelBottom, panelRow, panelTop, type Panel } from './paint.js'
import {
  activeFills,
  getThemeGeneration,
  inkColor,
  style,
  type Role,
} from './theme.js'
import { expandTabs, physicalLines, visibleWidth } from './wrap.js'
import {
  buildFrame,
  buildHeaderLine,
  buildQueueRow,
  type Hint,
} from './shell/layout.js'
import { toErrorMessage } from '../utils/errors.js'
import { sanitizeUntrustedText } from '../utils/untrusted-text.js'
import {
  commandCompletions,
  commandInfos,
  dispatchCommand,
  keybindingInfos,
  parseCommand,
  resolveSlashSkill,
} from './commands/registry.js'
import type { CommandContext } from './commands/contracts.js'
import { runAdmittedCommand } from './commands/command-operation.js'
import {
  effectiveChordFor,
  metaKeyLabel,
  resolveKeybindingConfig,
  type KeybindingAction,
} from './input/keybindings.js'
import { parseMentions } from './prompt/mentions.js'
import {
  formatPermissionModeChange,
  formatPermissionModeLocked,
  formatPermissionModeUnchanged,
} from './commands/runtime-output.js'
import { useInputHistory } from './prompt/use-input-history.js'
import {
  type InteractiveSessionView,
  useInteractiveSession,
} from './session/use-interactive-session.js'
import { resolveStartupSession } from './session/agent-session.js'
import { getCwd } from '../cwd.js'
import {
  buildApprovalContent,
  buildConfirmContent,
  buildMcpApprovalContent,
  formatRejectReasonRow,
  promptBoxMinRows,
  reduceRejectReasonKey,
  renderPromptBox,
  resolveApprovalKey,
  unmatchedKeyHint,
} from './run/approval-box.js'
import { clearTimerRef } from './run/clear-timer-ref.js'
import { buildStatusLine, describeRunStage } from './run/status-line.js'
import { LineList } from './components/line-list.js'
import { buildTodoPanel, buildTodoSummary } from './transcript/todo-panel.js'
import BacktrackSelector from './transcript/backtrack-selector.js'
import TranscriptPager from './transcript/transcript-pager.js'
import {
  buildBacktrackTurns,
  type BacktrackTurn,
} from './transcript/backtrack.js'
import { systemBlock } from './commands/output.js'
import { useModelPicker } from './model/use-model-picker.js'
import SessionPicker from './sessions/picker.js'
import JobPanel from './jobs/panel.js'
import { buildPaletteEntries, type PaletteEntry } from './palette/palette.js'
import {
  isPersistentGrantEligible,
  isSessionGrantEligible,
  type OperationHandle,
  type ToolGrantPersistence,
} from './session/interactive-runtime.js'
import { useAgentTurn } from './run/use-agent-turn.js'
import {
  clearQueuedMessages,
  dequeueOldestMessage,
  emptyMessageQueue,
  enqueueMessage,
  editQueuedMessage,
  holdWaitingMessages,
  pauseMessageQueue,
  removeQueuedMessage,
  resumeMessageQueue,
  formatQueueLines,
  promoteNewestForEdit,
} from './run/message-queue.js'

export interface AppProps
{
  model?: string
  cwd?: string
  initialPrompt?: string
  host: string
  think: boolean
  thinking?: OllamaThinkingLevel
  yolo: boolean
  resumeSessionId?: string
}

const SCROLL_LINES = 3
// warn once estimated context reaches this share of the prompt limit
const CTX_LOW_RATIO = 0.8
// second escape inside this window opens the backtrack selector
const BACKTRACK_DOUBLE_ESC_MS = 700
// how long the first ctrl+c of a guarded exit waits for its second, & how long
// after a run a press still counts as meant for that run
const EXIT_CONFIRM_MS = 1000
// keeps the ~50 ms load clear of the first paint
const HIGHLIGHTER_WARMUP_MS = 500
// quiet period after the last resize event before the transcript re-wraps
const RESIZE_SETTLE_MS = 80
// how long typing must stop before a letter can answer a prompt
const PROMPT_QUIET_MS = 500

interface SlashDispatchResult
{
  admitted: boolean
  handled: boolean
}

interface RawFeedState
{
  key: string
  emitted: ReadonlySet<number>
  items: OutputBlock[]
}

const EMPTY_RAW_FEED: RawFeedState = {
  key: '',
  emitted: new Set(),
  items: [],
}

function isRawBlockReady(block: OutputBlock, showThinking: boolean): boolean
{
  if (block.type === 'tool_call' && !block.status) return false
  if (!showThinking && block.type === 'thinking') return false
  return true
}

// build the append-only <Static> queue for raw mode: settled blocks print right
// away even while a tool call runs, & updates pause while Ink is suspended
function syncRawFeed(
  current: RawFeedState,
  key: string,
  output: readonly OutputBlock[],
  showThinking: boolean,
  suspended: boolean
): RawFeedState
{
  if (!key) return current.key === '' ? current : EMPTY_RAW_FEED
  if (suspended) return current

  const reset = current.key !== key
  const emitted = reset ? new Set<number>() : new Set(current.emitted)
  const items = reset ? [] : [...current.items]
  let changed = reset
  for (let index = 0; index < output.length; index++)
  {
    if (emitted.has(index)) continue
    const block = output[index]!
    if (!isRawBlockReady(block, showThinking)) continue
    emitted.add(index)
    items.push(block)
    changed = true
  }
  return changed ? { key, emitted, items } : current
}

export default function App({
  model,
  host,
  think,
  thinking,
  yolo: initialYolo,
  resumeSessionId,
  cwd,
  initialPrompt,
}: AppProps)
{
  const { exit } = useApp()
  const { stdout } = useStdout()
  const terminal = stdout as typeof process.stdout

  const [resumeSession] = useState(
    () => resolveStartupSession(resumeSessionId).session
  )
  const [paletteOpen, setPaletteOpen] = useState(false)
  // full-screen transcript pager; it yields to approval prompts (one effect below)
  const [pagerOpen, setPagerOpen] = useState(false)
  // /resume overlay: fuzzy saved-session picker with transcript previews
  const [sessionPickerOpen, setSessionPickerOpen] = useState(false)
  const [jobsOpen, setJobsOpen] = useState(false)
  // esc-esc fork selector over prior user prompts; idle-only
  const [backtrackOpen, setBacktrackOpen] = useState(false)
  // the composer's text when the selector opened, w/ its pastes written out
  const backtrackDraftRef = useRef('')
  const [backtrackArmed, setBacktrackArmed] = useState(false)
  const lastEscapeAtRef = useRef(0)
  const backtrackHintTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null
  )
  const [input, inputRef, setInput] = useLiveState('')
  const [exitArmed, exitArmedRef, setExitArmed] = useLiveState(false)
  const [promptReset, setPromptReset] = useState<PromptReset>({
    epoch: 0,
    kind: 'external',
  })
  const composerSubmissionRef = useRef<{ kind: PromptSubmitKind } | null>(null)
  const [promptHeight, setPromptHeight] = useState(1)
  // prompts typed while a run is active; drained as autosends at the boundary.
  // keys & autosend read the ref, since a message can leave before a redraw
  const [queued, queuedRef, setQueued] = useLiveState(emptyMessageQueue)
  const holdQueue = useCallback(
    () => setQueued(holdWaitingMessages),
    [setQueued]
  )
  const [showThinking, setShowThinking] = useState(true)
  // raw scrollback: styled transcript replaced by a plain full-history dump
  const [rawMode, setRawModeState] = useState(false)
  const [terminalSuspended, setTerminalSuspended] = useState(false)
  const [rawFeed, setRawFeed] = useState<RawFeedState>(EMPTY_RAW_FEED)
  const { focused: terminalFocused, suspendTerminal: suspendTerminalInner } =
    useTerminalModes({
      enableMouseTracking: !rawMode,
    })
  const suspendTerminal = useCallback(
    async (callback: () => Promise<void>) =>
    {
      setTerminalSuspended(true)
      try
      {
        await suspendTerminalInner(callback)
      }
      finally
      {
        setTerminalSuspended(false)
      }
    },
    [suspendTerminalInner]
  )
  const rawModeRef = useRef(false)
  const setRawMode = useCallback((enabled?: boolean) =>
  {
    const next = enabled ?? !rawModeRef.current
    rawModeRef.current = next
    setRawModeState(next)
    return next
  }, [])
  // vi modal editing, persisted across sessions via prefs
  const [viMode, setViModeState] = useState(() => loadPrefs().vim === true)
  const setVimMode = useCallback((enabled: boolean) =>
  {
    setViModeState(enabled)
    savePrefs({ vim: enabled })
  }, [])
  // chord overrides resolve once per mount; /keybindings re-reads prefs live
  const keybindingConfig = useMemo(
    () => resolveKeybindingConfig(loadPrefs().keybindings),
    []
  )
  const chordOverrides = keybindingConfig.lookup
  // re-render when the module-level theme generation changes
  const [themeGeneration, setThemeGeneration] = useState(getThemeGeneration)
  // block new submits while a slash command or in-place model switch is running
  // so command and chat turns cannot overlap
  const [commandRunning, setCommandRunning] = useState(false)
  // body scroll position inside the active approval/confirm prompt
  const [lockedPromptId, setLockedPromptId] = useState<number | null>(null)
  // names the choices after a key the prompt does not take
  const [choiceHint, setChoiceHint] = useState<{
    promptId: number
    text: string
  } | null>(null)
  // rejection reason being typed for one tool prompt; keyed so it self-resets
  const [rejectReason, rejectReasonRef, setRejectReason] = useLiveState<{
    promptId: number
    draft: string
  } | null>(null)
  const [promptScrollOffset, setPromptScrollOffset] = useState(0)
  // a prompt can open in the middle of a sentence meant for the message box, so
  // letters answer it only after a quiet spell, which every letter restarts
  const promptHeldRef = useRef(false)
  const promptHoldTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const holdPromptKeys = useCallback(() =>
  {
    clearTimerRef(promptHoldTimerRef)
    promptHeldRef.current = true
    const timer = setTimeout(() =>
    {
      // keys that piled up behind a slow frame are read before the immediate
      // runs, & they start a new spell
      setImmediate(() =>
      {
        if (promptHoldTimerRef.current === timer) promptHeldRef.current = false
      })
    }, PROMPT_QUIET_MS)
    promptHoldTimerRef.current = timer
  }, [])
  const [scrollOffset, setScrollOffset] = useState(0)
  const [terminalSize, setTerminalSize] = useState({
    columns: terminal.columns ?? 80,
    rows: terminal.rows ?? 24,
  })
  const {
    navigateUp,
    navigateDown,
    addEntry: addHistoryEntry,
    resetNavigation,
    getEntries: getHistoryEntries,
  } = useInputHistory()
  const clearInput = useCallback(() =>
  {
    const kind = composerSubmissionRef.current?.kind ?? 'external'
    composerSubmissionRef.current = null
    setInput('')
    resetNavigation()
    setPromptReset((current) => ({ epoch: current.epoch + 1, kind }))
  }, [resetNavigation, setInput])
  const scrollToLatest = useCallback(() => setScrollOffset(0), [])
  const interactiveViewRef = useRef<InteractiveSessionView>({
    restoreSession()
    {},
    clearSession()
    {},
    resetTokenUsage()
    {},
  })
  const interactiveView = useMemo<InteractiveSessionView>(
    () => ({
      restoreSession: (session, target) =>
        interactiveViewRef.current.restoreSession(session, target),
      clearSession: () => interactiveViewRef.current.clearSession(),
      resetTokenUsage: (estimate) =>
        interactiveViewRef.current.resetTokenUsage(estimate),
    }),
    []
  )

  // persisted grants bind to the asking Agent's workspace, not the launch dir;
  // a failed save degrades to a session grant and is reported once the
  // transcript setter exists
  const reportGrantError = useRef<(message: string) => void>(() => undefined)
  const toolGrantPersistence = useCallback(
    (grantAgent: Agent): ToolGrantPersistence =>
    {
      const grants = workspaceToolGrants(grantAgent.getCwd())
      return {
        isTrusted: (toolName) => grants.isTrusted(toolName),
        trust: (toolName) =>
        {
          try
          {
            grants.trust(toolName)
          }
          catch (error)
          {
            reportGrantError.current(
              `Could not save the workspace grant for ${toolName}: ${toErrorMessage(error)}`
            )
          }
        },
      }
    },
    []
  )

  const interactive = useInteractiveSession({
    model,
    host,
    think,
    thinking,
    initialYolo,
    cwd,
    initialSession: resumeSession,
    exit,
    view: interactiveView,
    toolGrants: toolGrantPersistence,
  })
  const {
    agent,
    sessionCost,
    activeModel,
    yolo,
    contextWindow,
    launchConfigError,
    transition: sessionTransition,
    activePrompt,
    sessionLabelId,
    todos,
    refreshProjectFiles,
    activateModel,
    switchModel,
    setThinking,
    resumeSession: resumeSessionById,
    forkSessionAtTurn,
    saveOperationSession,
    renameCurrentSession,
    clearCurrentSession: clearSession,
    resetTokenUsage,
    setPermissionMode: transitionPermissionMode,
    beginOperation,
    acceptsCommandEvent,
    acceptsCommandTerminal,
    settlePrompt,
    forgetSessionToolGrant,
    clearSessionToolGrants,
    finishCommand,
    runOperation,
    abortActive,
    hasActiveOperation,
    getSessionId,
    getSessionTitle,
    isYolo,
    isAcceptingTransitions,
    shutdown: shutdownInteractive,
  } = interactive

  const abortRun = useCallback(() =>
  {
    holdQueue()
    abortActive()
  }, [abortActive, holdQueue])

  // a queued prompt belongs to the conversation it was typed into; a session
  // switch invalidates the backlog instead of firing it at the new session
  const [queueBinding, setQueueBinding] = useState({
    agent,
    sessionId: sessionLabelId,
  })
  if (
    queueBinding.agent !== agent ||
    queueBinding.sessionId !== sessionLabelId
  )
  {
    setQueueBinding({ agent, sessionId: sessionLabelId })
    // a first save or a move to a new file gives the same conversation an id;
    // only another Agent or an unbound session ends it
    if (queueBinding.agent !== agent || sessionLabelId === null)
    {
      setQueued(emptyMessageQueue())
    }
  }
  const {
    output,
    setOutput,
    runStage,
    runElapsed,
    tokenUsage,
    streamBuffer: streamBuf,
    spinnerTick,
    waitingElapsed,
    showWaitingIndicator,
    transcriptEpoch,
    view: agentTurnView,
    rebuildTranscript,
    run: runAgentTurn,
    isRunning,
    lastOutcome,
    stalled,
  } = useAgentTurn({
    initialSession: resumeSession,
    session: interactive,
    addHistoryEntry,
    clearInput,
    scrollToLatest,
    onInterrupted: holdQueue,
  })
  useEffect(() =>
  {
    interactiveViewRef.current = agentTurnView
  }, [agentTurnView])

  // load the grammars once the first screen is up, not at the first code block
  useEffect(() =>
  {
    const timer = setTimeout(loadHighlighter, HIGHLIGHTER_WARMUP_MS)
    return () => clearTimeout(timer)
  }, [])

  const reportModelPersistenceError = useCallback(() =>
  {
    setOutput((previous) => [
      ...previous,
      {
        type: 'error',
        content: 'Model changed, but the current session could not be saved.',
      },
    ])
  }, [setOutput])

  useEffect(() =>
  {
    reportGrantError.current = (message) =>
      setOutput((previous) => [
        ...previous,
        { type: 'error', content: message },
      ])
  }, [setOutput])
  const {
    state: pickerState,
    visible: pickerVisible,
    errorTitle: pickerErrorTitle,
    error: pickerError,
    notice: pickerNotice,
    models,
    selectedIndex: selectedModelIndex,
    reopen: reopenModelPicker,
    retry: retryModelPicker,
    moveSelection: moveModelSelection,
    selectCurrent: selectCurrentModel,
    escape: escapeModelPicker,
    shutdown,
  } = useModelPicker({
    requestedModel: model,
    host,
    initialSession: resumeSession,
    agent,
    activateModel,
    isAcceptingTransitions,
    shutdown: shutdownInteractive,
    onPersistenceError: reportModelPersistenceError,
  })
  const transitioningSession = sessionTransition !== null

  const busy = runStage !== 'idle' || commandRunning || transitioningSession
  const busyRef = useRef(busy)
  const busyEndedAtRef = useRef(-Infinity)
  useLayoutEffect(() =>
  {
    if (busyRef.current && !busy) busyEndedAtRef.current = performance.now()
    busyRef.current = busy
  }, [busy])
  useEffect(() =>
  {
    if (!exitArmed) return
    const timer = setTimeout(() => setExitArmed(false), EXIT_CONFIRM_MS)
    return () => clearTimeout(timer)
  }, [exitArmed, setExitArmed])

  // ctrl+c interrupts what is running, else it exits; it asks for a second
  // press when text would be lost or the key was likely meant for a run
  const abortOrExit = useCallback(() =>
  {
    if (hasActiveOperation())
    {
      setExitArmed(false)
      abortRun()
      return
    }
    // a model switch stops no turn, so the queue keeps going
    if (abortActive())
    {
      setExitArmed(false)
      return
    }
    const guarded =
      inputRef.current.trim() !== '' ||
      queuedRef.current.entries.length > 0 ||
      busyRef.current ||
      performance.now() - busyEndedAtRef.current < EXIT_CONFIRM_MS
    if (guarded && !exitArmedRef.current)
    {
      setExitArmed(true)
      return
    }
    void shutdown()
  }, [
    abortActive,
    abortRun,
    exitArmedRef,
    hasActiveOperation,
    inputRef,
    queuedRef,
    setExitArmed,
    shutdown,
  ])

  const currentCwd = agent?.getCwd() ?? cwd ?? getCwd()

  // report ignored config once per cwd & transcript, & instruction fallback or
  // truncation once per profile and window (/resume, /clear, /undo, and
  // compaction replace the transcript); /status repeats the files
  const noticeKeys = useRef({ config: '', context: '', lastContextText: '' })
  useEffect(() =>
  {
    if (!agent) return
    const configKey = `${transcriptEpoch}:${currentCwd}`
    const shown = noticeKeys.current
    const notices: string[] = []
    if (shown.config !== configKey)
    {
      shown.config = configKey
      shown.lastContextText = ''
      notices.push(...coralConfigIssues(currentCwd).map(sanitizeUntrustedText))
      for (const issue of [
        ...keybindingConfig.errors,
        ...keybindingConfig.conflicts,
      ])
      {
        notices.push(`Keybinding config: ${sanitizeUntrustedText(issue)}`)
      }
    }
    // how much of a file fits depends on the window, & personal instructions
    // switch between local (AGENTS.local.md) and hosted (AGENTS.md) profiles
    const instructionProfile =
      parseModelRef(agent.getModel()).provider === 'ollama' ? 'local' : 'hosted'
    const contextKey = `${configKey}:${instructionProfile}:${contextWindow}`
    if (contextWindow > 0 && shown.context !== contextKey)
    {
      shown.context = contextKey
      const contextNotices = agent.getProjectContextNotices()
      const contextText = contextNotices.join('\n')
      if (contextText && contextText !== shown.lastContextText)
      {
        shown.lastContextText = contextText
        notices.push(...contextNotices)
      }
      else if (!contextText)
      {
        shown.lastContextText = ''
      }
    }
    if (notices.length === 0) return
    setOutput((previous) => [...previous, systemBlock(notices.join('\n'))])
  }, [
    activeModel,
    agent,
    contextWindow,
    currentCwd,
    keybindingConfig,
    setOutput,
    transcriptEpoch,
  ])

  // surface an unsupported launch --thinking before inference so /think auto
  // can recover without waiting for a failed turn
  const shownLaunchErrorRef = useRef('')
  useEffect(() =>
  {
    if (!launchConfigError) return
    const key = `${launchConfigError.generation}:${launchConfigError.message}`
    if (shownLaunchErrorRef.current === key) return
    shownLaunchErrorRef.current = key
    const detail = sanitizeUntrustedText(launchConfigError.message)
    const suffix = detail.includes('/think')
      ? ''
      : `${detail.endsWith('.') ? '' : '.'} Use /think auto to reset to the model default.`
    setOutput((previous) => [
      ...previous,
      { type: 'error', content: `${detail}${suffix}` },
    ])
  }, [launchConfigError, setOutput])

  // the measurement is read only once the window resolves; one line per launch
  // is enough, since /status keeps the reason
  const staleNoticeShown = useRef(false)
  useEffect(() =>
  {
    const stale = contextWindow > 0 ? agent?.getContextCap()?.stale : undefined
    if (!stale || staleNoticeShown.current) return
    staleNoticeShown.current = true
    setOutput((previous) => [
      ...previous,
      systemBlock(`The measured context window may be out of date: ${stale}.`),
    ])
  }, [agent, contextWindow, setOutput])

  const transcriptWidth = Math.max(terminalSize.columns - 2, 1)
  // the whole-session re-wrap follows a settled width so a resize drag costs
  // one layout, not one per event; LineList truncates rows to the live frame
  // until then
  const [layoutColumns, setLayoutColumns] = useState(terminalSize.columns)
  useEffect(() =>
  {
    if (layoutColumns === terminalSize.columns) return
    const timer = setTimeout(
      () => setLayoutColumns(terminalSize.columns),
      RESIZE_SETTLE_MS
    )
    return () => clearTimeout(timer)
  }, [layoutColumns, terminalSize.columns])
  const transcriptLayoutWidth = Math.max(layoutColumns - 2, 1)
  const sessionPickerVisible =
    sessionPickerOpen && !pickerVisible && !jobsOpen && Boolean(agent)
  const paletteVisible =
    paletteOpen &&
    !pickerVisible &&
    !sessionPickerVisible &&
    !jobsOpen &&
    Boolean(agent)

  // render the controller's one active blocking prompt
  const activePromptContent = useMemo(() =>
  {
    if (activePrompt?.kind === 'mcp')
    {
      return buildMcpApprovalContent(activePrompt.request)
    }
    if (activePrompt?.kind === 'tool')
    {
      return buildApprovalContent(
        activePrompt.toolName,
        activePrompt.args,
        transcriptWidth,
        activePrompt.diff,
        activePrompt.previewMessage,
        activePrompt.presentation,
        {
          persistable: isPersistentGrantEligible(activePrompt),
          promoted: activePrompt.promoted === true,
          protectedPath: activePrompt.protectedPath === true,
          previewOmitted: activePrompt.previewOmitted === true,
          resolvedPath: activePrompt.resolvedPath,
        }
      )
    }
    if (activePrompt?.kind === 'doom')
    {
      return buildConfirmContent(activePrompt.message, 'doom loop')
    }
    return null
  }, [activePrompt, transcriptWidth])
  const todoPanelLines = useMemo(
    () => buildTodoPanel(todos, transcriptWidth),
    // styled rows, so a theme switch has to rebuild them
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [todos, transcriptWidth, themeGeneration]
  )
  const promptActive = Boolean(activePromptContent)
  const promptLocked = promptActive && lockedPromptId === activePrompt?.id
  const reasonDraft =
    activePrompt?.kind === 'tool' && rejectReason?.promptId === activePrompt.id
      ? rejectReason.draft
      : null
  const pickerOverlay =
    pickerVisible ||
    paletteVisible ||
    backtrackOpen ||
    sessionPickerVisible ||
    jobsOpen
  const pagerVisible =
    pagerOpen && Boolean(agent) && !promptActive && !pickerVisible && !rawMode
  const showComposer = Boolean(agent) && !pickerOverlay && !promptActive
  const promptLimit = contextWindow > 0 && agent ? agent.getPromptLimit() : 0
  const ctxLow =
    promptLimit > 0 &&
    agent !== null &&
    agent.getEstimatedTokens() >= promptLimit * CTX_LOW_RATIO
  // what the status row says, plus a hint beside it or on the last row
  let activity = 'ready'
  let elapsed: string | null = null
  let activityHint = ''
  let keyHint = ''
  if (jobsOpen)
  {
    activity = 'durable coding tasks'
    keyHint = 'background execution continues after closing the viewer'
  }
  else if (paletteVisible)
  {
    keyHint = 'enter runs · esc closes'
  }
  else if (backtrackOpen)
  {
    activity = 'backtrack'
    keyHint = 'enter forks · esc cancels'
  }
  else if (sessionPickerVisible)
  {
    activity = 'resume session'
    keyHint = 'esc cancels'
  }
  else if (pickerVisible)
  {
    activity =
      pickerState === 'loading'
        ? 'loading models…'
        : pickerState === 'error'
          ? 'model unavailable'
          : `${models.length} models available`
    const dismiss = `esc/ctrl+c ${agent ? 'returns' : 'quits'}`
    if (pickerState === 'loading') keyHint = dismiss
    else if (pickerState === 'error') keyHint = `r retries · ${dismiss}`
    else if (!models.length) keyHint = `r reloads · ${dismiss}`
    else keyHint = `enter selects · ${dismiss}`
  }
  else if (promptActive)
  {
    keyHint =
      reasonDraft !== null
        ? 'enter rejects with reason · esc rejects · backspace on empty returns'
        : choiceHint &&
            choiceHint.promptId === activePrompt?.id &&
            !promptLocked
          ? choiceHint.text
          : (activePromptContent?.hint ?? '')
    activity = 'waiting for your approval'
    elapsed = runElapsed
  }
  else if (scrollOffset > 0)
  {
    activity = isRunning
      ? `scrollback · ${describeRunStage(runStage)}`
      : `scrollback · ${scrollOffset} lines above`
    if (isRunning) elapsed = runElapsed ?? '0.0s'
    activityHint = isRunning
      ? 'ctrl+c interrupts · pgdn returns'
      : 'pgdn returns'
  }
  else if (isRunning)
  {
    activity = describeRunStage(runStage)
    elapsed = runElapsed
    activityHint = 'ctrl+c interrupts'
  }
  else if (sessionTransition)
  {
    activity =
      sessionTransition.kind === 'model'
        ? sessionTransition.phase === 'precommit'
          ? 'switching model…'
          : 'finishing model update…'
        : sessionTransition.kind === 'permission'
          ? 'finishing permission update…'
          : 'finishing session update…'
    activityHint =
      sessionTransition.owner === 'command' &&
      sessionTransition.phase === 'precommit'
        ? 'ctrl+c interrupts'
        : sessionTransition.phase === 'committed_cleanup'
          ? 'cleanup in progress'
          : 'ctrl+c interrupts'
  }
  else if (commandRunning)
  {
    activity = 'running command…'
    activityHint = 'ctrl+c interrupts'
  }
  else if (backtrackArmed)
  {
    activityHint = 'esc again -> fork from an earlier prompt'
  }
  // outranks the other hints, or the first press looks ignored
  if (exitArmed && showComposer) activityHint = 'ctrl+c again quits'
  const notices = [
    ...(stalled && isRunning ? ['no tokens'] : []),
    ...(ctxLow
      ? [agent.getMessageCount() >= 4 ? 'ctx low · /compact' : 'ctx low']
      : []),
  ]
  const activityMark: Role = promptActive ? 'warning' : busy ? 'mark' : 'stem'
  const approvalPinnedRows = activePromptContent
    ? promptBoxMinRows(activePromptContent, transcriptWidth)
    : 0
  useEffect(() =>
  {
    if (promptActive) setPagerOpen(false)
  }, [promptActive])
  const expandChord = effectiveChordFor('toggle-tool-output', chordOverrides)
  const editorChord = effectiveChordFor('open-editor', chordOverrides)
  const paletteChord = effectiveChordFor('open-palette', chordOverrides)
  const toggleThinkingChord = effectiveChordFor(
    'toggle-thinking',
    chordOverrides
  )
  // the toggle-tool-output target depends on the viewport, whose height
  // depends on this frame, so its hint reserves the widest text needed
  const expandColumns = useMemo(() =>
  {
    if (!expandChord) return 0
    const names = rawMode
      ? []
      : output
          .filter(isExpandableBlock)
          .map((block) => (block.type === 'tool_result' ? block.toolName : ''))
    return names.length
      ? visibleWidth(`${expandChord} collapses  #${output.length}`) +
          Math.max(...names.map(visibleWidth))
      : 0
  }, [expandChord, output, rawMode])
  const needRows = promptActive ? approvalPinnedRows : jobsOpen ? 10 : 4
  // air & rules go before a prompt or a draft loses rows it could fill
  const promptBoxRows = useMemo(
    () =>
      activePromptContent
        ? renderPromptBox(
            activePromptContent,
            transcriptWidth,
            terminalSize.rows,
            0
          ).lines.length
        : 0,
    [activePromptContent, transcriptWidth, terminalSize.rows]
  )
  const comfortRows = (showQueue: boolean) =>
  {
    if (promptActive) return Math.max(approvalPinnedRows + 3, promptBoxRows + 5)
    if (!showComposer) return needRows + 6
    // the editor reports a height already cut to its budget, so a full budget
    // counts as wanting one row more
    const draftRows = Math.min(promptHeight + 1, MAX_BOX_ROWS)
    const queueRows = showQueue
      ? Math.min(queued.entries.length, QUEUE_PREVIEW_ROWS)
      : 0
    return Math.max(needRows + 6, draftRows + queueRows + 2 + 6)
  }
  const drawFrame = (expandHint: string, showQueue: boolean) =>
  {
    const hints: Hint[] = []
    if (showComposer && expandColumns > 0)
      hints.push({ text: expandHint, columns: expandColumns })
    if (activityHint)
      hints.push({ text: activityHint, columns: visibleWidth(activityHint) })
    const pausedKeys = `${queued.entries.length} queued · paused · /queue resume`
    const queueEditKey = `${metaKeyLabel()}+backspace`
    const queueKeys = queued.paused
      ? pausedKeys
      : `${queueEditKey} edits newest · /queue controls`
    const submitKey = `${viMode ? ':wq' : 'enter'} ${isRunning ? 'queues' : 'sends'}`
    const hidden = queued.entries.length > 0 && !showQueue
    const composerKeys =
      hidden && queued.paused
        ? `${pausedKeys} · ${submitKey}`
        : isRunning
          ? [
              submitKey,
              hidden
                ? `${queueEditKey} edits queued`
                : editorChord
                  ? `${editorChord} editor`
                  : '',
            ]
              .filter(Boolean)
              .join(' · ')
          : [
              submitKey,
              editorChord ? `${editorChord} editor` : '',
              paletteChord ? `${paletteChord} commands` : '',
              'ctrl+c quit',
            ]
              .filter(Boolean)
              .join(' · ')
    return buildFrame({
      width: transcriptWidth,
      rows: terminalSize.rows,
      header: buildHeaderLine({
        cwd: currentCwd,
        model: activeModel,
        yolo,
        width: transcriptWidth,
      }),
      // the palette titles its own filter box
      status: paletteVisible
        ? null
        : { mark: activityMark, text: activity, elapsed, notices },
      hints,
      keys: [
        ...(promptLocked ? ['Permission mode is locked during approval.'] : []),
        ...(keyHint ? [keyHint] : []),
        ...(showComposer ? [composerKeys] : []),
        ...(showQueue ? [queueKeys] : []),
        ...(paletteVisible ? notices : []),
      ],
      stats: agent
        ? {
            decodeTps: tokenUsage.lastDecodeTps,
            prefillTps: tokenUsage.lastPrefillTps,
            contextTokens: tokenUsage.context,
            contextEstimated: tokenUsage.contextEstimated,
            contextWindow,
            sessionTokens: tokenUsage.prompt + tokenUsage.completion,
            sessionCost,
          }
        : null,
      need: needRows,
      comfort: comfortRows(showQueue),
    })
  }
  // queue controls & previews need one row more than the bare composer
  const queueVisible =
    showComposer &&
    queued.entries.length > 0 &&
    drawFrame('', true).room > needRows
  const availableHeight = drawFrame('', queueVisible).room
  const terminalTooSmall = pagerVisible
    ? terminalSize.columns < 24 || terminalSize.rows < 4
    : terminalSize.columns < 24 || availableHeight < needRows
  // top & bottom edge of the message box
  const composerChromeHeight = 2
  // the editor budget does not depend on its reported height, avoiding a
  // render-measure feedback loop while hints and suggestions appear
  const queueLines = queueVisible
    ? queued.entries
        .slice(
          -Math.min(
            QUEUE_PREVIEW_ROWS,
            Math.max(availableHeight - composerChromeHeight - 5 - 6, 1)
          )
        )
        .map((entry) => buildQueueRow(entry, transcriptWidth))
    : []
  const promptMaxHeight = Math.max(
    Math.min(
      MAX_BOX_ROWS,
      availableHeight - composerChromeHeight - queueLines.length - 6
    ),
    Math.min(
      2,
      Math.max(availableHeight - composerChromeHeight - queueLines.length, 0)
    )
  )
  const allocatedPromptHeight = Math.max(
    Math.min(promptHeight, promptMaxHeight),
    1
  )
  const inputHeight = showComposer
    ? Math.min(promptHeight, promptMaxHeight) +
      composerChromeHeight +
      queueLines.length
    : 0
  const maxPromptRows = Math.max(
    Math.min(
      availableHeight,
      Math.max(approvalPinnedRows, availableHeight - 5)
    ),
    0
  )
  const promptRender = useMemo(
    () =>
      activePromptContent
        ? renderPromptBox(
            activePromptContent,
            transcriptWidth,
            maxPromptRows,
            promptScrollOffset,
            reasonDraft !== null
              ? formatRejectReasonRow(
                  reasonDraft,
                  Math.max(transcriptWidth - 4, 1)
                )
              : undefined
          )
        : null,
    [
      activePromptContent,
      maxPromptRows,
      promptScrollOffset,
      reasonDraft,
      transcriptWidth,
    ]
  )
  const promptBoxLines = promptRender?.lines ?? []
  const approvalHeight = promptActive ? promptBoxLines.length : 0
  const todoBudget = showComposer
    ? Math.max(availableHeight - inputHeight - 6, 0)
    : 0
  const visibleTodoLines =
    todoPanelLines.length <= todoBudget
      ? todoPanelLines
      : todoPanelLines.length > 0 && todoBudget > 0
        ? [buildTodoSummary(todos, transcriptWidth)]
        : []
  const todoHeight = showComposer ? visibleTodoLines.length : 0
  const chatViewportHeight = Math.max(
    availableHeight - inputHeight - approvalHeight - todoHeight,
    0
  )
  const pickerViewportHeight = availableHeight
  const paletteViewportHeight = pickerViewportHeight
  // expansion lives in a module-level WeakMap, so a tick forces the memoized
  // transcript to re-read it
  const [expansionTick, setExpansionTick] = useState(0)
  const transcriptLayout = useMemo(
    () =>
      buildTranscriptLayout({
        cwd: currentCwd,
        blocks: output,
        streaming: streamBuf.text,
        width: transcriptLayoutWidth,
        spinnerTick,
        showWaitingIndicator,
        waitingElapsed,
        streamingThinking: streamBuf.thinking,
        showThinking,
        themeGeneration,
        toggleThinkingChord: toggleThinkingChord ?? null,
      }),
    // not read by the formatter: toggling mutates a module-level WeakMap, so
    // the tick exists purely to invalidate this memo
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      output,
      currentCwd,
      showThinking,
      showWaitingIndicator,
      spinnerTick,
      streamBuf,
      themeGeneration,
      toggleThinkingChord,
      transcriptLayoutWidth,
      waitingElapsed,
      expansionTick,
    ]
  )
  const transcriptLines = transcriptLayout.lines
  // keep a scrolled-up view on the same rows; correcting it while rendering
  // means no frame is drawn w/ the old offset
  const [anchor, setAnchor] = useState({
    lineCount: transcriptLines.length,
    epoch: transcriptEpoch,
  })
  if (
    anchor.lineCount !== transcriptLines.length ||
    anchor.epoch !== transcriptEpoch
  )
  {
    setAnchor({ lineCount: transcriptLines.length, epoch: transcriptEpoch })
    // a compaction replaces rows above the view, so there the distance to the
    // newest row is what stays
    if (scrollOffset > 0 && anchor.epoch === transcriptEpoch)
    {
      setScrollOffset(
        Math.max(scrollOffset + transcriptLines.length - anchor.lineCount, 1)
      )
    }
  }
  const stickyResult = useRef<OutputBlock | null>(null)
  const pendingExpansionAnchor = useRef<{
    block: OutputBlock
    screenRow: number
  } | null>(null)
  const viewportStart = Math.max(
    0,
    transcriptLines.length -
      Math.min(
        scrollOffset,
        maxScrollOffset(transcriptLines.length, chatViewportHeight)
      ) -
      chatViewportHeight
  )
  const expandable = rawMode
    ? []
    : transcriptLayout.results.filter((span) => isExpandableBlock(span.block))
  const visibleResults = expandable.filter(
    (span) =>
      span.end > viewportStart &&
      span.start < viewportStart + chatViewportHeight
  )
  const resultTarget =
    expandable.find(
      (span) =>
        span.block === stickyResult.current &&
        (scrollOffset === 0 || visibleResults.includes(span))
    ) ??
    (scrollOffset === 0
      ? expandable.at(-1)
      : visibleResults.reduce<(typeof visibleResults)[number] | undefined>(
          (best, span) =>
            !best ||
            Math.abs(
              (span.start + span.end) / 2 -
                viewportStart -
                chatViewportHeight / 2
            ) <=
              Math.abs(
                (best.start + best.end) / 2 -
                  viewportStart -
                  chatViewportHeight / 2
              )
              ? span
              : best,
          undefined
        ))
  const expandHint =
    resultTarget && expandChord
      ? `${expandChord} ${toolResultExpansionKey(resultTarget.block) ? 'collapses' : 'expands'} ${resultTarget.block.type === 'tool_result' ? resultTarget.block.toolName : 'result'} #${transcriptLayout.results.indexOf(resultTarget) + 1}`
      : ''
  const frame = drawFrame(expandHint, queueVisible)
  const composerPanel: Panel = {
    fill: 'panel',
    width: transcriptWidth,
    tab: style('user')(
      isRunning
        ? `Queue follow-up${queued.entries.length ? ` · ${queued.entries.length} queued` : ''}`
        : 'Message'
    ),
    outline: 'muted',
  }
  const onToggleToolOutput = useCallback(() =>
  {
    if (!resultTarget) return
    stickyResult.current = resultTarget.block
    pendingExpansionAnchor.current = {
      block: resultTarget.block,
      screenRow: resultTarget.start - viewportStart,
    }
    toggleNewestToolResult([resultTarget.block])
    setExpansionTick((tick) => tick + 1)
  }, [resultTarget, viewportStart])
  const maxOffset = maxScrollOffset(transcriptLines.length, chatViewportHeight)
  const visibleTranscript = sliceViewport(
    transcriptLines,
    chatViewportHeight,
    scrollOffset
  )
  const paddedTranscript = padLinesTop(visibleTranscript, chatViewportHeight)

  const pickerLines =
    pickerState === 'ready'
      ? buildModelPickerLines(
          models,
          selectedModelIndex,
          transcriptWidth,
          pickerViewportHeight,
          Boolean(agent),
          pickerNotice
        )
      : physicalLines(
          (pickerState === 'loading'
            ? ['Loading models…', `Ollama host: ${host}`]
            : [pickerErrorTitle, `Ollama host: ${host}`, '', pickerError]
          ).map((line) => expandTabs(sanitizeUntrustedText(line))),
          transcriptWidth
        )
  const visiblePicker = padLinesTop(
    pickerLines.slice(-pickerViewportHeight),
    pickerViewportHeight
  )

  // fork targets come from conversation storage so indices line up with
  // messages; transcript blocks are a projection of these same turns
  const backtrackTurns = useMemo(
    () =>
      backtrackOpen && agent
        ? buildBacktrackTurns(agent.getMessages(), agent.getUndoStack())
        : [],
    [agent, backtrackOpen]
  )

  // launch splash: shown only while the conversation is empty, then scrolls away
  const welcomeLines = useMemo(
    () =>
      buildWelcomeLines({
        width: transcriptWidth,
        rows: chatViewportHeight,
        model: activeModel,
        cwd: currentCwd,
      }),
    // styled rows, so a theme switch has to rebuild them
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      transcriptWidth,
      chatViewportHeight,
      activeModel,
      currentCwd,
      themeGeneration,
    ]
  )
  const paddedWelcome = centerLinesVertical(
    welcomeLines.slice(0, chatViewportHeight),
    chatViewportHeight
  )

  // restart at the top whenever the prompt identity or width changes
  useEffect(() =>
  {
    queueMicrotask(() =>
    {
      setPromptScrollOffset(0)
    })
  }, [activePrompt, transcriptWidth])

  useEffect(() =>
  {
    const updateSize = () =>
    {
      setTerminalSize({
        columns: terminal.columns ?? 80,
        rows: terminal.rows ?? 24,
      })
    }

    updateSize()
    terminal.on?.('resize', updateSize)

    return () =>
    {
      terminal.off?.('resize', updateSize)
    }
  }, [terminal])

  // drop a pending backtrack arm hint on unmount
  useEffect(() =>
  {
    return () =>
    {
      if (backtrackHintTimerRef.current)
      {
        clearTimeout(backtrackHintTimerRef.current)
      }
    }
  }, [])

  useEffect(() =>
  {
    const nextLineCount = transcriptLines.length
    const anchor = pendingExpansionAnchor.current
    if (anchor)
    {
      pendingExpansionAnchor.current = null
      const span = transcriptLayout.results.find(
        (entry) => entry.block === anchor.block
      )
      if (span)
        setScrollOffset(
          clamp(
            nextLineCount - chatViewportHeight - span.start + anchor.screenRow,
            0,
            maxScrollOffset(nextLineCount, chatViewportHeight)
          )
        )
    }
  }, [
    output,
    scrollOffset,
    streamBuf,
    transcriptLines.length,
    transcriptLayout,
    chatViewportHeight,
  ])

  useEffect(() =>
  {
    if (scrollOffset <= maxOffset) return

    queueMicrotask(() =>
    {
      setScrollOffset((current) => Math.min(current, maxOffset))
    })
  }, [maxOffset, scrollOffset])

  // the spell starts when a prompt comes on screen, in the same commit that
  // hands it the keys
  const activePromptId = activePrompt?.id
  useLayoutEffect(() =>
  {
    if (activePromptId === undefined || terminalTooSmall) return
    holdPromptKeys()
    return () => clearTimerRef(promptHoldTimerRef)
  }, [activePromptId, holdPromptKeys, terminalTooSmall])

  useCoralInput(
    (ch, key) =>
    {
      if (terminalTooSmall)
      {
        if (key.ctrl && ch.toLowerCase() === 'c') abortOrExit()
        return
      }
      // scroll keys work inside every modal prompt viewport
      if (activePrompt)
      {
        const promptMax = promptRender?.maxOffset ?? 0
        const pageSize = promptRender?.pageSize ?? 1
        const step = key.pageUp || key.pageDown ? pageSize : 1
        if (key.upArrow || key.pageUp || key.wheelUp)
        {
          setPromptScrollOffset((current) => Math.max(current - step, 0))
          return
        }
        if (key.downArrow || key.pageDown || key.wheelDown)
        {
          setPromptScrollOffset((current) =>
            Math.min(current + step, promptMax)
          )
          return
        }
      }

      // an earlier key of this stdin read may have edited the reason
      const liveReason = rejectReasonRef.current
      const liveReasonDraft =
        activePrompt?.kind === 'tool' &&
        liveReason?.promptId === activePrompt.id
          ? liveReason.draft
          : null
      if (activePrompt && liveReasonDraft !== null)
      {
        // modifier chords keep their meaning; everything else edits the reason
        if (key.ctrl || key.meta)
        {
          const chord = resolveApprovalKey(activePrompt.kind, ch, key)
          if (chord === 'abort') abortRun()
          else if (chord === 'locked') setLockedPromptId(activePrompt.id)
          return
        }
        const step = reduceRejectReasonKey(liveReasonDraft, ch, key)
        if (step.kind === 'edit')
        {
          setRejectReason({ promptId: activePrompt.id, draft: step.draft })
        }
        else if (step.kind === 'submit')
        {
          const reason = liveReasonDraft.trim()
          settlePrompt(
            activePrompt.id,
            reason ? { approved: false, reason } : false
          )
        }
        else if (step.kind === 'reject') settlePrompt(activePrompt.id, false)
        else if (step.kind === 'exit')
        {
          setRejectReason(null)
          holdPromptKeys()
        }
        return
      }

      if (activePrompt)
      {
        const action = resolveApprovalKey(activePrompt.kind, ch, key)
        // esc & the ctrl chords work at once, & a wheel tick is not typing
        const typed = !key.escape && !key.wheelUp && !key.wheelDown
        if (typed && action !== 'abort' && action !== 'locked')
        {
          const held = promptHeldRef.current
          holdPromptKeys()
          if (held) return
        }
        const unmatched =
          activePromptContent && unmatchedKeyHint(activePromptContent, ch, key)
        if (unmatched)
        {
          // the locked note beside it could cost the row the prompt needs
          setLockedPromptId(null)
          setChoiceHint({ promptId: activePrompt.id, text: unmatched })
          return
        }
        if (action === 'abort') abortRun()
        else if (action === 'locked') setLockedPromptId(activePrompt.id)
        else if (action === 'reason')
        {
          setRejectReason({ promptId: activePrompt.id, draft: '' })
        }
        else if (action === 'always')
        {
          // protected prompts offer no grant, so the key does nothing there
          if (
            activePrompt.kind !== 'tool' ||
            isSessionGrantEligible(activePrompt)
          )
          {
            settlePrompt(activePrompt.id, { approved: true, always: true })
          }
        }
        else if (action === 'persist')
        {
          // ineligible prompts (MCP, outside-workspace) ignore the key
          if (
            activePrompt.kind === 'tool' &&
            isPersistentGrantEligible(activePrompt)
          )
          {
            settlePrompt(activePrompt.id, {
              approved: true,
              always: true,
              persist: true,
            })
          }
        }
        else if (action === 'approve' || action === 'reject')
        {
          settlePrompt(activePrompt.id, action === 'approve')
        }
        return
      }

      if (pickerVisible)
      {
        if (key.ctrl && ch.toLowerCase() === 'c')
        {
          escapeModelPicker()
          return
        }
        if (pickerState === 'loading')
        {
          if (key.escape) escapeModelPicker()
          return
        }

        if (pickerState === 'error')
        {
          if (ch === 'r' || ch === 'R')
          {
            retryModelPicker()
          }
          else if (key.escape)
          {
            escapeModelPicker()
          }

          return
        }

        if (
          !models.length &&
          ch.toLowerCase() === 'r' &&
          !key.ctrl &&
          !key.meta
        )
          reopenModelPicker()
        else if (key.pageUp || key.pageDown)
          moveModelSelection(key.pageUp ? -10 : 10)
        else if (key.upArrow || key.wheelUp) moveModelSelection(-1)
        else if (key.downArrow || key.wheelDown) moveModelSelection(1)
        else if (/^[jk]+$/.test(ch) && !key.ctrl && !key.meta)
        {
          // letters typed in one read arrive as one run
          for (const letter of ch) moveModelSelection(letter === 'k' ? -1 : 1)
        }
        else if (key.return)
        {
          selectCurrentModel()
        }
        else if (key.escape)
        {
          escapeModelPicker()
        }
      }
    },
    {
      isActive: terminalTooSmall || pickerVisible || Boolean(activePrompt),
      // a paste only types into a rejection reason; approval choices drop it
      onPaste: (text) =>
      {
        const liveReason = rejectReasonRef.current
        if (
          activePrompt?.kind !== 'tool' ||
          liveReason?.promptId !== activePrompt.id
        )
          return
        const step = reduceRejectReasonKey(liveReason.draft, text, buildKey())
        if (step.kind === 'edit')
          setRejectReason({ promptId: activePrompt.id, draft: step.draft })
      },
    }
  )

  // slash-command list and project-file lookup for prompt autocomplete
  const skillToolAvailable = agent?.hasTool('skill') ?? false
  const discoveredSkills = agent?.getSkills()
  const completionCommands = useMemo(
    () => commandCompletions(discoveredSkills, skillToolAvailable),
    [discoveredSkills, skillToolAvailable]
  )
  const paletteEntries = useMemo(
    () =>
      buildPaletteEntries(
        commandInfos(discoveredSkills, skillToolAvailable),
        keybindingInfos(chordOverrides)
      ),
    [chordOverrides, discoveredSkills, skillToolAvailable]
  )
  const refreshFiles = useCallback(
    () => refreshProjectFiles(currentCwd),
    [currentCwd, refreshProjectFiles]
  )

  // own the ask/yolo transition, including no-op handling, output, and errors
  // for ctrl+y and /permissions
  const setPermissionMode = useCallback(
    async (nextYolo: boolean, operation: OperationHandle<Agent>) =>
    {
      const result = await transitionPermissionMode(nextYolo, operation)
      if (result.status === 'unchanged')
      {
        if (!acceptsCommandEvent(operation)) return
        setOutput((prev) => [
          ...prev,
          {
            type: 'system' as const,
            content: formatPermissionModeUnchanged(nextYolo),
          },
        ])
        return
      }
      if (result.status === 'changed')
      {
        if (!acceptsCommandTerminal(operation)) return
        setOutput((prev) => [
          ...prev,
          {
            type: 'system' as const,
            content: formatPermissionModeChange(nextYolo),
          },
        ])
        return
      }
      if (result.status === 'error')
      {
        const acceptsResult = result.committed
          ? acceptsCommandTerminal(operation)
          : acceptsCommandEvent(operation)
        if (!acceptsResult) return
        setOutput((prev) => [
          ...prev,
          {
            type: 'error' as const,
            content: result.committed
              ? `Permission mode changed, but MCP cleanup failed: ${toErrorMessage(result.error)}`
              : `Failed to change permission mode: ${toErrorMessage(result.error)}`,
          },
        ])
      }
    },
    [
      acceptsCommandEvent,
      acceptsCommandTerminal,
      setOutput,
      transitionPermissionMode,
    ]
  )

  const queueHistoryWarning = useCallback(
    (name: string): boolean =>
    {
      if (
        queued.entries.length === 0 ||
        ![
          'new',
          'clear',
          'reset',
          'resume',
          'undo',
          'redo',
          'backtrack',
        ].includes(name)
      )
        return false
      setOutput((previous) => [
        ...previous,
        systemBlock(
          'Queued messages remain. Use /queue resume to finish them or /queue clear to discard them.'
        ),
      ])
      return true
    },
    [queued.entries.length, setOutput]
  )

  const manageQueue = useCallback(
    async (args: string): Promise<void> =>
    {
      const [verb = '', rawId, ...extra] = args.trim().split(/\s+/)
      const action = verb.toLowerCase()
      const print = (message: string) =>
        setOutput((previous) => [...previous, systemBlock(message)])
      // the rows that show a pause are hidden while nothing waits
      const printEmptyPause = () =>
      {
        const { entries, paused } = queuedRef.current
        if (paused && entries.length === 0)
          print(
            'No queued messages. The queue is paused: the next one waits for /queue resume.'
          )
      }
      if (!action)
      {
        if (queued.entries.length)
          print(
            `${queued.paused ? 'Queue paused' : 'Queue running'}\n${formatQueueLines(queued.entries).join('\n')}`
          )
        else if (queued.paused) printEmptyPause()
        else print('No queued messages.')
        return
      }
      const id = Number(rawId)
      const needsId = action === 'edit' || action === 'remove'
      if (
        extra.length ||
        (needsId
          ? !Number.isSafeInteger(id) ||
            !queued.entries.some((entry) => entry.id === id)
          : rawId !== undefined) ||
        !['pause', 'resume', 'clear', 'remove', 'edit'].includes(action)
      )
      {
        print('Usage: /queue [pause|resume|clear|edit <id>|remove <id>]')
        return
      }
      if (
        action === 'edit' &&
        (hasActiveOperation() || runStage !== 'idle' || transitioningSession)
      )
      {
        print(
          'Interrupt the current operation before editing a queued message.'
        )
        return
      }
      if (action === 'pause') setQueued(pauseMessageQueue)
      else if (action === 'resume') setQueued(resumeMessageQueue)
      else if (action === 'clear') setQueued(clearQueuedMessages)
      else if (action === 'remove')
        setQueued((current) => removeQueuedMessage(current, id))
      else if (action === 'edit')
      {
        holdQueue()
        const entry = queued.entries.find((item) => item.id === id)!
        setCommandRunning(true)
        try
        {
          const outcome: { text: string | null } = { text: null }
          await suspendTerminal(async () =>
          {
            outcome.text = (await runInExternalEditor(entry.text)).text
          })
          if (outcome.text !== null)
          {
            const edited = outcome.text.trim()
            const parsed = parseCommand(edited)
            const isSkill =
              parsed !== null &&
              agent !== null &&
              resolveSlashSkill(
                edited,
                agent.getSkills(),
                agent.hasTool('skill')
              )?.kind === 'skill'
            if (parsed !== null && !isSkill)
            {
              print(
                `Cannot save /${sanitizeUntrustedText(parsed.name)} in the message queue; queued entry #${id} was kept.`
              )
            }
            else
            {
              setQueued((current) => editQueuedMessage(current, id, edited))
            }
          }
        }
        catch (error)
        {
          print(
            `Could not edit queued message: ${toErrorMessage(error)}. Check $VISUAL or $EDITOR.`
          )
        }
        finally
        {
          setCommandRunning(false)
        }
      }
      if (action !== 'resume') printEmptyPause()
    },
    [
      agent,
      hasActiveOperation,
      holdQueue,
      queued,
      queuedRef,
      runStage,
      setOutput,
      setQueued,
      suspendTerminal,
      transitioningSession,
    ]
  )

  // the pager may open during a run so a streaming turn can be read in full
  const openTranscript = useCallback(() =>
  {
    if (!agent || rawMode) return
    setPagerOpen(true)
  }, [agent, rawMode])

  const runSlashCommand = useCallback(
    async (
      value: string,
      preserveInput = false
    ): Promise<SlashDispatchResult> =>
    {
      if (
        queueHistoryWarning(
          value.trim().split(/\s+/)[0]!.slice(1).toLowerCase()
        )
      )
        return { admitted: false, handled: true }
      const commandOperation = beginOperation('command')
      if (!commandOperation) return { admitted: false, handled: false }
      const commandAgent = commandOperation.agent
      const acceptsCommand = () => acceptsCommandEvent(commandOperation)
      const acceptsTerminal = () => acceptsCommandTerminal(commandOperation)

      return runAdmittedCommand<SlashDispatchResult>(
        {
          run: (work) => runOperation(commandOperation, work),
          recordHistory: () => addHistoryEntry(value.trim(), getSessionId()),
          onHistoryError: (error) =>
          {
            if (!acceptsTerminal()) return
            setOutput((prev) => [
              ...prev,
              systemBlock(`Prompt history not saved: ${toErrorMessage(error)}`),
            ])
          },
          setRunning: setCommandRunning,
          finish: () => finishCommand(commandOperation),
          onError: (error) =>
          {
            if (acceptsTerminal())
            {
              // an abortable step rethrows the user's own ctrl+c as its reason
              const interrupted =
                commandOperation.signal.aborted &&
                (error === commandOperation.signal.reason ||
                  (error instanceof Error && error.name === 'AbortError'))
              setOutput((prev) => [
                ...prev,
                interrupted
                  ? systemBlock('Command interrupted')
                  : {
                      type: 'error',
                      content: `Command failed: ${toErrorMessage(error)}`,
                    },
              ])
            }
            return { admitted: true, handled: true }
          },
        },
        async () =>
        {
          // ctrl+c or shutdown can fire while waiting for a title cancel
          if (commandOperation.signal.aborted)
          {
            return { admitted: true, handled: true }
          }
          if (!preserveInput) clearInput()
          setScrollOffset(0)

          const cmdCtx: CommandContext = {
            agent: commandAgent,
            activeModel: commandAgent.getModel(),
            host,
            yolo: isYolo(),
            sessionLabelId: getSessionId(),
            sessionTitle: getSessionTitle(),
            signal: commandOperation.signal,
            getCwd: () => commandAgent.getCwd(),
            pushOutput: (...blocks) =>
            {
              if (acceptsCommand()) setOutput((prev) => [...prev, ...blocks])
            },
            pushTerminalOutput: (...blocks) =>
            {
              if (acceptsTerminal()) setOutput((prev) => [...prev, ...blocks])
            },
            clearSession: () =>
            {
              if (acceptsCommand()) clearSession()
            },
            rebuildTranscript: () =>
            {
              if (acceptsTerminal()) rebuildTranscript(commandAgent)
            },
            resetTokenUsage: () =>
            {
              if (acceptsTerminal()) resetTokenUsage()
            },
            reopenModelPicker: () =>
            {
              if (acceptsCommand()) reopenModelPicker()
            },
            switchModel: (nextModel) =>
              switchModel(nextModel, commandOperation),
            setThinking: (nextThinking) =>
              setThinking(nextThinking, commandOperation),
            setYolo: (nextYolo) =>
              setPermissionMode(nextYolo, commandOperation),
            exitApp: () =>
            {
              if (acceptsCommand()) void shutdown()
            },
            resumeSession: (id) =>
              acceptsCommand() && resumeSessionById(id, commandOperation),
            saveCurrentSession: () => saveOperationSession(commandOperation),
            renameCurrentSession: (title) =>
              acceptsCommand() && renameCurrentSession(title),
            notifyThemeChanged: () =>
            {
              if (acceptsCommand()) setThemeGeneration(getThemeGeneration())
            },
            setRawMode,
            setVimMode,
            // /vim reads the live state back to toggle correctly
            isVimMode: () => viMode,
            chordOverrides,
            manageQueue,
            // same workspace binding the runtime consults for approvals
            toolGrants: {
              list: () => workspaceToolGrants(commandAgent.getCwd()).list(),
              revoke: (toolName) =>
              {
                forgetSessionToolGrant(toolName)
                return workspaceToolGrants(commandAgent.getCwd()).revoke(
                  toolName
                )
              },
              // session grants go first: a file that cannot be deleted must
              // not keep them alive
              revokeAll: () =>
              {
                const session = clearSessionToolGrants()
                const saved = workspaceToolGrants(commandAgent.getCwd())
                const workspace = saved
                  .list()
                  .filter((record) => saved.revoke(record.toolName)).length
                return { workspace, session }
              },
            },
          }

          // bare overlay commands open inside the joined command lifetime;
          // they fold case like the registry lookup
          const bareCommand = value.trim().toLowerCase()
          if (bareCommand === '/resume')
          {
            setSessionPickerOpen(true)
            return { admitted: true, handled: true }
          }

          if (bareCommand === '/jobs')
          {
            setJobsOpen(true)
            return { admitted: true, handled: true }
          }

          if (bareCommand === '/transcript')
          {
            if (rawMode)
            {
              setOutput((prev) => [
                ...prev,
                systemBlock(
                  'The transcript pager is off in raw mode; /raw off returns to the styled view'
                ),
              ])
            }
            else openTranscript()
            return { admitted: true, handled: true }
          }

          const handled = await dispatchCommand(value.trim(), cmdCtx)
          return { admitted: true, handled }
        }
      )
    },
    [
      acceptsCommandEvent,
      acceptsCommandTerminal,
      addHistoryEntry,
      openTranscript,
      forgetSessionToolGrant,
      clearSessionToolGrants,
      beginOperation,
      chordOverrides,
      clearInput,
      clearSession,
      finishCommand,
      getSessionId,
      getSessionTitle,
      host,
      isYolo,
      rebuildTranscript,
      renameCurrentSession,
      queueHistoryWarning,
      manageQueue,
      rawMode,
      reopenModelPicker,
      resetTokenUsage,
      resumeSessionById,
      runOperation,
      saveOperationSession,
      setPermissionMode,
      setOutput,
      setRawMode,
      setSessionPickerOpen,
      setThinking,
      setVimMode,
      shutdown,
      switchModel,
      viMode,
    ]
  )

  // for text that starts no turn or command of its own; a full or read-only
  // disk only costs the entry
  const recordHistory = useCallback(
    (text: string) =>
    {
      try
      {
        addHistoryEntry(text, getSessionId())
      }
      catch (error)
      {
        setOutput((previous) => [
          ...previous,
          systemBlock(`Prompt history not saved: ${toErrorMessage(error)}`),
        ])
      }
    },
    [addHistoryEntry, getSessionId, setOutput]
  )

  // the runtime adopts a new child; the original command binding stays retired
  const backtrackToTurn = useCallback(
    async (turn: BacktrackTurn) =>
    {
      if (queueHistoryWarning('backtrack')) return
      setBacktrackOpen(false)
      lastEscapeAtRef.current = 0
      const operation = beginOperation('command')
      if (!operation) return
      await runOperation(operation, () =>
      {
        try
        {
          const result = forkSessionAtTurn(turn.startIndex, operation)
          if (acceptsCommandTerminal(operation))
          {
            setOutput((previous) => [
              ...previous,
              systemBlock(
                result.status === 'forked'
                  ? `Forked ${result.childId} from ${result.parentId}. Original saved; files and todo board stay current.`
                  : result.message
              ),
            ])
          }
          if (result.status === 'forked')
          {
            // up brings back a draft the picked prompt replaces
            const draft = backtrackDraftRef.current.trim()
            if (draft) recordHistory(draft)
            resetNavigation()
            setInput(turn.content)
          }
        }
        finally
        {
          finishCommand(operation)
        }
      })
    },
    [
      acceptsCommandTerminal,
      beginOperation,
      finishCommand,
      forkSessionAtTurn,
      inputRef,
      queueHistoryWarning,
      recordHistory,
      resetNavigation,
      runOperation,
      setInput,
      setOutput,
    ]
  )

  const handleSubmit = useCallback(
    async (value: string, preserveInput = false) =>
    {
      const trimmed = value.trim()
      if (
        !trimmed ||
        promptActive ||
        commandRunning ||
        transitioningSession ||
        jobsOpen
      )
      {
        return
      }

      const parsed = parseCommand(trimmed)
      if (parsed?.name.toLowerCase() === 'queue')
      {
        recordHistory(trimmed)
        if (!preserveInput) clearInput()
        await manageQueue(parsed.args)
        return
      }

      // while a run is active, plain messages & skill invocations queue for
      // autosend at the turn boundary; built-in commands wait until idle. right
      // after a turn messages queue too, behind entries about to be sent
      const waiting = queuedRef.current
      const running = runStage !== 'idle'
      const behindQueue =
        waiting.entries.length > 0 && !waiting.paused && !hasActiveOperation()
      if (running || behindQueue)
      {
        const queuesAsTurn =
          parsed === null ||
          (agent !== null &&
            resolveSlashSkill(
              trimmed,
              agent.getSkills(),
              agent.hasTool('skill')
            )?.kind === 'skill')
        if (queuesAsTurn)
        {
          const next = enqueueMessage(waiting, trimmed)
          if (next === waiting)
          {
            setOutput((prev) => [
              ...prev,
              systemBlock(
                'Message queue is full; the draft remains in the composer'
              ),
            ])
            return
          }
          setQueued(next)
          resetNavigation()
          if (!preserveInput) clearInput()
          return
        }
        if (running)
        {
          // /transcript opens during a run, matching ctrl+l
          if (parsed.name.toLowerCase() === 'transcript' && !parsed.args)
          {
            recordHistory(trimmed)
            if (!preserveInput) clearInput()
            if (rawMode)
            {
              setOutput((prev) => [
                ...prev,
                systemBlock(
                  'The transcript pager is off in raw mode; /raw off returns to the styled view'
                ),
              ])
            }
            else openTranscript()
            return
          }
          setOutput((prev) => [
            ...prev,
            systemBlock(
              `/${sanitizeUntrustedText(parsed.name)} is not available during a run; wait for the run to end.`
            ),
          ])
          return
        }
      }

      // skill names are semantic turns; built-ins stay local commands
      let historyRecorded = false
      if (parsed)
      {
        const skill = agent
          ? resolveSlashSkill(
              trimmed,
              agent.getSkills(),
              agent.hasTool('skill')
            )
          : null
        if (skill?.kind === 'skill')
        {
          await runAgentTurn(skill.prompt, {
            historyRecorded: false,
            preserveInput,
            attachmentPaths: parseMentions(trimmed),
            displayContent: trimmed,
          })
          return
        }
        const result = await runSlashCommand(trimmed, preserveInput)
        if (!result.admitted || result.handled) return
        historyRecorded = true
      }
      await runAgentTurn(value, {
        historyRecorded,
        preserveInput,
        attachmentPaths: parseMentions(value),
      })
    },
    [
      agent,
      clearInput,
      commandRunning,
      jobsOpen,
      openTranscript,
      promptActive,
      queuedRef,
      manageQueue,
      hasActiveOperation,
      rawMode,
      recordHistory,
      resetNavigation,
      runAgentTurn,
      runStage,
      runSlashCommand,
      setOutput,
      setQueued,
      transitioningSession,
    ]
  )
  const handleComposerSubmit = useCallback(
    (value: string, kind: PromptSubmitKind) =>
    {
      const submission = { kind }
      composerSubmissionRef.current = submission
      void handleSubmit(value).finally(() =>
      {
        if (composerSubmissionRef.current === submission)
          composerSubmissionRef.current = null
      })
    },
    [handleSubmit]
  )
  const pendingInitialPrompt = useRef(initialPrompt)
  useEffect(() =>
  {
    if (
      !pendingInitialPrompt.current ||
      !agent ||
      pickerVisible ||
      transitioningSession ||
      commandRunning ||
      runStage !== 'idle' ||
      hasActiveOperation()
    )
      return
    const prompt = pendingInitialPrompt.current
    pendingInitialPrompt.current = undefined
    void handleSubmit(prompt, true)
  }, [
    agent,
    pickerVisible,
    transitioningSession,
    commandRunning,
    runStage,
    hasActiveOperation,
    handleSubmit,
  ])

  // wait for the idle render before autosending; admission takes the same
  // runtime slot as a manual submit and keeps an unsubmitted draft intact
  useEffect(() =>
  {
    if (
      runStage !== 'idle' ||
      promptActive ||
      commandRunning ||
      transitioningSession ||
      pickerOverlay ||
      queued.entries.length === 0 ||
      queued.paused
    )
    {
      return
    }
    let canceled = false
    queueMicrotask(() =>
    {
      if (canceled || hasActiveOperation() || !isAcceptingTransitions()) return
      const next = dequeueOldestMessage(queuedRef.current)
      if (!next) return
      setQueued(next.state)
      const text = next.message.text
      const skill =
        agent && text.trimStart().startsWith('/')
          ? resolveSlashSkill(
              text.trim(),
              agent.getSkills(),
              agent.hasTool('skill')
            )
          : null
      void runAgentTurn(skill?.kind === 'skill' ? skill.prompt : text, {
        historyRecorded: false,
        attachmentPaths: parseMentions(text),
        preserveInput: true,
        ...(skill?.kind === 'skill' ? { displayContent: text.trim() } : {}),
      })
    })
    return () =>
    {
      canceled = true
    }
  }, [
    agent,
    commandRunning,
    hasActiveOperation,
    isAcceptingTransitions,
    pickerOverlay,
    promptActive,
    queued,
    queuedRef,
    runAgentTurn,
    runStage,
    setQueued,
    transitioningSession,
  ])

  // meta+backspace on an empty composer pulls the newest queued message back
  // for editing; returning false lets the normal word-kill proceed
  const handleQueueEdit = useCallback(() =>
  {
    const promoted = promoteNewestForEdit(queuedRef.current)
    if (!promoted) return false

    setQueued(promoted.state)
    resetNavigation()
    setInput(promoted.message.text)
    return true
  }, [queuedRef, resetNavigation, setInput, setQueued])

  // save the outer title before Coral overwrites it and pop it on unmount
  // (including crashes, since Ink unmounts via signalExit)
  useEffect(() =>
  {
    if (!terminal.isTTY || !terminal.writable) return
    terminal.write(SAVE_TERMINAL_TITLE)
    return () =>
    {
      if (!terminal.destroyed && !terminal.writableEnded && terminal.writable)
      {
        try
        {
          terminal.write(RESTORE_TERMINAL_TITLE)
        }
        catch
        {
          // best-effort teardown on a closed terminal
        }
      }
    }
  }, [terminal])

  // terminal title mirrors activity state; written on stage changes only so
  // the braille frame stays static (animation would spam escape writes)
  useEffect(() =>
  {
    const text = promptActive
      ? formatBlockedTitle(currentCwd)
      : runStage === 'idle'
        ? formatIdleTitle(currentCwd)
        : formatRunningTitle(0, currentCwd)
    process.stdout.write(buildTerminalTitle(text))
  }, [currentCwd, promptActive, runStage])

  // notify on completion or approval only while focus is absent or unknown
  const prevRunStageRef = useRef(runStage)
  const prevPromptActiveRef = useRef(promptActive)
  useEffect(() =>
  {
    if (loadPrefs().notifications === false)
    {
      prevRunStageRef.current = runStage
      prevPromptActiveRef.current = promptActive
      return
    }

    let message: string | null = null
    if (
      prevRunStageRef.current !== 'idle' &&
      runStage === 'idle' &&
      !promptActive
    )
    {
      // whoever interrupted a turn already knows it stopped
      if (lastOutcome === 'complete') message = 'turn complete'
      else if (lastOutcome === 'failed') message = 'turn failed'
    }
    else if (!prevPromptActiveRef.current && promptActive)
    {
      message = 'action required'
    }

    if (message && shouldNotifyFocusAware(terminalFocused, true))
    {
      process.stdout.write(
        buildBell() + buildDesktopNotification('coral', message, process.env)
      )
    }
    prevRunStageRef.current = runStage
    prevPromptActiveRef.current = promptActive
  }, [lastOutcome, promptActive, runStage, terminalFocused])

  // keep the append-only raw feed aligned while rendering so <Static> never
  // misses blocks pushed during terminal suspension or while a tool call runs
  const rawFeedKey =
    rawMode && agent ? `${transcriptEpoch}:${showThinking}` : ''
  const nextRawFeed = syncRawFeed(
    rawFeed,
    rawFeedKey,
    output,
    showThinking,
    terminalSuspended
  )
  if (nextRawFeed !== rawFeed) setRawFeed(nextRawFeed)

  const onPageUp = useCallback(() =>
  {
    stickyResult.current = null
    setScrollOffset((current) =>
      clamp(current + Math.max(chatViewportHeight - 1, 1), 0, maxOffset)
    )
  }, [chatViewportHeight, maxOffset])

  const onPageDown = useCallback(() =>
  {
    stickyResult.current = null
    setScrollOffset((current) =>
      clamp(current - Math.max(chatViewportHeight - 1, 1), 0, maxOffset)
    )
  }, [chatViewportHeight, maxOffset])

  const onJumpTop = useCallback(() =>
  {
    stickyResult.current = null
    setScrollOffset(maxOffset)
  }, [maxOffset])

  const onJumpBottom = useCallback(() =>
  {
    stickyResult.current = null
    setScrollOffset(0)
  }, [])

  const onHalfPageUp = useCallback(() =>
  {
    stickyResult.current = null
    setScrollOffset((current) =>
      clamp(
        current + Math.max(Math.floor(chatViewportHeight / 2), 1),
        0,
        maxOffset
      )
    )
  }, [chatViewportHeight, maxOffset])

  const onHalfPageDown = useCallback(() =>
  {
    stickyResult.current = null
    setScrollOffset((current) =>
      clamp(
        current - Math.max(Math.floor(chatViewportHeight / 2), 1),
        0,
        maxOffset
      )
    )
  }, [chatViewportHeight, maxOffset])

  // ctrl+g shares terminal suspension with job control and restores the draft
  const handleOpenEditor = useCallback(
    async (draft: string): Promise<string | null> =>
    {
      let edited: string | null = null
      try
      {
        await suspendTerminal(async () =>
        {
          edited = (await runInExternalEditor(draft)).text
        })
        if (edited !== null) resetNavigation()
      }
      catch (error)
      {
        setOutput((blocks) => [
          ...blocks,
          systemBlock(
            `Editor failed: ${toErrorMessage(error)} Check VISUAL or EDITOR, then retry Ctrl+G.`
          ),
        ])
      }
      finally
      {
        // a prompt that opened behind the editor is on screen only now
        holdPromptKeys()
      }
      return edited
    },
    [holdPromptKeys, resetNavigation, suspendTerminal, setOutput]
  )

  // the composer drops an editor result when the draft was reset meanwhile;
  // say so instead of losing the edit silently
  const handleEditorDiscarded = useCallback(() =>
  {
    setOutput((blocks) => [
      ...blocks,
      systemBlock(
        'Editor result discarded: the draft changed while the editor was open.'
      ),
    ])
  }, [setOutput])

  const onScrollUp = useCallback(() =>
  {
    stickyResult.current = null
    setScrollOffset((current) => clamp(current + SCROLL_LINES, 0, maxOffset))
  }, [maxOffset])

  const onScrollDown = useCallback(() =>
  {
    stickyResult.current = null
    setScrollOffset((current) => clamp(current - SCROLL_LINES, 0, maxOffset))
  }, [maxOffset])

  const onToggleThinking = useCallback(() =>
  {
    setShowThinking((current) => !current)
  }, [])

  const onTogglePermissions = useCallback(() =>
  {
    if (!agent) return
    if (isRunning || commandRunning || transitioningSession || promptActive)
    {
      // reject mid-run MCP enable/disable because the active Agent owns the
      // current tool set
      setOutput((prev) => [
        ...prev,
        {
          type: 'system' as const,
          content: formatPermissionModeLocked(),
        },
      ])
      return
    }

    const operation = beginOperation('command')
    if (!operation) return
    setCommandRunning(true)
    void runOperation(operation, async () =>
    {
      try
      {
        await setPermissionMode(!isYolo(), operation)
      }
      finally
      {
        finishCommand(operation)
        setCommandRunning(false)
      }
    })
  }, [
    agent,
    beginOperation,
    commandRunning,
    finishCommand,
    isYolo,
    isRunning,
    promptActive,
    runOperation,
    setPermissionMode,
    setOutput,
    transitioningSession,
  ])

  const openPalette = useCallback(() =>
  {
    if (
      !agent ||
      isRunning ||
      hasActiveOperation() ||
      // a waiting message starts its turn right after the last one ends
      (queued.entries.length > 0 && !queued.paused) ||
      commandRunning ||
      transitioningSession ||
      promptActive ||
      jobsOpen
    )
    {
      return
    }
    setPaletteOpen(true)
  }, [
    agent,
    commandRunning,
    hasActiveOperation,
    isRunning,
    jobsOpen,
    promptActive,
    queued,
    transitioningSession,
  ])

  const runKeybindingAction = useCallback(
    (action: KeybindingAction) =>
    {
      if (action === 'toggle-thinking')
      {
        onToggleThinking()
      }
      else if (action === 'toggle-permissions')
      {
        onTogglePermissions()
      }
      else if (action === 'page-up')
      {
        onPageUp()
      }
      else if (action === 'page-down')
      {
        onPageDown()
      }
      else if (action === 'open-transcript')
      {
        openTranscript()
      }
    },
    [
      onPageDown,
      onPageUp,
      onTogglePermissions,
      onToggleThinking,
      openTranscript,
    ]
  )

  const onPaletteSelect = useCallback(
    (entry: PaletteEntry) =>
    {
      setPaletteOpen(false)
      if (entry.command)
      {
        // the palette never held the composer text, so the draft stays put
        void handleSubmit(entry.command, true)
        return
      }
      if (entry.action)
      {
        runKeybindingAction(entry.action)
      }
    },
    [handleSubmit, runKeybindingAction]
  )

  // both hand the recalled text back, for keys that share the read
  const onHistoryUp = useCallback(
    (draft: string) =>
    {
      const entry = navigateUp(draft)
      if (entry !== null)
      {
        setInput(entry)
      }
      return entry
    },
    [navigateUp, setInput]
  )

  const onHistoryDown = useCallback(() =>
  {
    const entry = navigateDown()
    if (entry !== null)
    {
      setInput(entry)
    }
    return entry
  }, [navigateDown, setInput])

  // wrap setInput to reset history navigation on manual edits
  const handleInputChange = useCallback(
    (value: string) =>
    {
      resetNavigation()
      setInput(value)
    },
    [resetNavigation, setInput]
  )

  // composer escape keeps interrupt priority during runs; when idle the first
  // press arms esc-esc backtrack and a second press opens the fork selector
  const handleComposerEscape = useCallback(
    (draft: string) =>
    {
      if (hasActiveOperation())
      {
        abortRun()
        return
      }
      if (abortActive()) return

      const now = Date.now()
      if (
        !agent ||
        rawModeRef.current ||
        commandRunning ||
        transitioningSession ||
        now - lastEscapeAtRef.current > BACKTRACK_DOUBLE_ESC_MS
      )
      {
        lastEscapeAtRef.current = now
        setBacktrackArmed(true)
        if (backtrackHintTimerRef.current)
        {
          clearTimeout(backtrackHintTimerRef.current)
        }
        backtrackHintTimerRef.current = setTimeout(() =>
        {
          backtrackHintTimerRef.current = null
          setBacktrackArmed(false)
        }, BACKTRACK_DOUBLE_ESC_MS)
        return
      }

      lastEscapeAtRef.current = 0
      if (backtrackHintTimerRef.current)
      {
        clearTimeout(backtrackHintTimerRef.current)
        backtrackHintTimerRef.current = null
      }
      setBacktrackArmed(false)
      if (queueHistoryWarning('backtrack')) return
      backtrackDraftRef.current = draft
      setBacktrackOpen(true)
    },
    [
      abortActive,
      abortRun,
      agent,
      commandRunning,
      hasActiveOperation,
      queueHistoryWarning,
      transitioningSession,
    ]
  )

  const frameX = terminalSize.columns > 2 ? 1 : 0
  const innerX = frameX + (activeFills() ? 1 : 2)
  const cursorVisible = !terminalSuspended && !terminalTooSmall && !pagerVisible
  const origin = cursorVisible ? { x: frameX, y: frame.head.length } : undefined
  const statusEnd =
    frame.head.length +
    (rawMode ? Number(chatViewportHeight > 0) : chatViewportHeight) +
    frame.status.length
  return (
    <Box
      flexDirection="column"
      width={Math.max(terminalSize.columns, 1)}
      height={rawMode ? undefined : Math.max(terminalSize.rows, 1)}
      paddingX={frameX}
    >
      {rawMode && agent && rawFeed.key !== '' && (
        // keep mounted across overlays so closing one does not replay history;
        // explicit width keeps rows inside paddingX instead of columns + 1
        <Static
          key={rawFeed.key}
          items={rawFeed.items}
          style={{ width: transcriptWidth }}
        >
          {(block, index) => (
            <Text key={index}>
              {expandTabs(formatBlockPlain(block).join('\n')) || ' '}
            </Text>
          )}
        </Static>
      )}
      {terminalTooSmall && (
        <Text wrap="truncate-end" color={inkColor('warning')}>
          {promptActive
            ? 'Answer needed: enlarge the window'
            : 'Enlarge the window to show controls'}
        </Text>
      )}
      {terminalTooSmall && terminalSize.rows > 1 && (
        <Text wrap="truncate-end" color={inkColor('warning')}>
          {exitArmed
            ? 'ctrl+c again quits'
            : hasActiveOperation() || sessionTransition?.phase === 'precommit'
              ? 'ctrl+c interrupts'
              : 'ctrl+c quits'}
        </Text>
      )}
      {pagerVisible && !terminalTooSmall && (
        <TranscriptPager
          originX={frameX}
          active={!terminalSuspended}
          width={transcriptLayoutWidth}
          height={Math.max(terminalSize.rows, 1)}
          transcript={{
            cwd: currentCwd,
            blocks: output,
            streaming: streamBuf.text,
            spinnerTick,
            showWaitingIndicator,
            waitingElapsed,
            streamingThinking: streamBuf.thinking,
            showThinking,
            themeGeneration,
            toggleThinkingChord: toggleThinkingChord ?? null,
          }}
          onClose={() => setPagerOpen(false)}
          onInterrupt={() =>
          {
            if (hasActiveOperation()) abortRun()
            else setPagerOpen(false)
          }}
        />
      )}
      <Box
        flexDirection="column"
        display={terminalTooSmall || pagerVisible ? 'none' : 'flex'}
      >
        <LineList lines={frame.head} />
        <Box
          flexDirection="column"
          height={
            rawMode && !pickerOverlay
              ? undefined
              : pickerOverlay
                ? pickerViewportHeight
                : chatViewportHeight
          }
          flexShrink={0}
          overflowY={rawMode && !pickerOverlay ? undefined : 'hidden'}
        >
          {pickerVisible ? (
            <LineList lines={visiblePicker} />
          ) : jobsOpen && agent ? (
            <JobPanel
              origin={origin}
              active={!terminalTooSmall}
              width={transcriptWidth}
              height={paletteViewportHeight}
              cwd={currentCwd}
              model={activeModel}
              host={host}
              suspendTerminal={suspendTerminal}
              presenter={agent}
              onClose={() => setJobsOpen(false)}
            />
          ) : paletteVisible ? (
            <CommandPalette
              origin={origin}
              active={!terminalTooSmall}
              entries={paletteEntries}
              width={transcriptWidth}
              height={paletteViewportHeight}
              chordOverrides={chordOverrides}
              onSelect={onPaletteSelect}
              onClose={() => setPaletteOpen(false)}
            />
          ) : backtrackOpen ? (
            <BacktrackSelector
              active={!terminalTooSmall}
              turns={backtrackTurns}
              width={transcriptWidth}
              height={paletteViewportHeight}
              onSelect={(turn) => void backtrackToTurn(turn)}
              onClose={() => setBacktrackOpen(false)}
            />
          ) : sessionPickerVisible ? (
            <SessionPicker
              origin={origin}
              cwd={currentCwd}
              active={!terminalTooSmall}
              width={transcriptWidth}
              height={paletteViewportHeight}
              onResume={(id) =>
                {
                // confirm routes through the /resume command so the transition
                // machinery (save -> resumeSessionById) stays the only path
                setSessionPickerOpen(false)
                // a draft outlives the picker, as it does the palette
                void runSlashCommand(`/resume ${id}`, true)
              }}
              onClose={() => setSessionPickerOpen(false)}
            />
          ) : agent ? (
            rawMode ? (
              // native scrollback prints above via Static; keep only the status
              // line inside the live frame when the viewport has room for it
              chatViewportHeight > 0 ? (
                <Text wrap="truncate-end">
                  {style('muted')(
                    buildStatusLine(
                      'raw mode',
                      '/raw off returns to styled view',
                      transcriptWidth
                    )
                  )}
                </Text>
              ) : null
            ) : (
              <LineList
                lines={output.length === 0 ? paddedWelcome : paddedTranscript}
              />
            )
          ) : null}
        </Box>
        <LineList lines={frame.status} />
        {cursorVisible &&
          promptActive &&
          reasonDraft !== null &&
          promptBoxLines.length >= 2 && (
            <InputCursor
              x={
                innerX +
                (reasonDraft
                  ? visibleWidth(
                      formatRejectReasonRow(
                        reasonDraft,
                        Math.max(transcriptWidth - 4, 1)
                      )
                    ) - 1
                  : visibleWidth('reason › '))
              }
              y={statusEnd + promptBoxLines.length - 2}
            />
          )}
        {showComposer && visibleTodoLines.length > 0 && (
          <LineList lines={visibleTodoLines} />
        )}

        {!pickerVisible &&
          !sessionPickerVisible &&
          !jobsOpen &&
          agent &&
          promptActive && <LineList lines={promptBoxLines} />}

        <Box flexDirection="column" display={showComposer ? 'flex' : 'none'}>
          <LineList lines={[...queueLines, panelTop(composerPanel)]} />
          <Box height={allocatedPromptHeight} flexShrink={0} overflowY="hidden">
            <PromptInput
              contentOrigin={
                cursorVisible && showComposer
                  ? {
                      x: innerX + 2,
                      y:
                        statusEnd +
                        visibleTodoLines.length +
                        queueLines.length +
                        1,
                    }
                  : undefined
              }
              width={Math.max(transcriptWidth - 6, 1)}
              maxHeight={promptMaxHeight}
              allocatedHeight={allocatedPromptHeight}
              onHeightChange={setPromptHeight}
              frameRow={(row, index) =>
                panelRow(
                  composerPanel,
                  (index === 0 ? style('user')('› ') : '  ') + row
                )
              }
              value={input}
              reset={promptReset}
              focus={showComposer && !pagerVisible && !terminalTooSmall}
              filesCacheKey={currentCwd}
              completionCommands={completionCommands}
              refreshFiles={refreshFiles}
              onChange={handleInputChange}
              onSubmit={handleComposerSubmit}
              onEscape={handleComposerEscape}
              onInterrupt={abortOrExit}
              onPageUp={onPageUp}
              onPageDown={onPageDown}
              onJumpTop={onJumpTop}
              onJumpBottom={onJumpBottom}
              onHalfPageUp={onHalfPageUp}
              onHalfPageDown={onHalfPageDown}
              onToggleToolOutput={onToggleToolOutput}
              onOpenEditor={handleOpenEditor}
              onEditorDiscarded={handleEditorDiscarded}
              viMode={viMode}
              chordOverrides={chordOverrides}
              onScrollUp={onScrollUp}
              onScrollDown={onScrollDown}
              onToggleThinking={onToggleThinking}
              onTogglePermissions={onTogglePermissions}
              onOpenPalette={openPalette}
              onOpenTranscript={openTranscript}
              onHistoryUp={onHistoryUp}
              onHistoryDown={onHistoryDown}
              onQueueEdit={handleQueueEdit}
              getHistoryEntries={getHistoryEntries}
              placeholder={
                isRunning ? 'queue a follow-up' : 'ask coral anything'
              }
            />
          </Box>
          <LineList lines={[panelBottom(composerPanel)]} />
        </Box>
        <Box width={transcriptWidth + 1} flexShrink={0}>
          <LineList lines={frame.foot} />
        </Box>
      </Box>
    </Box>
  )
}
