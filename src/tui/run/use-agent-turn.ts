// src/tui/run/use-agent-turn.ts
// project Agent turn events into transcript and run presentation state

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from 'react'
import type { Agent } from '../../agent/agent.js'
import { idleContext, requestContext } from './status-line.js'
import type {
  AcceptedTurn,
  AgentEvents,
  TokenUsage,
} from '../../agent/contracts.js'
import type { SessionData } from '../../session/types.js'
import { formatWritePath } from '../../shared/workspace-path.js'
import { previewToolDiff } from '../../tools/preview.js'
import { pluralize } from '../../utils/pluralize.js'
import { toErrorMessage } from '../../utils/errors.js'
import { formatMentionNotice } from '../prompt/mentions.js'
import { formatAutoCompactionResult } from '../commands/conversation-output.js'
import { computeTokensPerSecond, formatElapsed } from '../shell/metrics.js'
import type {
  InteractiveSession,
  InteractiveSessionView,
  TurnCompletion,
} from '../session/use-interactive-session.js'
import { settlementApproved } from '../session/interactive-runtime.js'
import { style } from '../theme.js'
import { buildRestoredBlocks } from '../transcript/restored-blocks.js'
import { failPendingToolCalls } from '../transcript/transcript.js'
import { capStoredOutput } from '../../utils/truncate-output.js'
import { sanitizeUntrustedLine } from '../../utils/untrusted-text.js'
import { sanitizeUntrustedText } from '../transcript/sanitize.js'
import type {
  DiffBlock,
  OutputBlock,
  ToolCallBlock,
} from '../transcript/types.js'
import type { RunStage } from './run-stage.js'
import { useAnimationTimer } from './use-animation-timer.js'
import { useStreamBuffer, type StreamBuffer } from './use-stream-buffer.js'

const FLUSH_INTERVAL = 32
// silence threshold before the status line flags the stream as stalled
const STALL_WARNING_MS = 3_000
// poll cadence while waiting for tokens; skipped entirely in inactive stages
const STALL_POLL_INTERVAL = 250

const SPINNER_INTERVAL = 80

// timer-polled stall flag: token-driven stages measure since the last chunk,
// the waiting stage since the current wait began (each tool result starts a
// new one); a blocking prompt is the user's wait, never a stall
function useStalledFlag(
  runStage: RunStage,
  lastTokenAt: number | null,
  waitStartedAt: number | null,
  promptActive: boolean
): boolean
{
  const [stalled, setStalled] = useState(false)
  const stageActive =
    runStage === 'responding' ||
    runStage === 'thinking' ||
    runStage === 'waiting'
  // the interval reads these through a ref so a token flush or animation
  // render never restarts it (a restart every <250 ms would starve the poll)
  const latest = useRef({ lastTokenAt, waitStartedAt, promptActive })
  useEffect(() =>
  {
    latest.current = { lastTokenAt, waitStartedAt, promptActive }
  }, [lastTokenAt, waitStartedAt, promptActive])

  useEffect(() =>
  {
    let cancelled = false
    if (!stageActive)
    {
      // clear any latched flag once off the effect turn, then skip polling
      queueMicrotask(() =>
      {
        if (!cancelled) setStalled(false)
      })
      return () =>
      {
        cancelled = true
      }
    }

    const check = () =>
    {
      const current = latest.current
      if (current.promptActive)
      {
        setStalled(false)
        return
      }

      const since =
        runStage === 'waiting' ? current.waitStartedAt : current.lastTokenAt
      setStalled(since !== null && Date.now() - since > STALL_WARNING_MS)
    }

    queueMicrotask(() =>
    {
      if (!cancelled) check()
    })
    const timer = setInterval(check, STALL_POLL_INTERVAL)

    return () =>
    {
      cancelled = true
      clearInterval(timer)
    }
  }, [runStage, stageActive])

  return stageActive && !promptActive && stalled
}

type VerificationResult = Parameters<
  NonNullable<AgentEvents['onVerification']>
>[0]

