// tests/scripts/eval/run.ts
// drive live Ollama model evals through the CLI

import { readFile, rm } from 'node:fs/promises'
import { defaultPartialPath, runEval } from './harness.js'
import { TASKS, taskById } from './tasks.js'
import {
  formatReport,
  reportToJson,
  upgradeSavedReport,
  type SavedReport,
} from './report.js'
import { comparisonProblems, formatComparison } from './compare.js'
import { proveSandbox } from './check-runner.js'
import { runPreflight } from './preflight.js'
import {
  evalTelemetryPath,
  formatTelemetry,
  loadTelemetry,
} from '../../../src/telemetry/store.js'
import { toErrorMessage } from '../../../src/utils/errors.js'
import { isPlainObject } from '../../../src/utils/guards.js'
import type { EvalOptions, EvalReport, EvalTask, TaskSet } from './types.js'

const COMPARE_USAGE =
  'tsx tests/scripts/eval/run.ts compare [--models] <before.json> <after.json>'
const REPORT_USAGE = 'tsx tests/scripts/eval/run.ts report <saved.json>'

function fail(message: string): never
{
  console.error(message)
  process.exit(1)
}

// require a flag value so typos don't get parsed as models or empty params
function requireFlagValue(argv: string[], index: number, flag: string): string
{
  const value = argv[index + 1]
  if (value === undefined || value.startsWith('--'))
  {
    fail(`${flag} requires a value`)
  }
  return value
}

// fail loudly on a non-positive or NaN numeric flag
function requirePositiveNumber(value: number, flag: string): number
{
  if (!Number.isFinite(value) || value <= 0)
  {
    fail(`${flag} must be a positive number`)
  }
  return value
}

// reject fractional loop bounds before the harness can mislabel reports
function requirePositiveInteger(value: number, flag: string): number
{
  requirePositiveNumber(value, flag)
  if (!Number.isInteger(value))
  {
    fail(`${flag} must be a positive integer`)
  }
  return value
}

// only two sampling modes exist; anything else is a typo worth failing on
function parseSampling(value: string): EvalOptions['sampling']
{
  const normalized = value.toLowerCase()
  if (normalized === 'pinned' || normalized === 'model')
  {
    return normalized
  }
  fail(`--sampling must be pinned or model, got ${value}`)
}

// coerce a --think flag value to the EvalOptions think type
function parseThink(value: string): EvalOptions['think']
{
  const normalized = value.toLowerCase()
  if (
    normalized === 'low' ||
    normalized === 'medium' ||
    normalized === 'high' ||
    normalized === 'xhigh'
  )
  {
    return normalized
  }
  if (normalized === 'true' || normalized === 'on')
  {
    return true
  }
  if (normalized === 'false' || normalized === 'off')
  {
    return false
  }
  fail(
    '--think must be one of low, medium, high, xhigh, on, off, true, or false'
  )
}

function parsePositiveNumberFlag(
  argv: string[],
  index: number,
  flag: string
): number
{
  return requirePositiveNumber(
    Number(requireFlagValue(argv, index, flag)),
    flag
  )
}

function parsePositiveIntegerFlag(
  argv: string[],
  index: number,
  flag: string
): number
{
  return requirePositiveInteger(
    Number(requireFlagValue(argv, index, flag)),
    flag
  )
}

function printUsageAndExit(): never
{
  fail(
    'usage: tsx tests/scripts/eval/run.ts <model...> ' +
      '[--set <hard|smoke> | --task <id>...] [--host <url>] [--reps <n>] ' +
      '[--max-iterations <n>] [--timeout <ms>] [--think <mode>] ' +
      '[--sampling <pinned|model>] [--json] [--save-telemetry]\n' +
      '       tsx tests/scripts/eval/run.ts --preflight ' +
      '[--set <hard|smoke> | --task <id>...]\n' +
      `       ${COMPARE_USAGE}\n` +
      `       ${REPORT_USAGE}`
  )
}

function parseSet(value: string): TaskSet
{
  if (value === 'smoke' || value === 'hard') return value
  fail('--set must be smoke or hard')
}

