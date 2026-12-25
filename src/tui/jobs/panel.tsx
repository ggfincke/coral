// src/tui/jobs/panel.tsx
// view and control durable coding tasks independently of the chat session

import { isDeepStrictEqual } from 'node:util'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import chalk from 'chalk'
import { Box } from 'ink'
import { controlJob } from '../../jobs/client.js'
import { getJobDiff } from '../../jobs/git.js'
import { createJobPlan } from '../../jobs/plan.js'
import { assertJobsPlatform } from '../../jobs/process.js'
import { isSupervisorProvenGone } from '../../jobs/supervisor.js'
import {
  jobSpecDigest,
  listJobRecords,
  parseJobSpec,
  readJob,
  readJobEvents,
  readJobSnapshot,
  type KnownJobRecords,
} from '../../jobs/store.js'
import {
  canCancelJob,
  canContinueJob,
  unsettledShellCommands,
  type JobEvent,
  type JobRecord,
} from '../../jobs/types.js'
import type { SessionData } from '../../session/types.js'
import { toErrorMessage } from '../../utils/errors.js'
import { expandHome } from '../../utils/expand-home.js'
import {
  revealUntrustedText,
  sanitizeUntrustedLine,
  sanitizeUntrustedText,
} from '../../utils/untrusted-text.js'
import { LineList } from '../components/line-list.js'
import { useCoralInput } from '../input/use-coral-input.js'
import { useLiveState } from '../input/use-live-state.js'
import { runInExternalEditor } from '../prompt/editor-handoff.js'
import PromptInput from '../prompt/prompt-input.js'
import { selectionStyle, style } from '../theme.js'
import type { ToolCallPresenter } from '../transcript/restored-blocks.js'
import { padEnd, physicalLines, truncateLine } from '../wrap.js'
import {
  hostedProviderLabel,
  JOB_TABS,
  jobDetailLines,
  orderJobs,
  type JobTab,
} from './presentation.js'

interface JobPanelProps
{
  active: boolean
  width: number
  height: number
  cwd: string
  model: string
  host: string
  suspendTerminal: (callback: () => Promise<void>) => Promise<void>
  presenter: ToolCallPresenter
  onClose: () => void
}

interface CreationFields
{
  objective: string
  cwd: string
  model: string
  ref: string
  minutes: string
  repairs: string
}

const CREATE_FIELDS: { key: keyof CreationFields; label: string }[] = [
  { key: 'objective', label: 'Objective' },
  { key: 'cwd', label: 'Repository' },
  { key: 'model', label: 'Model' },
  { key: 'ref', label: 'Committed ref' },
  { key: 'minutes', label: 'Active minutes' },
  { key: 'repairs', label: 'Repair attempts' },
]

type PanelScreen =
  | { kind: 'list' }
  | { kind: 'detail'; id: string; tab: JobTab }
  | { kind: 'create'; fields: CreationFields; field: number; editing: boolean }
  | { kind: 'cancel'; id: string }
  | {
      kind: 'resume'
      id: string
      instructions: string
      editing: boolean
      setupResolution?: 'retry' | 'skip'
      shellResolution?: 'continue' | 'retry'
    }

// the job a detail, cancel, or resume screen is about
function screenJobId(screen: PanelScreen): string | undefined
{
  return screen.kind === 'detail' ||
    screen.kind === 'cancel' ||
    screen.kind === 'resume'
    ? screen.id
    : undefined
}

interface PanelNotice
{
  text: string
  // drop the notice once the task leaves these statuses
  validStatuses?: readonly JobRecord['status'][]
}

function sameJobEvents(
  previous: readonly JobEvent[],
  next: readonly JobEvent[]
): boolean
{
  if (previous.length !== next.length) return false
  for (let index = 0; index < next.length; index++)
  {
    const left = previous[index]!
    const right = next[index]!
    if (
      left.sequence !== right.sequence ||
      left.at !== right.at ||
      left.type !== right.type ||
      left.text !== right.text
    )
      return false
  }
  return true
}

// re-read the record on save failure so the next edit uses the latest digest
function keepFailedEdit(
  id: string,
  expectedDigest: string,
  text: string
): { id: string; digest: string; text: string; conflict: boolean }
{
  let digest = expectedDigest
  let conflict = false
  try
  {
    const latest = readJob(id)
    if (latest.status === 'draft')
    {
      digest = jobSpecDigest(latest.spec)
      conflict = digest !== expectedDigest
    }
    else conflict = true
  }
  catch
  {
    // keep the last known digest if the record cannot be read now
  }
  return { id, digest, text, conflict }
}

const EMPTY_COMPLETIONS: [] = []
const NO_ACTION = () =>
{}

