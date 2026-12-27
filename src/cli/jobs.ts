// src/cli/jobs.ts
// dispatch durable coding task commands and private process entrypoints

import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import {
  Command,
  CommanderError,
  InvalidArgumentError,
  Option,
} from 'commander'
import { coralConfigIssues } from '../config/permissions.js'
import { controlJob } from '../jobs/client.js'
import { runJobService } from '../jobs/entry.js'
import { getJobDiff } from '../jobs/git.js'
import { createJobPlan } from '../jobs/plan.js'
import { assertJobsPlatform } from '../jobs/process.js'
import { isSupervisorProvenGone } from '../jobs/supervisor.js'
import {
  jobCommandOutputPath,
  jobRecordPath,
  jobSpecDigest,
  listJobRecords,
  readJob,
  readJobEvents,
  readJobSnapshot,
  MAX_JOB_ACTIVE_MS,
  parseJobActiveMinutes,
} from '../jobs/store.js'
import {
  DEFAULT_JOB_ACTIVE_MS,
  DEFAULT_JOB_REPAIRS,
  unsettledShellCommands,
  type JobRecord,
} from '../jobs/types.js'
import { DEFAULT_OLLAMA_HOST } from '../ollama/host.js'
import { nonBlank, version } from './args.js'
import { onClosedOutput } from './closed-output.js'
import { readPromptStream } from './exec.js'
import { toErrorMessage } from '../utils/errors.js'
import {
  revealUntrustedText,
  sanitizeUntrustedText,
} from '../utils/untrusted-text.js'

function output(text: string): void
{
  process.stdout.write(`${sanitizeUntrustedText(text)}\n`)
}

// for commands & specs, where dropping a hidden character would misreport what
// runs, so it is shown escaped instead
function reveal(text: string): void
{
  output(revealUntrustedText(text))
}