// pick one whole set, or named tasks from one set. unknown ids fail loudly; a
// repeated id runs once, in the order of its first flag
function resolveTasks({ set, taskFilter }: RunArgs): EvalTask[]
{
  if (taskFilter.length === 0)
  {
    return TASKS.filter((task) => task.set === (set ?? 'hard'))
  }
  if (set) fail('--task already picks the set; drop --set')

  const tasks = [...new Set(taskFilter)].map((id) =>
  {
    const task = taskById(id)
    if (!task)
    {
      fail(`unknown task id: ${id}`)
    }
    return task
  })
  if (tasks.some((task) => task.set !== tasks[0]!.set))
  {
    fail('smoke and hard tasks cannot share a run')
  }
  return tasks
}

// parse a saved --json report; fail loudly on a missing or malformed file
async function loadSavedReport(path: string): Promise<SavedReport>
{
  let parsed: unknown
  try
  {
    parsed = JSON.parse(await readFile(path, 'utf-8'))
  }
  catch (err)
  {
    fail(`cannot read eval report ${path}: ${toErrorMessage(err)}`)
  }
  if (
    !isPlainObject(parsed) ||
    !Array.isArray(parsed.models) ||
    !parsed.models.every(isPlainObject)
  )
  {
    fail(`${path} is not a Coral eval --json report`)
  }
  return parsed as unknown as SavedReport
}

// compare also needs to know what each run measured
async function loadReport(path: string): Promise<EvalReport>
{
  const report = await loadSavedReport(path)
  if (!isPlainObject(report.metadata))
  {
    fail(
      `${path} has no run metadata, so there is no telling what it measured; run the eval again to compare it`
    )
  }
  return report as EvalReport
}

// `report` prints a saved run again w/o a model, a server, or a grader check
async function reportMain(argv: string[]): Promise<void>
{
  const [path, ...rest] = argv
  if (path === undefined || path.startsWith('--') || rest.length > 0)
  {
    fail(`usage: ${REPORT_USAGE}`)
  }
  const saved = await loadSavedReport(path)
  let text: string
  try
  {
    text = formatReport(upgradeSavedReport(saved))
  }
  catch (err)
  {
    fail(`cannot render ${path}: ${toErrorMessage(err)}`)
  }
  console.log(text)
}

// `compare` prints deltas instead of running models
async function compareMain(argv: string[]): Promise<void>
{
  const acrossModels = argv.includes('--models')
  const [beforePath, afterPath, ...rest] = argv.filter(
    (arg) => arg !== '--models'
  )
  if (beforePath === undefined || afterPath === undefined || rest.length > 0)
  {
    fail(`usage: ${COMPARE_USAGE}`)
  }
  const [before, after] = await Promise.all([
    loadReport(beforePath),
    loadReport(afterPath),
  ])
  const problems = comparisonProblems(before, after, { acrossModels })
  if (problems.length > 0)
  {
    fail(['these runs cannot be compared:', ...problems].join('\n  '))
  }
  console.log(formatComparison(before, after, { acrossModels }))
}

// stop before any model time when a grader cannot tell broken from fixed
async function requirePreflight(
  tasks: EvalTask[],
  print: (line: string) => void
): Promise<void>
{
  const results = await runPreflight(tasks)
  for (const { taskId, status, detail } of results)
  {
    print(`preflight ${taskId}: ${status}, ${detail}`)
  }
  if (results.some((result) => result.status === 'broken'))
  {
    fail('preflight failed, so no model was run')
  }
}

// `--preflight` alone also reports the sandbox, even for tasks that skip it
async function preflightMain(tasks: EvalTask[]): Promise<void>
{
  try
  {
    await proveSandbox()
    console.log('sandbox: denies network, outside writes, and home reads')
  }
  catch (err)
  {
    fail(`sandbox: ${toErrorMessage(err)}`)
  }
  await requirePreflight(tasks, console.log)
}

interface RunArgs
{
  models: string[]
  set?: TaskSet
  taskFilter: string[]
  opts: EvalOptions
  asJson: boolean
  preflightOnly: boolean
}

