// src/tui/jobs/presentation.ts
// present durable task records using existing terminal styles and renderers

import { jobCommandOutputPath } from '../../jobs/store.js'
import {
  unsettledShellCommands,
  type JobEvent,
  type JobRecord,
} from '../../jobs/types.js'
import {
  parseModelRef,
  type HostedProvider,
} from '../../providers/model-ref.js'
import type { SessionData } from '../../session/types.js'
import {
  revealUntrustedText,
  sanitizeUntrustedText,
} from '../../utils/untrusted-text.js'
import { style } from '../theme.js'
import { renderUnifiedDiff } from '../transcript/diff.js'
import {
  buildRestoredBlocks,
  type ToolCallPresenter,
} from '../transcript/restored-blocks.js'
import { buildTranscriptLines } from '../transcript/transcript.js'
import type { OutputBlock } from '../transcript/types.js'
import { physicalLines } from '../wrap.js'

export const JOB_TABS = [
  'overview',
  'transcript',
  'events',
  'checks',
  'diff',
] as const
export type JobTab = (typeof JOB_TABS)[number]

export function jobDuration(milliseconds: number): string
{
  const seconds = Math.max(0, Math.floor(milliseconds / 1000))
  return seconds < 60
    ? `${seconds}s`
    : `${Math.floor(seconds / 60)}m ${seconds % 60}s`
}

export function orderJobs(jobs: JobRecord[]): JobRecord[]
{
  const rank = (job: JobRecord) =>
    job.status === 'running' ? 0 : job.status === 'queued' ? 1 : 2
  return [...jobs].sort(
    (a, b) =>
      rank(a) - rank(b) ||
      (a.status === 'queued' && b.status === 'queued'
        ? (a.queueOrder ?? 0) - (b.queueOrder ?? 0)
        : b.createdAt.localeCompare(a.createdAt)) ||
      a.id.localeCompare(b.id)
  )
}

// what the owner approves is shown w/ hidden characters escaped, never dropped
function commandLines(title: string, commands: string[]): string[]
{
  return [
    style('primary').bold(title),
    ...(commands.length
      ? commands.map(
          (command, index) => `${index + 1}. ${revealUntrustedText(command)}`
        )
      : ['(none)']),
    '',
  ]
}

const HOSTED_PROVIDER_LABELS: Record<HostedProvider, string> = {
  anthropic: 'Anthropic',
  google: 'Google',
  openai: 'OpenAI',
}

export function hostedProviderLabel(model: string): string | undefined
{
  const { provider } = parseModelRef(model.trim())
  return provider === 'ollama' ? undefined : HOSTED_PROVIDER_LABELS[provider]
}

export function jobOverview(
  job: JobRecord,
  now: number,
  supervisorGone = false
): string[]
{
  const hostedProvider = hostedProviderLabel(job.spec.model)
  const orphaned =
    supervisorGone && (job.status === 'queued' || job.status === 'running')
  const consumed =
    job.consumedMs +
    (job.activeSince && !orphaned
      ? Math.max(0, now - Date.parse(job.activeSince))
      : 0)
  const lines = [
    ...(orphaned
      ? [
          style('warning')(
            `No live task supervisor owns this task; press c to cancel or run coral jobs resume ${job.id} to reconcile it.`
          ),
          '',
        ]
      : []),
    style('primary').bold('Objective'),
    revealUntrustedText(job.spec.objective),
    '',
    `Repository: ${sanitizeUntrustedText(job.spec.repository.source)}`,
    ...(job.spec.repository.folder
      ? [`Folder: ${sanitizeUntrustedText(job.spec.repository.folder)}`]
      : []),
    `Pinned commit: ${job.spec.repository.commit}`,
    `Model: ${sanitizeUntrustedText(job.spec.model)}`,
    ...(hostedProvider ? [`Hosted API: ${hostedProvider}`] : []),
    `Ollama host: ${sanitizeUntrustedText(job.spec.host)}`,
    `Active time: ${jobDuration(consumed)} / ${jobDuration(job.spec.activeTimeLimitMs)}`,
    `Repair attempts: ${job.repairs} / ${job.spec.maxRepairs}`,
    `Worktree: ${job.worktree ? sanitizeUntrustedText(job.worktree.path) : '(created after start)'}`,
    ...(job.worktree ? [`Branch: ${job.worktree.branch}`] : []),
    '',
    style('primary').bold('Plan'),
    revealUntrustedText(job.spec.plan),
    '',
    ...commandLines('Setup commands', job.spec.setup),
    ...commandLines('Verification commands', job.spec.checks),
  ]
  if (job.pendingCommand)
    lines.push(
      style('warning')(
        'Unsettled command; inspect its effects before continuation:'
      ),
      revealUntrustedText(job.pendingCommand.command),
      ''
    )
  const unsettled = unsettledShellCommands(job)
  if (unsettled.length > 0)
    lines.push(
      style('warning')(
        'Agent shell commands with uncertain results; inspect their effects before continuation:'
      ),
      ...unsettled.map(revealUntrustedText),
      ''
    )
  if (job.summary)
    lines.push(
      style('primary').bold('Summary'),
      sanitizeUntrustedText(job.summary),
      ''
    )
  if (job.error)
    lines.push(
      style('error')('Task needs attention'),
      revealUntrustedText(job.error),
      ''
    )
  if (job.status === 'draft')
    lines.push(
      'Review the pinned commit, plan, commands, and limits. Edit the JSON draft with e before acknowledging host execution.'
    )
  else if (job.status === 'ready_for_review')
    lines.push(
      'Review the preserved worktree and check evidence. Changes have not been applied or published.'
    )
  return lines
}

