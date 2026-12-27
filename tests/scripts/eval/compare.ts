// tests/scripts/eval/compare.ts
// refuse unlike --json eval reports, or diff them per model and per task

import { isDeepStrictEqual } from 'node:util'
import {
  formatRevision,
  formatScore,
  hasEvidence,
  lacksCounts,
  lacksFirstRoundCount,
  missingRuns,
  SCORE_LABELS,
  scoreVerdict,
  taskCacheShare,
  taskEvidence,
  taskFollowUpPrefillMs,
  taskPromptEvalMs,
  type EvidenceTopic,
} from './report.js'
import type {
  EvalReport,
  ModelReport,
  PassScore,
  RunMetadata,
  TaskResult,
  TaskSet,
} from './types.js'

export interface CompareOptions
{
  // compare two models on one Coral build instead of two builds
  acrossModels: boolean
}

// typed as a full record, so a new metadata field has to be listed here
const METADATA_FIELDS: Record<keyof RunMetadata, true> = {
  coral: true,
  ollamaVersion: true,
  nodeVersion: true,
  server: true,
  hardware: true,
  set: true,
  taskSet: true,
  tasks: true,
  tools: true,
  reps: true,
  think: true,
  sampling: true,
  maxIterations: true,
  timeoutMs: true,
  userConfig: true,
}

type ModelPair = readonly [before: ModelReport, after: ModelReport]

function difference(label: string, before: unknown, after: unknown): string[]
{
  return isDeepStrictEqual(before, after)
    ? []
    : [
        `${label} differs: ${JSON.stringify(before)} vs ${JSON.stringify(after)}`,
      ]
}

// what makes one report unusable on its own. a saved file can lack a field that
// the type promises, & two entries for one model leave no single result
function reportProblems(
  label: string,
  { metadata, models }: EvalReport
): string[]
{
  const names = models.map(({ model }) => model)
  const repeated = new Set(names.filter((name, i) => names.indexOf(name) !== i))
  return [
    ...(Object.keys(METADATA_FIELDS) as (keyof RunMetadata)[])
      .filter((field) => metadata[field] === undefined)
      .map((field) => `the ${label} report does not record ${field}`),
    ...models
      .filter(
        ({ digest, results }) =>
          typeof digest !== 'string' || !Array.isArray(results)
      )
      .map(
        ({ model }) =>
          `the ${label} report has no digest or results for ${model}`
      ),
    ...[...repeated].map(
      (model) => `the ${label} report lists ${model} more than once`
    ),
  ]
}

function coverageProblems(
  label: string,
  { metadata, models }: EvalReport
): string[]
{
  return models
    .flatMap((model) => missingRuns(model, metadata))
    .map((missing) => `the ${label} report is incomplete: ${missing}`)
}

// match models by name, or the single model in each report across models
function pairModels(
  before: EvalReport,
  after: EvalReport,
  { acrossModels }: CompareOptions
): ModelPair[]
{
  if (acrossModels) return [[before.models[0]!, after.models[0]!]]
  return before.models.flatMap((model) =>
  {
    const match = after.models.find((other) => other.model === model.model)
    return match ? [[model, match] as const] : []
  })
}

function modelProblems(
  [before, after]: ModelPair,
  { acrossModels }: CompareOptions
): string[]
{
  const problems = acrossModels
    ? []
    : difference(`${before.model} digest`, before.digest, after.digest)
  const windows = [before.contextWindow, after.contextWindow]
  if (windows.some((window) => typeof window !== 'number'))
  {
    problems.push(
      'context window is unknown: a run sent no request or its reps used different windows'
    )
  }
  else if (windows[0] !== windows[1])
  {
    problems.push(
      `context window differs: ${windows.join(' vs ')}; cap both runs with CORAL_NUM_CTX=${Math.min(...(windows as number[]))}`
    )
  }
  return problems
}

// list every reason two reports cannot be compared; empty means they can. each
// metadata field counts unless it is named here, so a new one is never missed
export function comparisonProblems(
  before: EvalReport,
  after: EvalReport,
  options: CompareOptions
): string[]
{
  const unusable = [
    ...reportProblems('first', before),
    ...reportProblems('second', after),
  ]
  if (unusable.length > 0) return unusable

  const recorded = { ...before.metadata, ...after.metadata }
  const problems = [
    ...coverageProblems('first', before),
    ...coverageProblems('second', after),
    ...(Object.keys(recorded) as (keyof RunMetadata)[])
      .filter((key) => key !== 'coral' || options.acrossModels)
      .flatMap((key) =>
        difference(key, before.metadata[key], after.metadata[key])
      ),
  ]
  if (before.metadata.hardware === null || after.metadata.hardware === null)
  {
    problems.push(
      'hardware is unknown for a remote server; run the eval on the machine that serves the model'
    )
  }
  const names = [before, after].map((report) =>
    report.models.map((model) => model.model).sort()
  )
  if (options.acrossModels && names.some((models) => models.length !== 1))
  {
    return [...problems, '--models needs exactly one model in each report']
  }
  if (!options.acrossModels)
  {
    problems.push(...difference('model list', names[0], names[1]))
  }
  return [
    ...problems,
    ...pairModels(before, after, options).flatMap((pair) =>
      modelProblems(pair, options)
    ),
  ]
}

// the task-level numbers worth tracking between runs; wall and prompt tokens
// catch prompt-size regressions that pass rate alone hides
interface TaskFigures
{
  score: PassScore | null
  cleanliness: number
  wallMs: number
  // both are null when the server left out a count they add up
  promptTokens: number | null
  firstRoundPromptTokens: number | null
  // null unless every round reported its cached tokens
  cacheShare: number | null
  // tracks cache misses even w/o cached counts; null when rounds carry no
  // durations
  promptEvalMs: number | null
  // null for single-turn tasks
  followUpPrefillMs: number | null
}