export default function JobPanel({
  active,
  width,
  height,
  cwd,
  model,
  host,
  suspendTerminal,
  presenter,
  onClose,
}: JobPanelProps)
{
  // key handlers & the actions they call read live refs: every key of one
  // stdin read is handled before React renders the previous key's change
  const [screen, screenRef, setScreen] = useLiveState<PanelScreen>({
    kind: 'list',
  })
  const [jobs, setJobs] = useState<JobRecord[]>([])
  const [selectedId, selectedIdRef, setSelectedId] = useLiveState<
    string | undefined
  >(undefined)
  const [events, setEvents] = useState<JobEvent[]>([])
  const [snapshot, setSnapshot] = useState<SessionData>()
  const [diff, setDiff] = useState<string | undefined>(undefined)
  const [diffError, setDiffError] = useState('')
  const [notice, setNotice] = useState<PanelNotice | undefined>(undefined)
  const [actionError, setActionError] = useState('')
  const [pollError, setPollError] = useState('')
  const [busy, setBusy] = useState('')
  const [unreadable, setUnreadable] = useState(0)
  const [supervisorGone, setSupervisorGone] = useState(false)
  const [externalEditorOpen, externalEditorRef, setExternalEditorOpen] =
    useLiveState(false)
  // closing now would drop the edit if its save fails
  const [savingEdit, savingEditRef, setSavingEdit] = useLiveState(false)
  const [refresh, setRefresh] = useState(0)
  const [offset, offsetRef, setOffset] = useLiveState(0)
  const [acknowledgedDigest, acknowledgedDigestRef, setAcknowledgedDigest] =
    useLiveState<string | undefined>(undefined)
  const [now, setNow] = useState(Date.now)
  const mounted = useRef(false)
  const actionActive = useRef(false)
  const actionAbort = useRef<AbortController | undefined>(undefined)
  const pollGeneration = useRef(0)
  const knownRecords = useRef<KnownJobRecords>(new Map())
  // an edited spec that could not be saved, so `e` reopens it
  const keptEdit = useRef<
    { id: string; digest: string; text: string; conflict: boolean } | undefined
  >(undefined)

  const detailId = screenJobId(screen)
  const tab = screen.kind === 'detail' ? screen.tab : 'overview'
  const current = jobs.find((job) => job.id === detailId)
  const selectedIndex = Math.max(
    0,
    jobs.findIndex((job) => job.id === selectedId)
  )
  const digest = current ? jobSpecDigest(current.spec) : undefined
  const acknowledged = digest !== undefined && acknowledgedDigest === digest
  const editing =
    (screen.kind === 'create' || screen.kind === 'resume') && screen.editing
  const currentOrphaned =
    Boolean(current) &&
    supervisorGone &&
    (current!.status === 'queued' || current!.status === 'running')
  const cancelable = Boolean(current && canCancelJob(current))
  const overviewTime =
    screen.kind === 'detail' &&
    screen.tab === 'overview' &&
    current?.activeSince &&
    !currentOrphaned
      ? now
      : 0

  useEffect(() =>
  {
    mounted.current = true
    return () =>
    {
      mounted.current = false
      actionAbort.current?.abort()
    }
  }, [])

  // each mounted view has one joined poll, and stale diff reads cannot repaint it
  useEffect(() =>
  {
    const generation = ++pollGeneration.current
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    let previousSnapshot: string | undefined
    let nextSupervisorCheck = 0
    let lastSupervisorGone = false
    const accepts = () =>
      !controller.signal.aborted && pollGeneration.current === generation
    async function poll()
    {
      try
      {
        let listing = listJobRecords(knownRecords.current)
        let records = orderJobs(listing.jobs)
        if (!accepts()) return
        const hasActive = (items: JobRecord[]) =>
          items.some(
            (record) =>
              record.status === 'queued' || record.status === 'running'
          )
        let gone = false
        if (hasActive(records))
        {
          const checkAt = performance.now()
          if (checkAt >= nextSupervisorCheck)
          {
            nextSupervisorCheck = checkAt + 3_000
            lastSupervisorGone = isSupervisorProvenGone()
            if (lastSupervisorGone)
            {
              // re-read once in case the supervisor settled and exited mid-poll
              listing = listJobRecords(knownRecords.current)
              records = orderJobs(listing.jobs)
              if (!accepts()) return
            }
          }
          gone = lastSupervisorGone && hasActive(records)
        }
        else
        {
          nextSupervisorCheck = 0
          lastSupervisorGone = false
        }
        setSupervisorGone(gone)
        setUnreadable(listing.invalid.length)
        setJobs((previous) =>
        {
          const next = records.map((record) =>
          {
            const retained = previous.find((item) => item.id === record.id)
            return isDeepStrictEqual(retained, record) ? retained! : record
          })
          return next.length === previous.length &&
            next.every((item, index) => item === previous[index])
            ? previous
            : next
        })
        // pin the highlight to a task, so a poll reorder cannot move it
        if (!records.some((record) => record.id === selectedIdRef.current))
        {
          const fallbackId = records[0]?.id
          if (selectedIdRef.current !== fallbackId) setSelectedId(fallbackId)
        }
        const job = records.find((record) => record.id === detailId)
        if (job)
          setNotice((previous) =>
            previous?.validStatuses &&
            !previous.validStatuses.includes(job.status)
              ? undefined
              : previous
          )
        if (
          tab === 'overview' &&
          job?.activeSince &&
          !(gone && (job.status === 'queued' || job.status === 'running'))
        )
          setNow(Date.now())
        if (detailId && !job) throw new Error(`Task not found: ${detailId}`)
        if (job && tab === 'events')
        {
          const nextEvents = readJobEvents(job.id)
          setEvents((previous) =>
            sameJobEvents(previous, nextEvents) ? previous : nextEvents
          )
        }
        if (job && tab === 'transcript' && job.snapshot !== previousSnapshot)
        {
          setSnapshot(
            job.snapshot ? readJobSnapshot(job.id, job.snapshot) : undefined
          )
          previousSnapshot = job.snapshot
        }
        if (job && tab === 'diff')
        {
          try
          {
            const text = await getJobDiff(job, controller.signal)
            if (!accepts()) return
            setDiff(text)
            setDiffError('')
          }
          catch (cause)
          {
            if (accepts()) setDiffError(toErrorMessage(cause))
            throw cause
          }
        }
        if (accepts()) setPollError('')
      }
      catch (cause)
      {
        if (accepts()) setPollError(toErrorMessage(cause))
      }
      finally
      {
        if (accepts()) timer = setTimeout(() => void poll(), 1500)
      }
    }
    void poll()
    return () =>
    {
      controller.abort()
      if (timer) clearTimeout(timer)
    }
  }, [detailId, tab, refresh, selectedIdRef, setSelectedId])

  const navigate = useCallback(
    (next: PanelScreen) =>
    {
      setScreen(next)
      setOffset(0)
      setActionError('')
      setPollError('')
      setNotice(undefined)
      setAcknowledgedDigest(undefined)
      setEvents([])
      setSnapshot(undefined)
      setDiff(undefined)
      setDiffError('')
    },
    [setAcknowledgedDigest, setOffset, setScreen]
  )

  const replaceJob = (updated: JobRecord | undefined) =>
  {
    if (!updated) return
    setJobs((previous) =>
      orderJobs([...previous.filter((item) => item.id !== updated.id), updated])
    )
  }

  const close = useCallback(() =>
  {
    mounted.current = false
    actionAbort.current?.abort()
    onClose()
  }, [onClose])

  const back = () =>
  {
    const screen = screenRef.current
    if (busy || actionActive.current) close()
    else if (
      (screen.kind === 'create' || screen.kind === 'resume') &&
      screen.editing
    )
      setScreen({ ...screen, editing: false })
    else if (screen.kind === 'cancel' || screen.kind === 'resume')
      navigate({ kind: 'detail', id: screen.id, tab: 'overview' })
    else if (screen.kind !== 'list') navigate({ kind: 'list' })
    else close()
  }

  const perform = async (
    label: string,
    work: (signal: AbortSignal) => Promise<void>,
    externalEditor = false
  ) =>
  {
    if (actionActive.current) return
    actionActive.current = true
    const controller = new AbortController()
    actionAbort.current = controller
    setBusy(label)
    setExternalEditorOpen(externalEditor)
    setActionError('')
    setNotice(undefined)
    try
    {
      await work(controller.signal)
    }
    catch (cause)
    {
      if (mounted.current) setActionError(toErrorMessage(cause))
    }
    finally
    {
      actionActive.current = false
      if (actionAbort.current === controller) actionAbort.current = undefined
      if (mounted.current)
      {
        setBusy('')
        setExternalEditorOpen(false)
        setRefresh((value) => value + 1)
      }
    }
  }

  const create = () =>
  {
    const screen = screenRef.current
    if (screen.kind !== 'create') return
    const fields = screen.fields
    void perform(
      'Inspecting committed code and proposing a plan…',
      async (signal) =>
      {
        assertJobsPlatform()
        const minutes = Number(fields.minutes)
        const repairs = Number(fields.repairs)
        if (
          !fields.minutes.trim() ||
          !Number.isFinite(minutes) ||
          minutes <= 0 ||
          !Number.isSafeInteger(minutes * 60_000)
        )
          throw new Error(
            'Active minutes must resolve to a positive whole number of milliseconds.'
          )
        if (
          !fields.repairs.trim() ||
          !Number.isSafeInteger(repairs) ||
          repairs < 0
        )
          throw new Error('Repair attempts must be a nonnegative whole number.')
        const job = await createJobPlan(
          {
            cwd: expandHome(fields.cwd.trim()),
            model: fields.model,
            host,
            objective: fields.objective,
            ...(fields.ref.trim() ? { ref: fields.ref.trim() } : {}),
            activeTimeLimitMs: minutes * 60_000,
            maxRepairs: repairs,
          },
          {},
          signal
        )
        if (!mounted.current) return
        replaceJob(job)
        setSelectedId(job.id)
        navigate({ kind: 'detail', id: job.id, tab: 'overview' })
        setNotice({
          text: 'Draft saved. Review every command and limit before starting.',
          validStatuses: ['draft'],
        })
      }
    )
  }

  // job actions take the job the handler resolved from the live screen
  const editDraft = (current: JobRecord | undefined) =>
  {
    if (!current || current.status !== 'draft') return
    setAcknowledgedDigest(undefined)
    const id = current.id
    void perform(
      'Editing the task specification…',
      async () =>
      {
        const before = readJob(id)
        if (before.status !== 'draft')
          throw new Error('Only a draft task can be edited.')
        const kept = keptEdit.current?.id === id ? keptEdit.current : undefined
        const beforeDigest = jobSpecDigest(before.spec)
        let outcome: Awaited<ReturnType<typeof runInExternalEditor>> | undefined
        try
        {
          await suspendTerminal(async () =>
          {
            outcome = await runInExternalEditor(
              kept?.text ?? JSON.stringify(before.spec, null, 2)
            )
          })
        }
        finally
        {
          if (mounted.current) setExternalEditorOpen(false)
        }
        if (!outcome) return
        if (outcome.empty) keptEdit.current = undefined
        // an unchanged reopened edit retries after a typo/save error, never
        // after a concurrent-edit conflict
        const text =
          outcome.text ??
          (outcome.empty || kept?.conflict ? null : (kept?.text ?? null))
        if (text === null || !mounted.current) return
        const expectedDigest = kept?.digest ?? beforeDigest
        let response: Awaited<ReturnType<typeof controlJob>>
        setSavingEdit(true)
        try
        {
          const spec = parseJobSpec(JSON.parse(text) as unknown)
          response = await controlJob({
            action: 'edit',
            id,
            digest: expectedDigest,
            spec,
          })
        }
        catch (cause)
        {
          keptEdit.current = keepFailedEdit(id, expectedDigest, text)
          throw new Error(
            `Not saved; e reopens your edit. ${toErrorMessage(cause)}`,
            { cause }
          )
        }
        finally
        {
          if (mounted.current) setSavingEdit(false)
        }
        keptEdit.current = undefined
        if (mounted.current)
        {
          replaceJob(response.job)
          setAcknowledgedDigest(undefined)
          setOffset(0)
          setNotice({
            text: 'Draft updated. Review the changes and acknowledge host execution again.',
            validStatuses: ['draft'],
          })
        }
      },
      true
    )
  }

  const start = (current: JobRecord | undefined) =>
  {
    const digest = current ? jobSpecDigest(current.spec) : undefined
    if (!current || current.status !== 'draft' || !digest) return
    if (acknowledgedDigestRef.current !== digest)
    {
      setActionError(
        'Press space to acknowledge that the reviewed commands run on this host, then s to start.'
      )
      return
    }
    const id = current.id
    void perform(
      'Approving this exact draft and queueing the task…',
      async () =>
      {
        const response = await controlJob({
          action: 'start',
          id,
          digest,
          hostShell: true,
        })
        if (mounted.current)
        {
          replaceJob(response.job)
          setAcknowledgedDigest(undefined)
          if (!response.job || !canContinueJob(response.job))
            setNotice({
              text: 'Task queued. You can close this viewer; execution continues in the background.',
              validStatuses: ['queued', 'running'],
            })
        }
      }
    )
  }

  const cancel = () =>
  {
    const screen = screenRef.current
    if (screen.kind !== 'cancel') return
    const id = screen.id
    void perform(
      'Cancelling the task and awaiting owned processes…',
      async () =>
      {
        const before = readJob(id)
        if (!canCancelJob(before))
        {
          if (mounted.current)
          {
            replaceJob(before)
            navigate({ kind: 'detail', id, tab: 'overview' })
            setNotice({
              text: `Task is already ${before.status}; nothing was cancelled.`,
            })
          }
          return
        }
        const response = await controlJob({ action: 'cancel', id })
        if (mounted.current)
        {
          replaceJob(response.job)
          navigate({ kind: 'detail', id, tab: 'overview' })
          const settledOther =
            response.job &&
            response.job.status !== 'cancelled' &&
            !canCancelJob(response.job)
          setNotice({
            text: settledOther
              ? `Task is already ${response.job!.status}; nothing was cancelled.`
              : 'Cancellation requested. The task record shows the settled result.',
          })
        }
      }
    )
  }

  const resume = () =>
  {
    const screen = screenRef.current
    const current = jobs.find((job) => job.id === screenJobId(screen))
    if (screen.kind !== 'resume' || !current) return
    const { id, instructions, setupResolution, shellResolution } = screen
    if (!instructions.trim())
    {
      setActionError('Add continuation instructions before queueing the task.')
      return
    }
    if (current.pendingCommand?.phase === 'setup' && !setupResolution)
    {
      setActionError(
        'Inspect the unsettled setup command, then choose r to retry it or k to skip it.'
      )
      return
    }
    if (
      current.pendingCommand?.phase === 'checks' &&
      shellResolution !== 'retry'
    )
    {
      setActionError(
        'Inspect the interrupted verification command, then choose t to authorize rerunning the complete check suite.'
      )
      return
    }
    if (unsettledShellCommands(current).length > 0 && !shellResolution)
    {
      setActionError(
        'Inspect the unsettled Agent shell commands, then choose c to continue with their effects or t to permit retry.'
      )
      return
    }
    void perform('Queueing explicit continuation…', async () =>
    {
      const response = await controlJob({
        action: 'resume',
        id,
        instructions,
        ...(setupResolution ? { setupResolution } : {}),
        ...(shellResolution ? { shellResolution } : {}),
      })
      if (mounted.current)
      {
        replaceJob(response.job)
        navigate({ kind: 'detail', id, tab: 'overview' })
        if (!response.job || !canContinueJob(response.job))
          setNotice({
            text: 'Continuation queued with the existing time and repair budgets.',
            validStatuses: ['queued', 'running'],
          })
      }
    })
  }

  const body = useMemo(() =>
  {
    if (screen.kind === 'list') return []
    if (screen.kind === 'create')
    {
      const hostedProvider = hostedProviderLabel(screen.fields.model)
      return [
        ...CREATE_FIELDS.map((field, index) =>
        {
          const selected = index === screen.field
          const value =
            screen.fields[field.key] ||
            (field.key === 'ref'
              ? '(current HEAD; requires a clean checkout)'
              : '(empty)')
          const label = selected ? chalk.bold(field.label) : field.label
          const line = truncateLine(
            ` ${selected ? '›' : ' '} ${label}: ${sanitizeUntrustedLine(value)}`,
            width
          )
          return selected ? selectionStyle()(padEnd(line, width)) : line
        }),
        '',
        ...physicalLines(
          [
            'Set ref to HEAD (or another committed ref) to explicitly use committed files when the source checkout is dirty.',
            hostedProvider
              ? `Planning sends committed files to the ${hostedProvider} API and reads the selected commit. It does not execute setup or verification commands.`
              : `Planning uses ${sanitizeUntrustedLine(host)} and reads the selected commit. It does not execute setup or verification commands.`,
          ],
          width
        ),
      ]
    }
    if (!current) return ['Loading task…']
    if (screen.kind === 'cancel')
      return physicalLines(
        canCancelJob(current)
          ? [
              style('warning').bold(`Cancel task ${current.id}?`),
              '',
              'Cancellation stops this task and waits for its owned process group to terminate. Its worktree, files, and evidence are preserved.',
              '',
              'Press y to cancel the task. Escape returns to the viewer and leaves it running.',
            ]
          : [
              style('muted').bold(
                `Task ${current.id} is already ${current.status}.`
              ),
              '',
              'It can no longer be cancelled. Press n or Escape to return to the viewer.',
            ],
        width
      )
    if (screen.kind === 'resume')
      return physicalLines(
        [
          style('primary').bold(`Continue task ${current.id}`),
          'Consumed time and repair attempts are retained. Review the worktree and command evidence before continuing.',
          '',
          'Additional instructions:',
          sanitizeUntrustedText(screen.instructions || '(enter instructions)'),
          '',
          ...(current.pendingCommand?.phase === 'setup'
            ? [
                style('warning')('This setup command has no settled result:'),
                revealUntrustedText(current.pendingCommand.command),
                'r = explicitly retry it; k = skip it after inspecting its effects.',
                `Setup decision: ${screen.setupResolution ?? '(required)'}`,
              ]
            : []),
          ...(unsettledShellCommands(current).length > 0
            ? [
                '',
                style('warning')(
                  'These Agent shell commands have no settled result:'
                ),
                ...unsettledShellCommands(current).map(revealUntrustedText),
                'c = continue with existing effects; t = explicitly permit retry after reconciliation.',
                `Shell decision: ${screen.shellResolution ?? '(required)'}`,
              ]
            : []),
          ...(current.pendingCommand?.phase === 'checks'
            ? [
                '',
                style('warning')(
                  'This verification command has no settled result:'
                ),
                revealUntrustedText(current.pendingCommand.command),
                't = authorize rerunning the full check suite after inspecting its effects.',
                `Check retry decision: ${screen.shellResolution === 'retry' ? 'authorized' : '(required)'}`,
              ]
            : []),
        ],
        width
      )
    return jobDetailLines(
      current,
      screen.tab,
      width,
      overviewTime,
      events,
      snapshot,
      diff,
      presenter,
      supervisorGone,
      diffError
    )
  }, [
    current,
    diff,
    diffError,
    events,
    host,
    overviewTime,
    presenter,
    screen,
    snapshot,
    supervisorGone,
    width,
  ])

  const promptRows = editing ? Math.min(4, Math.max(1, height - 6)) : 0
  const chromeRows =
    5 + (current?.status === 'draft' && screen.kind === 'detail' ? 1 : 0)
  const bodyHeight = Math.max(1, height - chromeRows - promptRows)
  const maxOffset = Math.max(0, body.length - bodyHeight)
  const shownOffset =
    screen.kind === 'create'
      ? Math.min(Math.max(screen.field - bodyHeight + 1, 0), maxOffset)
      : Math.min(offset, maxOffset)
  const listStart = Math.max(0, selectedIndex - bodyHeight + 1)
  const visible =
    screen.kind === 'list'
      ? jobs.length
        ? jobs.slice(listStart, listStart + bodyHeight).map((job) =>
          {
            const selected = job.id === jobs[selectedIndex]?.id
            const id = selected ? chalk.bold(job.id) : job.id
            const orphaned =
              supervisorGone &&
              (job.status === 'queued' || job.status === 'running')
            const statusText = orphaned
              ? `${job.status} (no live supervisor)`
              : `${job.status}${job.phase ? `/${job.phase}` : ''}`
            const line = truncateLine(
              ` ${selected ? '›' : ' '} ${id} · ${statusText} · ${sanitizeUntrustedLine(job.spec.objective)}`,
              width
            )
            return selected ? selectionStyle()(padEnd(line, width)) : line
          })
        : [truncateLine('No durable tasks yet. Press n to prepare one.', width)]
      : body.slice(shownOffset, shownOffset + bodyHeight)

  useCoralInput(
    (input, key) =>
    {
      // an earlier key of this read closed the panel or opened the editor;
      // closing under the editor would drop the edit
      if (!mounted.current || externalEditorRef.current) return
      if (key.escape || (key.ctrl && input === 'c'))
      {
        if (!savingEditRef.current) back()
        return
      }
      if (busy || actionActive.current) return
      const screen = screenRef.current
      // an earlier key of this read opened a text field; it is not mounted yet
      if (
        (screen.kind === 'create' || screen.kind === 'resume') &&
        screen.editing
      )
        return
      const current = jobs.find((job) => job.id === screenJobId(screen))
      const selectedIndex = Math.max(
        0,
        jobs.findIndex((job) => job.id === selectedIdRef.current)
      )
      if (screen.kind === 'list')
      {
        if (key.upArrow || key.downArrow || key.pageUp || key.pageDown)
        {
          const direction = key.upArrow || key.pageUp ? -1 : 1
          const step = key.pageUp || key.pageDown ? bodyHeight : 1
          const next = Math.min(
            Math.max(selectedIndex + direction * step, 0),
            jobs.length - 1
          )
          setSelectedId(jobs[next]?.id)
        }
        else if (key.return && jobs[selectedIndex])
          navigate({
            kind: 'detail',
            id: jobs[selectedIndex].id,
            tab: 'overview',
          })
        else if (input === 'n')
          navigate({
            kind: 'create',
            fields: {
              cwd,
              model,
              objective: '',
              ref: '',
              minutes: '120',
              repairs: '3',
            },
            field: 0,
            editing: false,
          })
        return
      }
      if (screen.kind === 'create')
      {
        if (key.upArrow || key.downArrow)
          setScreen({
            ...screen,
            field: Math.min(
              Math.max(screen.field + (key.upArrow ? -1 : 1), 0),
              CREATE_FIELDS.length - 1
            ),
          })
        else if (key.return) setScreen({ ...screen, editing: true })
        else if (input === 'p') create()
        return
      }
      if (
        key.upArrow ||
        key.downArrow ||
        key.pageUp ||
        key.pageDown ||
        key.wheelUp ||
        key.wheelDown
      )
      {
        const direction = key.upArrow || key.pageUp || key.wheelUp ? -1 : 1
        const step = key.pageUp || key.pageDown ? bodyHeight : 1
        const from = Math.min(offsetRef.current, maxOffset)
        setOffset(Math.min(Math.max(from + direction * step, 0), maxOffset))
        return
      }
      if (screen.kind === 'cancel')
      {
        if (input === 'y' && current && canCancelJob(current)) cancel()
        else if (input === 'n') back()
        return
      }
      if (screen.kind === 'resume')
      {
        if (input === 'e')
        {
          setActionError('')
          setScreen({ ...screen, editing: true })
        }
        else if (
          input === 'r' &&
          current?.pendingCommand?.phase === 'setup'
        )
        {
          setActionError('')
          setScreen({ ...screen, setupResolution: 'retry' })
        }
        else if (
          input === 'k' &&
          current?.pendingCommand?.phase === 'setup'
        )
        {
          setActionError('')
          setScreen({ ...screen, setupResolution: 'skip' })
        }
        else if (
          input === 'c' &&
          current &&
          unsettledShellCommands(current).length > 0
        )
        {
          setActionError('')
          setScreen({ ...screen, shellResolution: 'continue' })
        }
        else if (
          input === 't' &&
          ((current && unsettledShellCommands(current).length > 0) ||
            current?.pendingCommand?.phase === 'checks')
        )
        {
          setActionError('')
          setScreen({ ...screen, shellResolution: 'retry' })
        }
        else if (key.return) resume()
        return
      }
      if (key.tab || key.leftArrow || key.rightArrow || /^[1-5]$/.test(input))
      {
        const index = JOB_TABS.indexOf(screen.tab)
        const next = /^[1-5]$/.test(input)
          ? Number(input) - 1
          : (index + (key.leftArrow || key.shift ? -1 : 1) + JOB_TABS.length) %
            JOB_TABS.length
        const nextTab = JOB_TABS[next]
        setOffset(0)
        if (nextTab !== screen.tab)
        {
          setScreen({ ...screen, tab: nextTab })
          setPollError('')
          if (screen.tab === 'diff' || nextTab === 'diff')
          {
            setDiff(undefined)
            setDiffError('')
          }
        }
      }
      else if (input === 'g') setOffset(0)
      else if (input === 'G') setOffset(maxOffset)
      else if (input === 'e') editDraft(current)
      else if (input === ' ' && current?.status === 'draft')
      {
        const digest = jobSpecDigest(current.spec)
        setActionError('')
        setAcknowledgedDigest((acknowledged) =>
          acknowledged === digest ? undefined : digest
        )
      }
      else if (input === 's') start(current)
      else if (input === 'c' && current && canCancelJob(current))
        navigate({ kind: 'cancel', id: current.id })
      else if (input === 'r' && current?.approval && canContinueJob(current))
        navigate({
          kind: 'resume',
          id: current.id,
          instructions: current.continuation ?? '',
          editing: true,
        })
    },
    { isActive: active && !editing && !externalEditorOpen }
  )

  const inputValue =
    screen.kind === 'create'
      ? screen.fields[CREATE_FIELDS[screen.field].key]
      : screen.kind === 'resume'
        ? screen.instructions
        : ''
  const changeInput = (value: string) =>
  {
    const screen = screenRef.current
    if (screen.kind === 'create')
      setScreen({
        ...screen,
        fields: { ...screen.fields, [CREATE_FIELDS[screen.field].key]: value },
      })
    else if (screen.kind === 'resume')
      setScreen({ ...screen, instructions: value })
  }
  const submitInput = (value: string) =>
  {
    const screen = screenRef.current
    if (screen.kind === 'create')
      setScreen({
        ...screen,
        fields: { ...screen.fields, [CREATE_FIELDS[screen.field].key]: value },
        editing: false,
      })
    else if (screen.kind === 'resume')
      setScreen({ ...screen, instructions: value, editing: false })
  }
  // PromptInput applies the returned text itself; null leaves the draft as-is
  const editInput = async (draft: string): Promise<string | null> =>
  {
    const outcome: { text: string | null } = { text: null }
    await perform(
      'Editing instructions…',
      async () =>
      {
        await suspendTerminal(async () =>
        {
          outcome.text = (await runInExternalEditor(draft)).text
        })
      },
      true
    )
    return mounted.current ? outcome.text : null
  }

  const heading =
    screen.kind === 'list'
      ? `Durable coding tasks · ${jobs.length}`
      : screen.kind === 'create'
        ? 'Prepare a durable coding task'
        : `${detailId} · ${current?.status ?? 'loading'}${currentOrphaned ? ' (no live supervisor)' : current?.phase ? ` · ${current.phase}` : ''}`
  // w/o color nothing else sets the selected tab apart
  const selected = chalk.level === 0 ? '› ' : ''
  const tabs =
    screen.kind === 'detail'
      ? JOB_TABS.map((name, index) =>
          name === screen.tab
            ? style('primary').bold(`${selected}${index + 1} ${name}`)
            : style('muted')(`${index + 1} ${name}`)
        ).join('  ')
      : style('muted')(
          'Closing this viewer leaves queued and running tasks intact.'
        )
  const hint = editing
    ? 'enter accepts · esc finishes editing · ctrl+g editor'
    : screen.kind === 'list'
      ? '↑↓ select · enter inspect · n new · esc close'
      : screen.kind === 'create'
        ? '↑↓ field · enter edit · p propose plan · esc back'
        : screen.kind === 'cancel'
          ? cancelable
            ? 'y cancel task · n / esc return'
            : 'n / esc return'
          : screen.kind === 'resume'
            ? `e edit ·${current?.pendingCommand?.phase === 'setup' ? ' r retry setup / k skip ·' : ''}${current && unsettledShellCommands(current).length > 0 ? ' c accept effects / t permit retry ·' : ''}${current?.pendingCommand?.phase === 'checks' ? ' t retry checks ·' : ''} enter continue · ↑↓ scroll · esc back`
            : current?.status === 'draft'
              ? 'e edit JSON · space acknowledge · s start · c cancel · tab view · ↑↓ scroll · esc back'
              : `tab view · ↑↓ / pgup pgdn scroll · g/G top/end${current && canCancelJob(current) ? ' · c cancel' : ''}${current?.approval && canContinueJob(current) ? ' · r continue' : ''} · esc back`
  const shownError = actionError || pollError
  const shownNotice =
    notice &&
    (!notice.validStatuses ||
      !current ||
      notice.validStatuses.includes(current.status))
      ? notice.text
      : ''
  return (
    <Box flexDirection="column" height={height} overflowY="hidden">
      <LineList
        lines={[
          style('primary').bold(truncateLine(heading, width)),
          truncateLine(tabs, width),
        ]}
      />
      <Box flexDirection="column" height={bodyHeight} overflowY="hidden">
        <LineList lines={visible} />
      </Box>
      {editing && (
        <Box height={promptRows} flexShrink={0}>
          <PromptInput
            key={
              screen.kind === 'create'
                ? CREATE_FIELDS[screen.field].key
                : 'continuation'
            }
            value={inputValue}
            width={width}
            maxHeight={promptRows}
            allocatedHeight={promptRows}
            focus={active && !busy}
            completionCommands={EMPTY_COMPLETIONS}
            onChange={changeInput}
            onSubmit={submitInput}
            onEscape={submitInput}
            onInterrupt={close}
            onPageUp={NO_ACTION}
            onPageDown={NO_ACTION}
            onJumpTop={NO_ACTION}
            onJumpBottom={NO_ACTION}
            onHalfPageUp={NO_ACTION}
            onHalfPageDown={NO_ACTION}
            onToggleToolOutput={NO_ACTION}
            onScrollUp={NO_ACTION}
            onScrollDown={NO_ACTION}
            onToggleThinking={NO_ACTION}
            onTogglePermissions={NO_ACTION}
            onOpenPalette={NO_ACTION}
            onHistoryUp={NO_ACTION}
            onHistoryDown={NO_ACTION}
            onOpenEditor={editInput}
          />
        </Box>
      )}
      {current?.status === 'draft' && screen.kind === 'detail' && (
        <LineList
          lines={[
            truncateLine(
              `${acknowledged ? '[x]' : '[ ]'} Shell commands run on this host. Worktrees are not sandboxes.`,
              width
            ),
          ]}
        />
      )}
      <LineList
        lines={[
          truncateLine(
            busy
              ? style('accent')(busy)
              : shownError
                ? style('error')(sanitizeUntrustedLine(shownError))
                : style('muted')(
                    sanitizeUntrustedLine(
                      shownNotice ||
                        (screen.kind === 'detail'
                          ? `${shownOffset + 1}-${Math.min(shownOffset + bodyHeight, body.length)} / ${body.length} rows`
                          : unreadable > 0
                            ? `${unreadable} unreadable task record${unreadable === 1 ? '' : 's'} skipped · coral jobs list names them`
                            : 'FIFO queue · one active worker · manual worktree review')
                    )
                  ),
            width
          ),
          style('muted')(truncateLine(hint, width)),
          style('muted')(
            truncateLine(
              savingEdit
                ? 'saving your edit; esc works again once it is saved'
                : busy
                  ? 'esc closes the viewer; accepted background work keeps running'
                  : 'Task controls do not change the current chat session.',
              width
            )
          ),
        ]}
      />
    </Box>
  )
}