function json(value: unknown): void
{
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`)
}

function integer(value: string): number
{
  const parsed = Number(value)
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(parsed))
    throw new InvalidArgumentError('Use a nonnegative whole number.')
  return parsed
}

function minutes(value: string): number
{
  const parsed = parseJobActiveMinutes(value)
  if (!parsed.ok)
    throw new InvalidArgumentError(
      `Use positive minutes with millisecond precision, at most ${MAX_JOB_ACTIVE_MS} milliseconds total.`
    )
  return parsed.minutes
}

const SUPERVISOR_CHECK_MS = 3_000

function isActiveStatus(status: JobRecord['status']): boolean
{
  return status === 'queued' || status === 'running'
}

function orphanNote(id: string): string
{
  return `No live task supervisor owns task ${id}; run coral jobs resume ${id} or coral jobs cancel ${id} to reconcile it.`
}

function orphanListNote(): string
{
  return 'No live task supervisor owns queued/running tasks; run coral jobs resume <id> or coral jobs cancel <id> to reconcile.'
}

interface ResumeDecisions
{
  setupResolution?: 'retry' | 'skip'
  shellResolution?: 'continue' | 'retry'
}

// the resume flags for decisions this task still waits for; one without time
// left can't be resumed whatever the owner decides
function missingDecisions(job: JobRecord, made: ResumeDecisions = {}): string
{
  if (job.consumedMs >= job.spec.activeTimeLimitMs) return ''
  const flags: string[] = []
  if (job.pendingCommand?.phase === 'setup' && !made.setupResolution)
    flags.push('--setup-resolution retry|skip')
  if (job.pendingCommand?.phase === 'checks')
  {
    if (made.shellResolution !== 'retry') flags.push('--shell-resolution retry')
  }
  else if (unsettledShellCommands(job).length && !made.shellResolution)
    flags.push('--shell-resolution continue|retry')
  return flags.join(' ')
}

function describe(job: JobRecord, transcript = false, orphan = false): void
{
  output(
    `Task ${job.id}: ${job.status}${orphan ? ' (no live supervisor)' : ''}${job.phase ? ` (${job.phase})` : ''}`
  )
  if (orphan) output(`Attention: ${orphanNote(job.id)}`)
  output(
    `Active time recorded: ${(job.consumedMs / 60_000).toFixed(2)} / ${job.spec.activeTimeLimitMs / 60_000} minutes; repairs: ${job.repairs} / ${job.spec.maxRepairs}`
  )
  if (job.worktree)
    output(`Worktree: ${job.worktree.path}\nBranch: ${job.worktree.branch}`)
  if (job.error) reveal(`Attention: ${job.error}`)
  if (job.continuation)
    output(`Pending continuation instructions:\n${job.continuation}`)
  if (job.summary) output(`Summary:\n${job.summary}`)
  reveal(`Exact specification:\n${JSON.stringify(job.spec, null, 2)}`)
  output(`Specification digest: ${jobSpecDigest(job.spec)}`)
  if (job.status === 'draft')
  {
    output(`Edit the spec in: ${jobRecordPath(job.id)}`)
    output(
      `After editing, run coral jobs show ${job.id} to review the updated specification and digest.`
    )
    output(
      'Setup, verification, and Agent shell commands run on this host. The worktree is not a sandbox.'
    )
    output(
      `Approve this exact draft: coral jobs start ${job.id} --approve ${jobSpecDigest(job.spec)} --allow-host-shell`
    )
  }
  if (job.pendingCommand)
    reveal(`Unsettled command:\n${JSON.stringify(job.pendingCommand, null, 2)}`)
  if (job.unsettledShells?.length)
    reveal(
      `Shell execution since the last settled task turn:\n${JSON.stringify(job.unsettledShells, null, 2)}`
    )
  const decisions = missingDecisions(job)
  if (decisions && (orphan || !isActiveStatus(job.status)))
    output(
      `Decide about the unsettled commands: coral jobs resume ${job.id} ${decisions}`
    )
  if (job.commandResults.length)
  {
    output('Command results:')
    for (const result of job.commandResults)
      output(
        `[${result.phase}, attempt ${result.attempt}, ${result.ok ? 'pass' : 'fail'}] ${revealUntrustedText(result.command)}\n${result.output}` +
          (result.outputFile
            ? `\nFull output: ${jobCommandOutputPath(job.id, result.outputFile)}`
            : '')
      )
  }
  if (transcript)
  {
    if (!job.snapshot)
      output(
        `No settled conversation checkpoint yet. Use coral jobs logs ${job.id} to inspect current progress.`
      )
    else
    {
      const snapshot = readJobSnapshot(job.id, job.snapshot)
      output('Last settled conversation:')
      for (const message of snapshot.messages)
      {
        output(
          `[${message.role}${message.tool_name ? `: ${message.tool_name}` : ''}]\n${message.content}`
        )
        if (message.thinking) output(`[thinking]\n${message.thinking}`)
        if (message.tool_calls?.length)
          output(JSON.stringify(message.tool_calls, null, 2))
      }
    }
  }
}

async function objectiveFromInput(
  value: string | undefined,
  path: string | undefined,
  signal: AbortSignal
): Promise<string>
{
  if (value !== undefined && path !== undefined)
    throw new Error('Provide an objective argument or --prompt-file, not both.')
  if (path !== undefined)
  {
    if (path === '-' && process.stdin.isTTY)
      throw new Error('--prompt-file - requires piped stdin')
    const contents =
      path === '-'
        ? Buffer.from(await readPromptStream(process.stdin, signal))
        : await readFile(resolve(path))
    if (contents.byteLength > 128 * 1024)
      throw new Error('Objective file exceeds 128 KiB.')
    value = contents.toString('utf8')
  }
  if (!value?.trim()) throw new Error('Provide a nonempty task objective.')
  // a UTF-16 file decodes with NUL bytes, which a task record cannot store
  if (value.includes('\0'))
    throw new Error('Task text must be UTF-8 without NUL bytes.')
  return value.trim()
}

async function followLogs(
  id: string,
  options: { after: number; follow?: boolean; json?: boolean },
  signal: AbortSignal
): Promise<void>
{
  readJob(id)
  let cursor = options.after
  let nextSupervisorCheck = 0
  const emitEvents = () =>
  {
    for (const event of readJobEvents(id, cursor))
    {
      if (options.json) process.stdout.write(`${JSON.stringify(event)}\n`)
      else
        output(`[${event.at} #${event.sequence} ${event.type}] ${event.text}`)
      cursor = event.sequence
    }
  }
  do
  {
    signal.throwIfAborted()
    // settlement events are appended before the status, so reading the
    // status first guarantees the final event is in this batch
    const settled = options.follow && !isActiveStatus(readJob(id).status)
    emitEvents()
    if (!options.follow || settled) break
    const now = performance.now()
    if (now >= nextSupervisorCheck)
    {
      nextSupervisorCheck = now + SUPERVISOR_CHECK_MS
      if (isSupervisorProvenGone())
      {
        // re-read once in case the supervisor settled the task and exited mid-poll
        const fresh = readJob(id)
        emitEvents()
        if (isActiveStatus(fresh.status))
        {
          const note = orphanNote(id)
          if (options.json) process.stderr.write(`${note}\n`)
          else output(note)
        }
        break
      }
    }
    await delay(250, undefined, { signal })
  } while (!signal.aborted)
}

