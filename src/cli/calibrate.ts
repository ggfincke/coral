// src/cli/calibrate.ts
// measure how large a context window this machine can run for one model

import { CalibrationStop, systemMemoryMeter } from '../calibration/machine.js'
import {
  CalibrationRun,
  prepareCalibration,
  type CalibrationProgress,
  type CalibrationResult,
  type CalibrationSetup,
} from '../calibration/run.js'
import {
  calibrationRecordPath,
  CONTEXT_PROFILES,
  readCalibrationRecord,
  trialMeetsProfile,
  writeCalibrationRecord,
  type CalibrationTrial,
} from '../config/calibration.js'
import {
  resolveMemoryBudget,
  type MemoryKind,
} from '../config/memory-budget.js'
import { resolvePreferredLocalModel } from '../config/model-controls.js'
import { resolveStartupModel } from '../config/startup-model.js'
import { OllamaClient } from '../ollama/client.js'
import { parseModelRef } from '../providers/model-ref.js'
import { formatElapsed } from '../tui/shell/metrics.js'
import type { Model } from '../types/inference.js'
import { formatBytes } from '../utils/bytes.js'
import { ollamaCommandHint, toErrorMessage } from '../utils/errors.js'
import { sanitizeUntrustedText } from '../utils/untrusted-text.js'
import type { CliOptions } from './args.js'
import { onClosedOutput } from './closed-output.js'

const MiB = 1024 ** 2
const CANCELLED_EXIT_CODE = 130
const HANGUP_EXIT_CODE = 129
const CLOSED_OUTPUT_EXIT_CODE = 141

type Measured = Extract<CalibrationResult, { status: 'measured' }>

export async function runCalibrateCli(options: CliOptions): Promise<number>
{
  const cancel = new AbortController()
  let exitCode = CANCELLED_EXIT_CODE
  const stop = () => cancel.abort(new CalibrationStop('Calibration cancelled'))
  // a second Ctrl+C finds no handler & ends the process at once
  const onSignal = () =>
  {
    report('Stopping. Nothing will be saved.')
    stop()
  }
  // the run still unloads its model once nobody is left to read the result. a
  // closing terminal sends SIGHUP twice, so this one stays
  const onHangup = () =>
  {
    exitCode = HANGUP_EXIT_CODE
    stop()
  }
  onClosedOutput([process.stdout, process.stderr], () =>
  {
    if (!cancel.signal.aborted) exitCode = CLOSED_OUTPUT_EXIT_CODE
    stop()
  })
  process.once('SIGINT', onSignal)
  process.once('SIGTERM', onSignal)
  process.on('SIGHUP', onHangup)
  try
  {
    return await calibrate(options, cancel.signal)
  }
  catch (error)
  {
    if (cancel.signal.aborted) return exitCode
    report(`Cannot calibrate: ${toErrorMessage(error)}`)
    return 1
  }
  finally
  {
    process.off('SIGINT', onSignal)
    process.off('SIGTERM', onSignal)
    process.off('SIGHUP', onHangup)
  }
}

async function calibrate(
  options: CliOptions,
  signal: AbortSignal
): Promise<number>
{
  const client = new OllamaClient(options.host)
  if (options.model && parseModelRef(options.model).provider !== 'ollama')
    throw new Error(`${options.model} is hosted, so it uses no local memory.`)
  const memory = await resolveMemoryBudget()
  const deps = { client, meter: systemMemoryMeter(memory.gpuBytes), signal }
  const setup = await prepareCalibration(
    deps,
    options.host,
    (installed) => options.model ?? startupModel(installed, options.host),
    memory
  )
  if (options.dryRun)
  {
    if (options.json) printJson({ status: 'planned', ...setup })
    else print(describePlan(setup))
    return 0
  }

  report(
    `Measuring ${setup.model} on ${setup.machine.gpu || 'this machine'}. Leave Ollama alone until this finishes.`
  )
  const started = performance.now()
  const run = new CalibrationRun(setup, deps, (event) =>
    report(describeProgress(event, setup.plan.memoryKind))
  )
  let result: CalibrationResult
  try
  {
    result = await run.run()
  }
  finally
  {
    await run.release().catch((error: unknown) => report(toErrorMessage(error)))
  }
  signal.throwIfAborted()
  report(`Finished in ${formatElapsed(performance.now() - started)}.`)
  return finish(setup, result, options.json === true)
}