// restored blocks per checkpoint; the transcript caches key on block and array
// identity, so a poll that leaves the checkpoint unchanged re-renders nothing
const SNAPSHOT_BLOCKS = new WeakMap<SessionData, OutputBlock[]>()

function snapshotBlocks(
  snapshot: SessionData,
  presenter: ToolCallPresenter
): OutputBlock[]
{
  let blocks = SNAPSHOT_BLOCKS.get(snapshot)
  if (!blocks)
  {
    blocks = buildRestoredBlocks(snapshot.messages, snapshot.undo, presenter)
    SNAPSHOT_BLOCKS.set(snapshot, blocks)
  }
  return blocks
}

export function jobDetailLines(
  job: JobRecord,
  tab: JobTab,
  width: number,
  now: number,
  events: JobEvent[],
  snapshot: SessionData | undefined,
  diff: string | undefined,
  presenter: ToolCallPresenter,
  supervisorGone = false,
  diffError?: string
): string[]
{
  let lines: string[]
  if (tab === 'transcript')
  {
    if (!snapshot)
      return physicalLines(
        [
          'No settled conversation checkpoint yet. Open events for live progress.',
        ],
        width
      )
    // transcript rows are already wrapped & cached; wrap only the banner
    const rows = physicalLines(
      [
        style('muted')(
          'Last settled checkpoint. The events tab shows live execution.'
        ),
        '',
      ],
      width
    )
    for (const line of buildTranscriptLines({
      cwd: job.worktree?.path,
      blocks: snapshotBlocks(snapshot, presenter),
      streaming: '',
      width,
      forceExpanded: true,
    }))
      rows.push(line)
    return rows
  }
  else if (tab === 'events')
    lines = events.length
      ? events.flatMap((event) => [
          style('muted')(
            `${event.sequence} · ${event.at} · ${sanitizeUntrustedText(event.type)}`
          ),
          sanitizeUntrustedText(event.text),
          '',
        ])
      : ['No task events yet.']
  else if (tab === 'checks')
    lines = job.commandResults.length
      ? job.commandResults.flatMap((result) => [
          style(result.ok ? 'success' : 'error')(
            `${result.ok ? 'PASS' : 'FAIL'} · ${result.phase} · attempt ${result.attempt}`
          ),
          revealUntrustedText(result.command),
          style('muted')(`${result.startedAt} -> ${result.finishedAt}`),
          sanitizeUntrustedText(result.output || '(no output)'),
          ...(result.outputFile
            ? [
                style('muted')(
                  `Full output: ${jobCommandOutputPath(job.id, result.outputFile)}`
                ),
              ]
            : []),
          '',
        ])
      : ['No settled command results yet.']
  else if (tab === 'diff')
    // a diff that loaded once stays when a later read fails
    lines =
      diff !== undefined
        ? diff
          ? renderUnifiedDiff(diff, width)
          : ['(no changes)']
        : diffError
          ? [
              style('error')('Unable to load diff'),
              sanitizeUntrustedText(diffError),
            ]
          : ['Loading staged, unstaged, and untracked changes…']
  else lines = jobOverview(job, now, supervisorGone)
  return physicalLines(lines, width)
}