// what a shell reports for a command each signal ended
const SIGNAL_EXIT_CODES = [
  ['SIGHUP', 129],
  ['SIGINT', 130],
  ['SIGTERM', 143],
] as const

export async function runJobsCli(args: string[]): Promise<number>
{
  // internal commands stay outside commander help and retain parent-owned service lifetimes
  if (args[0] === '_supervise' || args[0] === '_worker')
  {
    try
    {
      await runJobService(args[0], args[1])
      return 0
    }
    catch (error)
    {
      process.stderr.write(`${sanitizeUntrustedText(toErrorMessage(error))}\n`)
      return 1
    }
  }

  const abort = new AbortController()
  let signalExitCode: number | undefined
  const handlers = SIGNAL_EXIT_CODES.map(([signal, code]) =>
  {
    const listener = () =>
    {
      signalExitCode = code
      abort.abort()
    }
    return [signal, listener] as const
  })
  // set once the supervisor took a request, which a later Ctrl+C cannot undo
  let accepted = false
  const control = async (request: Parameters<typeof controlJob>[0]) =>
  {
    const response = await controlJob(request, abort.signal)
    accepted = true
    return response
  }
  const command = new Command()
    .name('coral jobs')
    .version(version)
    .description(
      'Prepare, run, and review persistent coding tasks in dedicated Git worktrees'
    )
    .exitOverride()
    .configureOutput({
      writeErr: (text) => process.stderr.write(sanitizeUntrustedText(text)),
    })
    .hook('preAction', () => assertJobsPlatform())

  command
    .command('plan [objective]')
    .description(
      'Inspect committed code and save an editable proposal without executing it'
    )
    .requiredOption(
      '-m, --model <model>',
      'Ollama model, or anthropic/<id>, google/<id>, or openai/<id> for a hosted API',
      nonBlank
    )
    .option(
      '--prompt-file <path>',
      'read the objective from a UTF-8 file; - reads stdin',
      nonBlank
    )
    .option('--cwd <path>', 'source Git checkout', nonBlank, process.cwd())
    .option(
      '--ref <commit>',
      'committed starting point; explicitly use HEAD to exclude dirty changes',
      nonBlank
    )
    .option('--host <url>', 'Ollama host URL', nonBlank, DEFAULT_OLLAMA_HOST)
    .option(
      '--time-limit <minutes>',
      'active execution budget in minutes',
      minutes,
      DEFAULT_JOB_ACTIVE_MS / 60_000
    )
    .option(
      '--max-repairs <count>',
      'automatic repair attempt budget',
      integer,
      DEFAULT_JOB_REPAIRS
    )
    .option(
      '--json',
      'print the draft, its path, and specification digest as JSON'
    )
    .action(
      async (
        objective: string | undefined,
        options: {
          model: string
          promptFile?: string
          cwd: string
          ref?: string
          host: string
          timeLimit: number
          maxRepairs: number
          json?: boolean
        }
      ) =>
      {
        if (!options.json)
          process.stderr.write(
            'Inspecting the selected commit and preparing an editable task draft…\n'
          )
        const cwd = resolve(options.cwd)
        for (const issue of coralConfigIssues(cwd))
          process.stderr.write(`${sanitizeUntrustedText(issue)}\n`)
        const job = await createJobPlan(
          {
            objective: await objectiveFromInput(
              objective,
              options.promptFile,
              abort.signal
            ),
            cwd,
            ref: options.ref,
            model: options.model,
            host: options.host,
            activeTimeLimitMs: options.timeLimit * 60_000,
            maxRepairs: options.maxRepairs,
          },
          {},
          abort.signal
        )
        if (options.json)
          json({
            job,
            digest: jobSpecDigest(job.spec),
            draftPath: jobRecordPath(job.id),
          })
        else describe(job)
      }
    )

  command
    .command('start <id>')
    .description(
      'Approve an exact reviewed draft and add it to the background queue'
    )
    .requiredOption(
      '--approve <digest>',
      'specification digest printed by plan or show',
      nonBlank
    )
    .option(
      '--allow-host-shell',
      'acknowledge that all task shell commands run on this host'
    )
    .option('--json', 'print the accepted task as JSON')
    .action(
      async (
        id: string,
        options: { approve: string; allowHostShell?: boolean; json?: boolean }
      ) =>
      {
        if (!options.allowHostShell)
          throw new Error(
            'Starting requires --allow-host-shell: setup, checks, and Agent shell commands execute on this host; worktrees are not sandboxes.'
          )
        const draft = readJob(id)
        if (draft.status !== 'draft')
          throw new Error('Only a draft task can be started.')
        if (options.approve !== jobSpecDigest(draft.spec))
          throw new Error(
            `The draft differs from the approved digest. Run coral jobs show ${id} and review its current specification.`
          )
        const response = await control({
          action: 'start',
          id,
          digest: options.approve,
          hostShell: true,
        })
        const job = response.job ?? readJob(id)
        if (options.json) json(job)
        else
          output(
            `Task ${id} accepted: ${job.status}. It continues when this viewer closes.\nInspect: coral jobs show ${id}\nFollow: coral jobs logs ${id} --follow`
          )
      }
    )

  command
    .command('list')
    .description('List tasks without starting or changing execution')
    .option('--json', 'print task records as JSON')
    .action((options: { json?: boolean }) =>
    {
      let { jobs, invalid } = listJobRecords()
      let supervisorGone = false
      if (jobs.some((job) => isActiveStatus(job.status)))
      {
        supervisorGone = isSupervisorProvenGone()
        // re-read once in case the supervisor settled a task and exited mid-read
        if (supervisorGone) ({ jobs, invalid } = listJobRecords())
      }
      const hasOrphan =
        supervisorGone && jobs.some((job) => isActiveStatus(job.status))
      if (options.json)
      {
        json(jobs)
        if (hasOrphan) process.stderr.write(`${orphanListNote()}\n`)
      }
      else if (jobs.length === 0 && invalid.length === 0)
        output('No coding tasks yet. Create one with coral jobs plan.')
      else
      {
        for (const job of jobs)
        {
          const orphan = supervisorGone && isActiveStatus(job.status)
          output(
            `${job.id}  ${job.status.padEnd(16)}  ${job.spec.objective.replace(/\s+/g, ' ')}${orphan ? ' (no live supervisor)' : ''}`
          )
        }
        if (hasOrphan) output(orphanListNote())
      }
      for (const record of invalid)
        process.stderr.write(
          `${record.id}  unreadable        ${sanitizeUntrustedText(record.error)}\n`
        )
    })

  command
    .command('show <id>')
    .description(
      'Inspect the specification, progress, checks, and review location'
    )
    .option('--transcript', 'include the last settled conversation checkpoint')
    .option('--json', 'print task details, digest, and draft path as JSON')
    .action((id: string, options: { transcript?: boolean; json?: boolean }) =>
    {
      let job = readJob(id)
      let orphan = false
      if (isActiveStatus(job.status) && isSupervisorProvenGone())
      {
        // re-read once in case the supervisor settled the task and exited mid-read
        job = readJob(id)
        orphan = isActiveStatus(job.status)
      }
      if (options.json)
      {
        json({
          job,
          digest: jobSpecDigest(job.spec),
          draftPath: jobRecordPath(id),
          ...(options.transcript && job.snapshot
            ? { transcript: readJobSnapshot(id, job.snapshot) }
            : {}),
        })
        if (orphan) process.stderr.write(`${orphanNote(id)}\n`)
      }
      else describe(job, options.transcript, orphan)
    })

  command
    .command('logs <id>')
    .description('Read bounded task events; follow until settlement or Ctrl+C')
    .option(
      '-f, --follow',
      'follow new events; closing the viewer leaves the task running'
    )
    .option(
      '--after <sequence>',
      'only show events after this cursor',
      integer,
      0
    )
    .option('--json', 'emit one JSON event per line')
    .action(
      async (
        id: string,
        options: { follow?: boolean; after: number; json?: boolean }
      ) => followLogs(id, options, abort.signal)
    )

  command
    .command('cancel <id>')
    .description(
      'Cancel queued work or request joined termination of an active task'
    )
    .option('--json', 'print the task and whether cancellation is pending')
    .action(async (id: string, options: { json?: boolean }) =>
    {
      const response = await control({ action: 'cancel', id })
      const job = response.job ?? readJob(id)
      const pending = job.status === 'running'
      if (options.json) json({ job, cancellationPending: pending })
      else
        output(
          pending
            ? `Cancellation requested for ${id}. Owned processes are stopping. Use coral jobs show ${id} to inspect settlement.`
            : `Task ${id}: ${job.status}.`
        )
    })

  command
    .command('resume <id> [instructions]')
    .description(
      'Explicitly reconcile and continue a settled or interrupted task with retained budgets'
    )
    .option(
      '--instructions <text>',
      'additional continuation instructions',
      nonBlank
    )
    .option(
      '--prompt-file <path>',
      'read continuation instructions from a UTF-8 file; - reads stdin',
      nonBlank
    )
    .addOption(
      new Option(
        '--setup-resolution <resolution>',
        'explicitly retry or skip the displayed unsettled setup command'
      ).choices(['retry', 'skip'])
    )
    .addOption(
      new Option(
        '--shell-resolution <resolution>',
        'continue without replaying uncertain Agent shell commands, or permit retry of interrupted shell/check commands after inspection'
      ).choices(['continue', 'retry'])
    )
    .option('--json', 'print the queued task as JSON')
    .action(
      async (
        id: string,
        instructions: string | undefined,
        options: ResumeDecisions & {
          promptFile?: string
          instructions?: string
          json?: boolean
        }
      ) =>
      {
        if (instructions !== undefined && options.instructions !== undefined)
          throw new Error(
            'Provide positional instructions or --instructions, not both.'
          )
        const supplied = options.instructions ?? instructions
        // empty text keeps instructions an earlier resume did not finish
        const text =
          supplied !== undefined || options.promptFile !== undefined
            ? await objectiveFromInput(
                supplied,
                options.promptFile,
                abort.signal
              )
            : ''
        const response = await control({
          action: 'resume',
          id,
          instructions: text,
          setupResolution: options.setupResolution,
          shellResolution: options.shellResolution,
        })
        const job = response.job ?? readJob(id)
        if (options.json)
        {
          json(job)
          return
        }
        output(
          `Task ${id}: ${job.status}. Consumed time and repair attempts are retained.\nFollow: coral jobs logs ${id} --follow`
        )
        const decisions = missingDecisions(job, options)
        if (decisions)
          output(
            `This run can only inspect; it then waits for a decision about the unsettled commands: coral jobs resume ${id} ${decisions}`
          )
      }
    )

  command
    .command('diff <id>')
    .description(
      'Show tracked, staged, and untracked changes in the owned worktree'
    )
    .option('--json', 'print the task ID, worktree, and diff as JSON')
    .action(async (id: string, options: { json?: boolean }) =>
    {
      const job = readJob(id)
      if (!job.worktree) throw new Error('This task has no worktree yet.')
      const diff = await getJobDiff(job, abort.signal)
      if (options.json) json({ id, worktree: job.worktree, diff })
      else output(diff)
    })

  // a reader that left ends a plan or a followed log; a command that already
  // did its work keeps its own exit code
  let outputClosed = false
  onClosedOutput([process.stdout, process.stderr], () =>
  {
    outputClosed = true
    abort.abort()
  })
  for (const [signal, listener] of handlers) process.once(signal, listener)
  try
  {
    await command.parseAsync(args.length ? args : ['--help'], { from: 'user' })
    return accepted ? 0 : (signalExitCode ?? 0)
  }
  catch (error)
  {
    if (signalExitCode) return signalExitCode
    if (error instanceof CommanderError && error.exitCode === 0) return 0
    if (outputClosed) return 141
    if (error instanceof CommanderError) return error.exitCode
    process.stderr.write(`${sanitizeUntrustedText(toErrorMessage(error))}\n`)
    return 1
  }
  finally
  {
    for (const [signal, listener] of handlers) process.off(signal, listener)
  }
}