function parseRunArgs(argv: string[]): RunArgs
{
  const models: string[] = []
  let set: TaskSet | undefined
  const taskFilter: string[] = []
  const opts: EvalOptions = {}
  let asJson = false
  let preflightOnly = false

  for (let i = 0; i < argv.length; i++)
  {
    const arg = argv[i]!
    switch (arg)
    {
      case '--host':
        opts.host = requireFlagValue(argv, i, arg)
        i++
        break
      case '--reps':
        opts.reps = parsePositiveIntegerFlag(argv, i, arg)
        i++
        break
      case '--set':
        set = parseSet(requireFlagValue(argv, i, arg))
        i++
        break
      case '--task':
        taskFilter.push(requireFlagValue(argv, i, arg))
        i++
        break
      case '--max-iterations':
        opts.maxIterations = parsePositiveIntegerFlag(argv, i, arg)
        i++
        break
      case '--timeout':
        opts.timeoutMs = parsePositiveNumberFlag(argv, i, arg)
        i++
        break
      case '--think':
        opts.think = parseThink(requireFlagValue(argv, i, arg))
        i++
        break
      case '--sampling':
        opts.sampling = parseSampling(requireFlagValue(argv, i, arg))
        i++
        break
      case '--json':
        asJson = true
        break
      case '--save-telemetry':
        opts.saveTelemetry = true
        break
      case '--preflight':
        preflightOnly = true
        break
      default:
        if (arg.startsWith('--'))
        {
          fail(`unknown flag: ${arg}`)
        }
        models.push(arg)
        break
    }
  }

  return { models, set, taskFilter, opts, asJson, preflightOnly }
}

// drop the per-rep log only once the report is out: console.log hides a failed
// write, & a full disk can cut one silently, which the newline's own write shows
async function printReport(text: string, partialPath: string): Promise<void>
{
  const error = await new Promise<Error | null | undefined>((settle) =>
  {
    process.stdout.on('error', settle)
    process.stdout.write(text)
    process.stdout.write('\n', settle)
  })
  if (error)
  {
    fail(
      `cannot print the report: ${toErrorMessage(error)}. Finished reps are in ${partialPath}`
    )
  }
  await rm(partialPath, { force: true }).catch(() => undefined)
}

async function main(): Promise<void>
{
  const argv = process.argv.slice(2)
  if (argv[0] === 'compare')
  {
    await compareMain(argv.slice(1))
    return
  }
  if (argv[0] === 'report')
  {
    await reportMain(argv.slice(1))
    return
  }
  const args = parseRunArgs(argv)
  const { models, opts, asJson, preflightOnly } = args
  if (preflightOnly)
  {
    if (models.length > 0)
    {
      fail('--preflight runs no model; drop the model name')
    }
    await preflightMain(resolveTasks(args))
    return
  }
  if (models.length === 0)
  {
    printUsageAndExit()
  }
  const repeated = models.find((model, i) => models.indexOf(model) !== i)
  if (repeated !== undefined)
  {
    fail(`${repeated} is listed twice`)
  }

  const tasks = resolveTasks(args)
  // stderr keeps --json stdout machine-parseable
  await requirePreflight(tasks, console.error)
  const partialPath = defaultPartialPath()
  const report = await runEval(models, tasks, opts, partialPath).catch(
    (err: unknown) => fail(toErrorMessage(err))
  )

  await printReport(
    asJson ? reportToJson(report) : formatReport(report),
    partialPath
  )

  // echo the cumulative lifetime eval store after a --save-telemetry run.
  // human-readable only - JSON mode keeps stdout machine-parseable
  if (opts.saveTelemetry && !asJson)
  {
    try
    {
      const lines = formatTelemetry(loadTelemetry(evalTelemetryPath()))
      console.log(['', 'Eval telemetry (lifetime):', ...lines].join('\n'))
    }
    catch (err)
    {
      console.error(
        `warning: could not read eval telemetry: ${toErrorMessage(err)}`
      )
    }
  }
}

void main()