function formatVerification(result: VerificationResult): string
{
  const label = pluralize(result.editCount, 'edit')
  if (result.status === 'pass')
  {
    return `${style('success')('✓ self-check passed')} — ${label} reviewed`
  }
  if (result.status === 'fail')
  {
    const reason =
      (result.reason ? sanitizeUntrustedLine(result.reason) : '') ||
      'change may not match the request'
    return `${style('warning')(`⚠ self-check flagged ${label}`)}: ${reason}${
      result.retrying ? ' — asking the model to fix it' : ''
    }`
  }
  // an errored check never reviewed the edits, so it is not a verdict
  if (result.errored)
  {
    // the Agent's reason repeats the label; keep only the error text
    const detail =
      sanitizeUntrustedLine(
        (result.reason ?? 'unknown error').replace(/^self-check failed: /, '')
      ) || 'unknown error'
    return `${style('warning')('⚠ self-check errored')}, ${label} not reviewed: ${detail}`
  }
  return `self-check inconclusive — ${label} reviewed`
}

// a refused snapshot (one that would not load back) says so once; any other
// failure names its cause, & a move to a new session names both
function persistenceBlocks(completion: TurnCompletion): OutputBlock[]
{
  const blocks: OutputBlock[] = []
  if (completion.copiedFrom && completion.session)
  {
    blocks.push({
      type: 'system',
      content: `Another Coral process changed session ${completion.copiedFrom}, so this conversation continues as session ${completion.session.id}. Both are saved.`,
    })
  }
  for (const notice of completion.saveNotices ?? [])
  {
    blocks.push({ type: 'system', content: notice })
  }
  if (completion.persistence === 'error')
  {
    blocks.push({
      type: 'error',
      content: completion.saveRefused
        ? 'Session save refused: the conversation would not load back from disk, so the last good save is kept.'
        : completion.saveFailure
          ? `Session save failed: ${completion.saveFailure}. This turn may not be available after exit.`
          : 'Session save failed; this turn may not be available after exit.',
    })
  }
  return blocks
}

export interface TokenUsageView
{
  prompt: number
  completion: number
  context: number
  contextEstimated: boolean
  lastPrefillTps: number
  lastDecodeTps: number
}

const EMPTY_TOKEN_USAGE: TokenUsageView = {
  prompt: 0,
  completion: 0,
  context: 0,
  contextEstimated: true,
  lastPrefillTps: 0,
  lastDecodeTps: 0,
}

export interface UseAgentTurnOptions
{
  initialSession: SessionData | null
  session: InteractiveSession
  addHistoryEntry: (text: string, sessionId: string | null) => void
  clearInput: () => void
  scrollToLatest: () => void
  onInterrupted: () => void
}

export interface RunAgentTurnOptions
{
  historyRecorded: boolean
  attachmentPaths: string[]
  // autosends leave a newer unsubmitted composer draft intact
  preserveInput?: boolean
  displayContent?: string
}

export type TurnOutcome = 'complete' | 'failed' | 'interrupted'

export interface AgentTurnController
{
  output: OutputBlock[]
  setOutput: Dispatch<SetStateAction<OutputBlock[]>>
  runStage: RunStage
  runElapsed: string | null
  tokenUsage: TokenUsageView
  streamBuffer: StreamBuffer
  spinnerTick: number
  waitingElapsed: number
  showWaitingIndicator: boolean
  // bumps whenever the whole transcript is replaced (resume, clear, rebuild)
  transcriptEpoch: number
  view: InteractiveSessionView
  rebuildTranscript: (agent?: Agent | null) => void
  run: (value: string, options: RunAgentTurnOptions) => Promise<void>
  isRunning: boolean
  // how the last turn ended; null before the first one & while one runs
  lastOutcome: TurnOutcome | null
  // true while tokens have stopped flowing past the stall threshold
  stalled: boolean
}

// a failed call keeps its output too (a failing command's stdout); the model
// saw it, so the user should be able to as well
export function failedToolResultText(error: string, result: string): string
{
  return result ? `${error}\n${capStoredOutput(result).text}` : error
}