// save & print what was measured, or say why nothing was
function finish(
  setup: CalibrationSetup,
  result: CalibrationResult,
  json: boolean
): number
{
  if (result.status === 'no fit')
  {
    if (json) printJson(result)
    report(describeNoFit(setup, result.trials))
    return 1
  }
  // show the numbers even when the disk refuses them, since they took a while
  if (json) printJson(result)
  else print(describeResult(result))
  writeCalibrationRecord(result.record)
  report('Saved. New Coral sessions for this model use it.')
  return 0
}

// the model a plain coral launch would offer first
function startupModel(installed: readonly Model[], host: string): string
{
  const model = resolvePreferredLocalModel(installed)
  if (!model)
    throw new Error(
      `No local chat model found. Run ${ollamaCommandHint('pull', resolveStartupModel(), host)}.`
    )
  return model
}

// === Output ===

// progress & problems go to stderr, so stdout holds only the result. model
// names come from the host, so a terminal gets them w/o control sequences
function report(text: string | undefined): void
{
  if (text === undefined) return
  console.error(process.stderr.isTTY ? sanitizeUntrustedText(text) : text)
}

function print(text: string): void
{
  console.log(process.stdout.isTTY ? sanitizeUntrustedText(text) : text)
}

function printJson(value: unknown): void
{
  console.log(JSON.stringify(value, null, 2))
}

function count(value: number): string
{
  return value.toLocaleString('en-US')
}

function windowName(window: number): string
{
  return window % 1_024 === 0 ? `${window / 1_024}K` : count(window)
}

function describeMemory(trial: CalibrationTrial, kind: MemoryKind): string
{
  const split = 'partly on the CPU'
  if (kind === 'unified')
  {
    const share = `${Math.round(trial.modelShare * 100)}% of RAM`
    return trial.fullyOnGpu ? share : `${share}, ${split}`
  }
  return trial.fullyOnGpu
    ? `${count(Math.floor(trial.lowestFreeBytes / MiB))} MiB free`
    : split
}

function describeProgress(
  event: CalibrationProgress,
  kind: MemoryKind
): string | undefined
{
  switch (event.type)
  {
    case 'trial started':
      // a short request is over before anyone reads about it
      return event.promptTokens === undefined
        ? undefined
        : `full prompt at ${windowName(event.window)}: ${count(event.promptTokens)} tokens${describeWait(event.promptTokens, event.basis)}`
    case 'trial finished':
    {
      const { trial } = event
      const name = trial.kind === 'search' ? 'short request' : 'full prompt'
      const outcome = trial.ok ? describeMemory(trial, kind) : trial.failure
      return `${name} at ${windowName(trial.window)}: ${outcome}, ${formatElapsed(trial.seconds * 1_000)}`
    }
    case 'refilling':
      return `full prompt at ${windowName(event.window)}: it missed its size, so it is filled again`
    case 'remeasuring':
      return `full prompt at ${windowName(event.window)}: another app freed memory meanwhile, so it is measured again`
    case 'questions answered':
    {
      const { kind: asked, window, correct, total } = event.score
      return `${correct} of ${total} questions right ${asked === 'control' ? 'with a short prompt' : `with the ${windowName(window)} window full`}`
    }
    case 'accuracy skipped':
      return `accuracy skipped: ${event.reason}`
    case 'window dropped':
      return `${windowName(event.window)} dropped during its questions: ${event.reason}`
    case 'left loaded':
      return `Left ${event.running} loaded because another client may be using Ollama. Only unload when idle. ${event.stopHint}`
  }
}

// scale the closest measured prompt. long prompts slow down as they grow, so a
// larger one takes at least that long
function describeWait(tokens: number, basis?: CalibrationTrial): string
{
  if (!basis) return ''
  const scaled = formatElapsed(
    (basis.seconds * tokens * 1_000) / basis.promptTokens
  )
  return tokens > basis.promptTokens
    ? `, at least ${scaled}`
    : `, about ${scaled}`
}

function describePlan(setup: CalibrationSetup): string
{
  const { plan, machine } = setup
  const windows = `${windowName(plan.windows[0]!)} to ${windowName(plan.windows.at(-1)!)}`
  const earlier = readCalibrationRecord(setup.digest, setup.server)
  return [
    `Model: ${setup.model}`,
    `Machine: ${machine.gpu || 'unknown'}, ${formatBytes(machine.memoryBytes)} ${plan.memoryKind === 'discrete' ? 'VRAM' : 'RAM'}`,
    `Window now: ${count(setup.currentWindow)}, model limit ${count(setup.nativeContext)}`,
    plan.allocatesAtLoad
      ? `1. Try ${windows} with short requests to find where memory runs out.`
      : `1. Start at ${windowName(plan.firstConfirm)}. Memory grows with the prompt on this runner, so short requests cannot search.`,
    `2. Fill the window of each profile (${CONTEXT_PROFILES.join(', ')}) and step down when one misses its limit.`,
    '3. Ask 12 questions with the largest window full and 12 with a short prompt, or 24 of each if they differ.',
    '4. Save one record.',
    earlier
      ? `The trials took ${formatElapsed(earlier.trials.reduce((sum, trial) => sum + trial.seconds, 0) * 1_000)} last time.`
      : 'No earlier run to base a duration on.',
  ].join('\n')
}