function taskFigures(task: TaskResult): TaskFigures
{
  return {
    score: task.score,
    cleanliness: task.metrics.cleanlinessRate,
    wallMs: task.metrics.wallMs,
    promptTokens: lacksCounts([task], 'missingPromptTokens')
      ? null
      : task.metrics.promptTokens,
    firstRoundPromptTokens: lacksFirstRoundCount([task])
      ? null
      : task.metrics.firstRoundPromptTokens,
    cacheShare: taskCacheShare(task),
    promptEvalMs: taskPromptEvalMs(task),
    followUpPrefillMs: taskFollowUpPrefillMs(task),
  }
}

// delta for a figure either report may lack
function deltaOptional(
  before: number | null,
  after: number | null,
  unit: string
): string
{
  return before === null || after === null
    ? 'n/a'
    : deltaNum(before, after, unit)
}

// signed delta w/ a unit; rates print as percentage points
function deltaPct(before: number, after: number): string
{
  const points = (after - before) * 100
  const sign = points > 0 ? '+' : ''
  return `${sign}${points.toFixed(0)}pp`
}

// delta for a cached share, which needs full round coverage on both sides
function deltaShare(
  before: number | null | undefined,
  after: number | null | undefined
): string
{
  return typeof before === 'number' && typeof after === 'number'
    ? deltaPct(before, after)
    : 'n/a'
}

function deltaNum(before: number, after: number, unit: string): string
{
  const diff = after - before
  const sign = diff > 0 ? '+' : ''
  const relative =
    before === 0 ? '' : ` (${sign}${((diff / before) * 100).toFixed(0)}%)`
  return `${sign}${Math.round(diff)}${unit}${relative}`
}

function padRight(s: string, width: number): string
{
  return s.length >= width ? s : s + ' '.repeat(width - s.length)
}

// both pass rates w/ their ranges, & whether the runs can tell them apart
function formatScoreChange(
  before: PassScore | null,
  after: PassScore | null,
  pinned: boolean
): string
{
  const verdict = pinned ? 'n/a' : scoreVerdict(before, after)
  return `${formatScore(before, pinned)} -> ${formatScore(after, pinned)} ${verdict}`
}

// each topic once when both sides match, else before -> after
function formatEvidenceChange(before: TaskResult, after: TaskResult): string[]
{
  if (!hasEvidence(before) && !hasEvidence(after))
  {
    return ['    run evidence unavailable']
  }
  const a = taskEvidence(before)
  const b = taskEvidence(after)
  return (Object.keys(a) as EvidenceTopic[]).map((topic) =>
    a[topic] === b[topic]
      ? `    ${topic}: ${a[topic]}`
      : `    ${topic}: ${a[topic]} -> ${b[topic]}`
  )
}

// figures then evidence for each task; refused reports aside, both sides ran
// the same tasks
function formatModelComparison(
  [before, after]: ModelPair,
  set: TaskSet,
  pinned: boolean
): string[]
{
  const afterTasks = new Map(after.results.map((t) => [t.taskId, t]))
  const idWidth = Math.max(...before.results.map((t) => t.taskId.length))
  const name =
    before.model === after.model
      ? before.model
      : `${before.model} -> ${after.model}`
  const lacksDecode = lacksCounts(
    [...before.results, ...after.results],
    'missingCompletionTokens'
  )

  const lines = [
    `${name}  ` +
      `${SCORE_LABELS[set]} ${formatScoreChange(before.score, after.score, pinned)}  ` +
      `cleanliness ${deltaPct(before.meanCleanliness, after.meanCleanliness)}  ` +
      `tok/s ${lacksDecode ? 'n/a' : deltaNum(before.meanTokensPerSecond, after.meanTokensPerSecond, '')}  ` +
      `cache-share ${deltaShare(before.meanCacheShare, after.meanCacheShare)}`,
  ]

  for (const task of before.results)
  {
    const afterTask = afterTasks.get(task.taskId)!
    const a = taskFigures(task)
    const b = taskFigures(afterTask)
    lines.push(
      `  ${padRight(task.taskId, idWidth)}  ` +
        `pass ${formatScoreChange(a.score, b.score, pinned)}  ` +
        `clean ${deltaPct(a.cleanliness, b.cleanliness)}  ` +
        `wall ${deltaNum(a.wallMs, b.wallMs, 'ms')}  ` +
        `prompt ${deltaOptional(a.promptTokens, b.promptTokens, ' tok')}  ` +
        `first-round ${deltaOptional(a.firstRoundPromptTokens, b.firstRoundPromptTokens, ' tok')}  ` +
        `prompt-time ${deltaOptional(a.promptEvalMs, b.promptEvalMs, 'ms')}  ` +
        `follow-up prefill ${deltaOptional(a.followUpPrefillMs, b.followUpPrefillMs, 'ms')}  ` +
        `cache-share ${deltaShare(a.cacheShare, b.cacheShare)}`,
      ...formatEvidenceChange(task, afterTask)
    )
  }

  return lines
}

// render deltas (after minus before) for reports comparisonProblems accepts
export function formatComparison(
  before: EvalReport,
  after: EvalReport,
  options: CompareOptions
): string
{
  const pinned = before.metadata.sampling === 'pinned'
  const body = pairModels(before, after, options).flatMap((pair, i) => [
    ...(i > 0 ? [''] : []),
    ...formatModelComparison(pair, before.metadata.set, pinned),
  ])

  return [
    'Coral eval compare (after minus before)',
    `before: ${formatRevision(before.metadata)}`,
    `after:  ${formatRevision(after.metadata)}`,
    '',
    ...body,
  ].join('\n')
}