export function useAgentTurn(
  options: UseAgentTurnOptions
): AgentTurnController
{
  const {
    initialSession,
    session,
    addHistoryEntry,
    clearInput,
    scrollToLatest,
    onInterrupted,
  } = options
  const {
    agent,
    activeModel,
    activePrompt,
    acceptsEvent,
    beginOperation,
    checkpointTurn,
    completeTurn,
    getSessionId,
    isCurrentOperation,
    isYolo,
    requestPrompt,
    requestToolApproval,
    runOperation,
  } = session
  // w/o an agent the model picker is up, & adopting one restores the session
  const [output, setOutput] = useState<OutputBlock[]>(() =>
    initialSession && agent
      ? buildRestoredBlocks(initialSession.messages, initialSession.undo, agent)
      : []
  )
  const [runStage, setRunStage] = useState<RunStage>('idle')
  const [lastOutcome, setLastOutcome] = useState<TurnOutcome | null>(null)
  const [transcriptEpoch, setTranscriptEpoch] = useState(0)
  const [waitStartedAt, setWaitStartedAt] = useState<number | null>(null)
  // read by prompt callbacks that resolve after the render that opened them
  const runStageRef = useRef<RunStage>(runStage)
  useEffect(() =>
  {
    runStageRef.current = runStage
  }, [runStage])
  const [runElapsed, setRunElapsed] = useState<string | null>(null)
  const [tokenUsage, setTokenUsage] = useState(() => ({
    ...EMPTY_TOKEN_USAGE,
    context: agent?.getEstimatedTokens() ?? 0,
  }))
  // an in-place /model switch keeps the same Agent & cumulative totals, while
  // the prior model's speeds & measured context no longer apply
  const [modelTrack, setModelTrack] = useState({ agent, model: activeModel })
  if (modelTrack.agent !== agent || modelTrack.model !== activeModel)
  {
    const switchedInPlace =
      modelTrack.agent === agent &&
      agent !== null &&
      modelTrack.model !== activeModel
    setModelTrack({ agent, model: activeModel })
    if (switchedInPlace)
    {
      setTokenUsage((previous) => ({
        ...previous,
        context: agent.getEstimatedTokens(),
        contextEstimated: true,
        lastPrefillTps: 0,
        lastDecodeTps: 0,
      }))
    }
  }
  const runStartTimeRef = useRef<number | null>(null)
  const {
    streamBuf,
    appendText,
    appendThinking,
    consumeBufferedBlocks,
    resetStreamBuffer,
  } = useStreamBuffer(FLUSH_INTERVAL)
  const {
    spinnerTick,
    waitingElapsed,
    showWaitingIndicator,
    startWaiting,
    stopWaiting,
    resetAnimation,
  } = useAnimationTimer(runStage, SPINNER_INTERVAL)

  // each entry into the waiting stage restarts both the shimmer and the
  // stall baseline
  const beginWait = useCallback(() =>
  {
    setWaitStartedAt(Date.now())
    startWaiting()
  }, [startWaiting])

  // no tokens for a while (or a long silent wait for the first one) flags a
  // stalled stream; polled by a short interval so the flag clears itself
  const stalled = useStalledFlag(
    runStage,
    streamBuf.lastTokenAt,
    waitStartedAt,
    activePrompt !== null
  )

  const resetRunState = useCallback(() =>
  {
    resetStreamBuffer()
    resetAnimation()
    setRunStage('idle')
    setWaitStartedAt(null)
    runStartTimeRef.current = null
  }, [resetAnimation, resetStreamBuffer])

  const restoreSession = useCallback(
    (restored: SessionData, target: Agent) =>
    {
      setOutput(buildRestoredBlocks(restored.messages, restored.undo, target))
      setTranscriptEpoch((epoch) => epoch + 1)
      setTokenUsage({
        ...EMPTY_TOKEN_USAGE,
        context: target.getEstimatedTokens(),
      })
      resetRunState()
      scrollToLatest()
    },
    [resetRunState, scrollToLatest]
  )

  const clearSession = useCallback(() =>
  {
    setOutput([])
    setTranscriptEpoch((epoch) => epoch + 1)
    setTokenUsage(EMPTY_TOKEN_USAGE)
    resetRunState()
    scrollToLatest()
  }, [resetRunState, scrollToLatest])

  const resetTokenUsage = useCallback((estimatedTokens: number) =>
  {
    setTokenUsage({ ...EMPTY_TOKEN_USAGE, context: estimatedTokens })
  }, [])

  const view = useMemo<InteractiveSessionView>(
    () => ({ restoreSession, clearSession, resetTokenUsage }),
    [clearSession, resetTokenUsage, restoreSession]
  )

  // the scroll position is left alone, so an automatic compaction does not
  // move someone who is reading further up
  const replaceTranscript = useCallback((target: Agent | null) =>
  {
    setOutput(
      target
        ? buildRestoredBlocks(
            target.getMessages(),
            target.getUndoStack(),
            target
          )
        : []
    )
    setTranscriptEpoch((epoch) => epoch + 1)
    setTokenUsage((previous) => ({
      ...previous,
      context: target?.getEstimatedTokens() ?? 0,
      contextEstimated: true,
    }))
  }, [])

  const rebuildTranscript = useCallback(
    (target: Agent | null = agent) =>
    {
      replaceTranscript(target)
      scrollToLatest()
    },
    [agent, replaceTranscript, scrollToLatest]
  )

  useEffect(() =>
  {
    if (runStage === 'idle' || runStartTimeRef.current == null)
    {
      queueMicrotask(() =>
      {
        setRunElapsed(null)
      })
      return
    }

    const updateRunElapsed = () =>
    {
      if (runStartTimeRef.current != null)
      {
        setRunElapsed(formatElapsed(Date.now() - runStartTimeRef.current))
      }
    }

    updateRunElapsed()
    const timer = setInterval(updateRunElapsed, 250)
    return () =>
    {
      clearInterval(timer)
    }
  }, [runStage])

  const run = useCallback(
    async (value: string, runOptions: RunAgentTurnOptions): Promise<void> =>
    {
      const operation = beginOperation('turn')
      if (!operation) return
      const runAgent = operation.agent
      const presentedContent = runOptions.displayContent ?? value
      let acceptedTurn: AcceptedTurn | null = null
      // only needed if the turn fails before a started call reports its result
      const runningTools = new Map<number, number>()

      const completeFailedTurn = (message: string) =>
      {
        // a turn that failed before its run started would otherwise stay
        // accepted and refuse every later submit
        if (acceptedTurn) runAgent.releaseAcceptedTurn(acceptedTurn)
        const completion = completeTurn(operation)
        if (!completion.accepted) return
        setLastOutcome(completion.aborted ? 'interrupted' : 'failed')
        setTokenUsage((previous) => ({
          ...previous,
          context: runAgent.getEstimatedTokens(),
          contextEstimated: true,
        }))
        onInterrupted()
        const pendingBlocks = consumeBufferedBlocks()
        const toolStarts = new Map(runningTools)
        const finishedAt = Date.now()
        setOutput((previous) => [
          ...failPendingToolCalls(previous, toolStarts, finishedAt),
          ...pendingBlocks,
          { type: 'error', content: message },
          ...persistenceBlocks(completion),
        ])
        resetRunState()
      }

      try
      {
        acceptedTurn = runAgent.acceptTurn({
          content: value,
          displayContent: runOptions.displayContent,
          attachmentPaths: runOptions.attachmentPaths,
        })
      }
      catch (error)
      {
        completeFailedTurn(toErrorMessage(error))
        return
      }
      const turn = acceptedTurn
      // the loop the user declined to continue; the run then ends w/o an abort
      let declinedLoop: string | null = null
      let answered = false
      let summaryFailureShown = false

      // reserving room for tools can replace history several times before the
      // streamed reply belongs to it. keep that reply across those rebuilds
      let unstoredReply: OutputBlock[] = []
      const flushReply = (notice?: string, rebuilt = false) =>
      {
        const pending = consumeBufferedBlocks()
        unstoredReply.push(...pending)
        const blocks = rebuilt ? [...unstoredReply] : pending
        if (notice) blocks.push({ type: 'system', content: notice })
        if (blocks.length) setOutput((previous) => [...previous, ...blocks])
      }

      // a settled launch or doom prompt hands a live turn back to prefill
      // (a declined doom prompt ends it right after), so the wait indicator
      // returns before the first token
      const resumeWaiting = (
        settlement: Parameters<typeof settlementApproved>[0]
      ): boolean =>
      {
        if (acceptsEvent(operation) && runStageRef.current === 'waiting')
          beginWait()
        return settlementApproved(settlement)
      }

      // the turn is admitted, so clear now: the work below first waits for a
      // title request, & a later clear would take newly typed words w/ it
      if (!runOptions.preserveInput) clearInput()
      const task = runOperation(operation, async () =>
      {
        // prompt history is a convenience; a full or read-only disk must not
        // cost the user the turn itself
        let historyError: string | null = null
        if (!runOptions.historyRecorded)
        {
          try
          {
            addHistoryEntry(presentedContent.trim(), getSessionId())
          }
          catch (error)
          {
            historyError = `Prompt history not saved: ${toErrorMessage(error)}`
          }
        }

        scrollToLatest()
        setOutput((previous) => [
          ...previous,
          { type: 'user', content: presentedContent },
          ...(historyError
            ? [{ type: 'system' as const, content: historyError }]
            : []),
        ])
        setLastOutcome(null)
        setRunStage('waiting')
        runStartTimeRef.current = Date.now()
        beginWait()
        resetStreamBuffer()

        let latestUsage: TokenUsage | undefined
        let answerUsage: TokenUsage | undefined
        const events: AgentEvents = {
          onAttachments(expansion)
          {
            if (!acceptsEvent(operation)) return
            const notice = formatMentionNotice(expansion)
            if (notice)
            {
              setOutput((previous) => [
                ...previous,
                { type: 'system', content: notice },
              ])
            }
          },
          onThinking(thinking)
          {
            if (!acceptsEvent(operation)) return
            stopWaiting()
            setRunStage('thinking')
            appendThinking(thinking)
          },
          onToken(token)
          {
            if (!acceptsEvent(operation)) return
            stopWaiting()
            setRunStage('responding')
            appendText(token)
          },
          onRetryBoundary()
          {
            if (!acceptsEvent(operation)) return
            flushReply()
            unstoredReply = []
            setRunStage('waiting')
            beginWait()
          },
          onAnswer()
          {
            if (acceptsEvent(operation))
            {
              answered = true
              answerUsage = latestUsage
            }
          },
          onToolCall(name, args, callId, presentation)
          {
            if (!acceptsEvent(operation)) return
            stopWaiting()
            const pendingBlocks = consumeBufferedBlocks()
            setRunStage(`tool:${presentation?.label ?? name}`)
            unstoredReply = []
            setOutput((previous) => [
              ...previous,
              ...pendingBlocks,
              {
                type: 'tool_call',
                toolName: name,
                args,
                callId,
                display: presentation,
              } satisfies ToolCallBlock,
            ])
          },
          onToolStart(callId)
          {
            if (acceptsEvent(operation)) runningTools.set(callId, Date.now())
          },
          onToolSkipped(name, args, callId, error)
          {
            if (!isCurrentOperation(operation)) return
            const pendingBlocks = consumeBufferedBlocks()
            const display = runAgent.presentToolCall(name, args)
            setOutput((previous) => [
              ...previous,
              ...pendingBlocks,
              {
                type: 'tool_call',
                toolName: name,
                args,
                callId,
                display,
                status: 'error',
              },
              {
                type: 'tool_result',
                toolName: name,
                callId,
                content: error,
                isError: true,
              },
            ])
          },
          async onToolApproval(
            name,
            args,
            presentation,
            _callId,
            promoted,
            protectedPath
          )
          {
            if (!acceptsEvent(operation)) return false
            if (isYolo()) return true
            // an outside-workspace write still shows its content before
            // the user approves it
            const preview = await previewToolDiff(name, args, {
              cwd: runAgent.getCwd(),
              allowOutsideWorkspace: promoted === true,
            })
            if (!acceptsEvent(operation)) return false
            const decision = await requestToolApproval(operation, {
              toolName: name,
              args,
              diff: preview?.kind === 'diff' ? preview.diff : undefined,
              previewMessage:
                preview?.kind === 'message' ? preview.message : undefined,
              previewOmitted:
                preview?.kind === 'message' && preview.omitted === true,
              resolvedPath: preview?.resolvedPath,
              presentation,
              promoted: promoted === true,
              protectedPath: protectedPath === true,
            })
            // the yes counts for the file as previewed; a change since is refused
            return decision === true && preview?.beforeHash !== undefined
              ? {
                  approved: true,
                  previewHash: preview.beforeHash,
                  previewResolvedPath: preview.resolvedPath ?? null,
                }
              : decision
          },
          onMcpNotice(notices)
          {
            if (!acceptsEvent(operation) || notices.length === 0) return
            setOutput((previous) => [
              ...previous,
              { type: 'system', content: notices.join('\n') },
            ])
          },
          onMcpLaunchApproval(request)
          {
            if (!acceptsEvent(operation)) return Promise.resolve(false)
            // yolo may use only launch identities commissioned in ask mode
            if (isYolo()) return Promise.resolve(false)
            stopWaiting()
            return requestPrompt(operation, { kind: 'mcp', request }).then(
              resumeWaiting
            )
          },
          onDoomLoop(message)
          {
            if (!acceptsEvent(operation)) return Promise.resolve(false)
            stopWaiting()
            return requestPrompt(operation, { kind: 'doom', message }).then(
              (settlement) =>
              {
                const approved = resumeWaiting(settlement)
                if (!approved && acceptsEvent(operation)) declinedLoop = message
                return approved
              }
            )
          },
          onVerification(result)
          {
            if (!acceptsEvent(operation)) return
            flushReply(formatVerification(result))
          },
          onToolResult(name, result, error, callId, diff, details)
          {
            // an interrupted tool still reports what it did before it stopped
            if (!isCurrentOperation(operation)) return
            runningTools.delete(callId)
            if (acceptsEvent(operation))
            {
              setRunStage('waiting')
              beginWait()
            }
            setOutput((previous) =>
            {
              const next = [...previous]
              for (let index = next.length - 1; index >= 0; index--)
              {
                const block = next[index]!
                if (
                  block.type === 'tool_call' &&
                  block.callId === callId &&
                  !block.status
                )
                {
                  next[index] = {
                    ...block,
                    status: error ? 'error' : 'success',
                    duration: details?.durationMs,
                    ...(details?.resolvedPath && {
                      display: {
                        label: block.display?.label ?? name,
                        mcp: false,
                        summary: formatWritePath(
                          String(block.args.path),
                          details.resolvedPath
                        ),
                      },
                    }),
                  }
                  break
                }
              }

              if (error)
              {
                next.push({
                  type: 'tool_result',
                  toolName: name,
                  callId,
                  content: failedToolResultText(error, result),
                  isError: true,
                })
              }
              else if (diff)
              {
                next.push({
                  type: 'diff',
                  callId,
                  unified: diff,
                } satisfies DiffBlock)
              }
              else if (result)
              {
                // blocks keep the full (bounded) result; collapse is a
                // render-time decision so ctrl+o can reach the rest
                next.push({
                  type: 'tool_result',
                  toolName: name,
                  callId,
                  content: capStoredOutput(result).text,
                })
              }
              return next
            })
          },
          onToolRound()
          {
            checkpointTurn(operation)
          },
          onUsage(usage)
          {
            latestUsage = usage
            if (!acceptsEvent(operation)) return
            const prefillTps = computeTokensPerSecond(
              usage.promptTokens,
              usage.promptEvalDurationNs
            )
            const decodeTps = computeTokensPerSecond(
              usage.completionTokens,
              usage.evalDurationNs
            )
            setTokenUsage((previous) => ({
              prompt: usage.totalPromptTokens,
              completion: usage.totalCompletionTokens,
              ...requestContext(usage),
              lastPrefillTps:
                prefillTps > 0 ? prefillTps : previous.lastPrefillTps,
              lastDecodeTps: decodeTps > 0 ? decodeTps : previous.lastDecodeTps,
            }))
          },
          onCompactionStart()
          {
            if (!acceptsEvent(operation)) return
            setRunStage('compacting')
          },
          onCompaction(result)
          {
            latestUsage = answerUsage = undefined
            if (!acceptsEvent(operation)) return
            replaceTranscript(runAgent)
            flushReply(formatAutoCompactionResult(result), true)
            // another summary may follow a replacement, so its stage lasts
            // until the operation stops
            if (result.type !== 'pruned') return
            setRunStage('waiting')
            beginWait()
          },
          onCompactionStop(stop)
          {
            if (!acceptsEvent(operation)) return
            // a committed trim ends as completed & already explains the loss
            if (stop.status === 'failed' && !summaryFailureShown)
            {
              summaryFailureShown = true
              flushReply(`Older context was not summarized: ${stop.error}`)
            }
            setRunStage('waiting')
            beginWait()
          },
          onDone()
          {
            const completion = completeTurn(operation)
            if (!completion.accepted) return
            setTokenUsage((previous) => ({
              ...previous,
              ...idleContext(
                runAgent.getEstimatedTokens(),
                completion.aborted ? undefined : answerUsage
              ),
            }))
            const pendingBlocks = consumeBufferedBlocks()
            const savedBlocks = persistenceBlocks(completion)
            if (completion.aborted)
            {
              setLastOutcome('interrupted')
              onInterrupted()
              const toolStarts = new Map(runningTools)
              const finishedAt = Date.now()
              setOutput((previous) => [
                ...failPendingToolCalls(previous, toolStarts, finishedAt),
                ...pendingBlocks,
                { type: 'system', content: 'Generation interrupted' },
                ...savedBlocks,
              ])
            }
            else
            {
              const unanswered = !answered && declinedLoop === null
              setLastOutcome(unanswered ? 'failed' : 'complete')
              const stopNotice: OutputBlock[] = []
              if (declinedLoop !== null)
              {
                onInterrupted()
                stopNotice.push({
                  type: 'system',
                  content: `Stopped by the doom-loop guard: ${sanitizeUntrustedText(declinedLoop)}`,
                })
              }
              else if (unanswered)
              {
                onInterrupted()
                stopNotice.push({
                  type: 'system',
                  content: 'The model ended its turn without an answer.',
                })
              }
              setOutput((previous) => [
                ...previous,
                ...pendingBlocks,
                ...stopNotice,
                ...savedBlocks,
              ])
            }
            resetRunState()
          },
          onError(error)
          {
            completeFailedTurn(error.message)
          },
        }
        await runAgent.runAcceptedTurn(turn, events, operation.signal)
      })

      await task.catch((error: unknown) =>
      {
        completeFailedTurn(toErrorMessage(error))
      })
    },
    [
      acceptsEvent,
      addHistoryEntry,
      appendText,
      appendThinking,
      beginOperation,
      beginWait,
      checkpointTurn,
      clearInput,
      completeTurn,
      consumeBufferedBlocks,
      getSessionId,
      isCurrentOperation,
      isYolo,
      onInterrupted,
      replaceTranscript,
      requestPrompt,
      requestToolApproval,
      resetRunState,
      resetStreamBuffer,
      runOperation,
      scrollToLatest,
      stopWaiting,
    ]
  )

  return {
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
    view,
    rebuildTranscript,
    run,
    isRunning: runStage !== 'idle',
    lastOutcome,
    stalled,
  }
}