// a window can be filled twice, & its worst reading is the one that decided. on
// a Mac a load that did not fit on the GPU is worse than any that did
function worstConfirmTrial(
  trials: readonly CalibrationTrial[],
  window: number,
  kind: MemoryKind
): CalibrationTrial
{
  const pressure = (trial: CalibrationTrial) =>
    kind === 'discrete'
      ? -trial.lowestFreeBytes
      : trial.modelShare + (trial.fullyOnGpu ? 0 : 1)
  return trials
    .filter((trial) => trial.kind === 'confirm' && trial.window === window)
    .reduce((worst, trial) =>
      pressure(trial) > pressure(worst) ? trial : worst
    )
}

function describeResult({ record, windows }: Measured): string
{
  const kind = record.machine.memoryKind
  const outside: string[] = []
  const rows = CONTEXT_PROFILES.map((profile) =>
  {
    const window = windows[profile]
    const trial = worstConfirmTrial(record.trials, window, kind)
    if (!trialMeetsProfile(trial, kind, profile)) outside.push(profile)
    return [
      profile,
      count(window),
      count(trial.promptTokens),
      describeMemory(trial, kind),
      formatElapsed(trial.seconds * 1_000),
    ]
  })
  const header = [
    'Profile',
    'Window',
    'Prompt',
    kind === 'discrete' ? 'Lowest VRAM' : 'Model used',
    'Time',
  ]
  const lines = [`${record.model} on ${record.machine.gpu}`, '']
  lines.push(...alignRows([header, ...rows]))
  if (outside.length > 0)
  {
    lines.push(
      '',
      `No measured window meets the ${outside.join(' or ')} limit, so the smallest one is used.`
    )
  }
  const scores = record.accuracy?.scores ?? []
  if (scores.length > 0) lines.push('')
  for (const { kind: asked, window, correct, total } of scores)
  {
    const prompt =
      asked === 'control' ? 'short prompt' : `${windowName(window)} window full`
    lines.push(`Questions, ${prompt}: ${correct} of ${total} right`)
  }
  if (record.accuracy?.capWindow)
  {
    lines.push(
      `Answers got worse at a larger window, so no profile goes above ${windowName(record.accuracy.capWindow)} (the highest checked window that kept its accuracy).`
    )
  }
  if (record.accuracySkipped)
  {
    lines.push(
      '',
      `Accuracy at ${windowName(windows.aggressive)} was not checked: ${record.accuracySkipped}.`
    )
  }
  return lines.join('\n')
}

// first column left, the rest right
function alignRows(rows: readonly (readonly string[])[]): string[]
{
  const widths = rows[0]!.map((_, column) =>
    Math.max(...rows.map((row) => row[column]!.length))
  )
  return rows.map((row) =>
    row
      .map((cell, column) =>
        column === 0
          ? cell.padEnd(widths[column]!)
          : cell.padStart(widths[column]!)
      )
      .join('  ')
  )
}

function describeNoFit(
  setup: CalibrationSetup,
  trials: readonly CalibrationTrial[]
): string
{
  const kind = setup.plan.memoryKind
  const smallest = trials.reduce((least, trial) =>
    trial.window <= least.window ? trial : least
  )
  const reading = smallest.ok
    ? describeMemory(smallest, kind)
    : smallest.failure
  const earlier = readCalibrationRecord(setup.digest, setup.server)
  return [
    kind === 'discrete'
      ? `${setup.model} does not fit fully on this GPU.`
      : `${setup.model} does not fit in this Mac's share for models.`,
    `At ${windowName(smallest.window)}: ${reading}.`,
    earlier
      ? `Nothing was saved, so Coral keeps the earlier measurement. Delete ${calibrationRecordPath(setup.digest, setup.server)} if this result is right.`
      : 'Nothing was saved, so Coral keeps its memory estimate.',
  ].join(' ')
}
