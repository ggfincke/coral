// tests/scripts/eval/report.ts
// renders an EvalReport as plain aligned text or pretty JSON

import { median } from './harness.js'
import { TASKS } from './tasks.js'
import type {
  EvalReport,
  ModelReport,
  PassScore,
  RoundSample,
  RunMetadata,
  RunOutcome,
  TaskResult,
  TaskSet,
} from './types.js'

// format a 0..1 rate as a right-padded percent string
function pct(rate: number): string
{
  return `${(rate * 100).toFixed(0)}%`
}

// a pass rate w/ its 95% range; pinned reps are not independent, so drop the range
export function formatScore(score: PassScore | null, pinned = false): string
{
  if (score === null) return 'n/a'
  if (pinned) return pct(score.rate)
  const range = `${(score.low * 100).toFixed(0)}-${pct(score.high)}`
  return `${pct(score.rate)} (${range})`
}

// only the hard set's score ranks models; a smoke score says Coral works
export const SCORE_LABELS: Record<TaskSet, string> = {
  smoke: 'smoke passes',
  hard: 'pass rate',
}

// ranges that overlap cannot tell two scores apart
export function scoreVerdict(
  before: PassScore | null,
  after: PassScore | null
): 'higher' | 'lower' | 'tie' | 'n/a'
{
  if (before === null || after === null) return 'n/a'
  if (after.low > before.high) return 'higher'
  return after.high < before.low ? 'lower' : 'tie'
}

// one line naming the Coral build a report measured
export function formatRevision({ coral }: RunMetadata): string
{
  const diff = coral.diff ? ` + changes ${coral.diff.slice(0, 8)}` : ''
  return `${coral.revision.slice(0, 10)}${diff}`
}

// format tokens/sec to one decimal
function tps(value: number): string
{
  return value.toFixed(1)
}

// sum the prompt-eval time of the chosen rounds; null when none reported one
function promptEvalMs(samples: RoundSample[]): number | null
{
  const durations = samples.flatMap((sample) =>
    sample.promptEvalDurationNs === null ? [] : [sample.promptEvalDurationNs]
  )
  if (durations.length === 0) return null
  return durations.reduce((sum, ns) => sum + ns, 0) / 1e6
}

// the first round of each turn after the first; a cross-turn prefix break
// makes these re-read the earlier turns
function followUpFirstRounds(run: RunOutcome): RoundSample[]
{
  const rounds = run.rounds ?? []
  return rounds.filter(
    (sample, index) =>
      (sample.turn ?? 1) > 1 && rounds[index - 1]?.turn !== sample.turn
  )
}

// median of one per-rep figure, skipping ungraded reps, which every figure
// leaves out, & reps that could not report it
function medianAcrossReps(
  task: TaskResult,
  figure: (run: RunOutcome) => number | null
): number | null
{
  const values = task.runs
    .filter((run) => run.outcome !== 'ungraded')
    .map(figure)
    .filter((value) => value !== null)
  return values.length === 0 ? null : median(values)
}

// median across reps of total prompt-eval time. prompt_eval_count is the full
// prompt even on a cache hit, so time is the only signal that tracks misses
export function taskPromptEvalMs(task: TaskResult): number | null
{
  return medianAcrossReps(task, (run) => promptEvalMs(run.rounds ?? []))
}

// median across reps of the prompt-eval time spent opening each later turn;
// null for single-turn tasks and reports that predate turn tracking
export function taskFollowUpPrefillMs(task: TaskResult): number | null
{
  return medianAcrossReps(task, (run) => promptEvalMs(followUpFirstRounds(run)))
}

// pad a string to width on the right (left-align)
function padRight(s: string, width: number): string
{
  return s.length >= width ? s : s + ' '.repeat(width - s.length)
}

// pad a string to width on the left (right-align)
function padLeft(s: string, width: number): string
{
  return s.length >= width ? s : ' '.repeat(width - s.length) + s
}

// format milliseconds as whole seconds
function secs(ms: number): string
{
  return `${(ms / 1000).toFixed(0)}s`
}

// format an optional millisecond figure as seconds w/ one decimal
function prefillSecs(ms: number | null): string
{
  return ms === null ? 'n/a' : `${(ms / 1000).toFixed(1)}s`
}

// one line per task: id, passes over scored reps, cleanliness, tok/s, wall,
// prompt-eval time, status, notes
function formatTaskLine(task: TaskResult, idWidth: number): string
{
  const { score } = task
  const status = score === null ? 'UNGRADED' : task.passed ? 'PASS' : 'FAIL'

  const cols = [
    `  ${padRight(task.taskId, idWidth)}`,
    padLeft(score ? `${score.passes}/${score.scored}` : 'n/a', 7),
    padLeft(pct(task.metrics.cleanlinessRate), 6),
    padLeft(tps(task.metrics.tokensPerSecond), 8),
    padLeft(secs(task.metrics.wallMs), 6),
    padLeft(prefillSecs(taskPromptEvalMs(task)), 7),
    padRight(status, 8),
  ]
  const followUp = taskFollowUpPrefillMs(task)
  const notes = [
    task.detail,
    followUp === null ? '' : `follow-up prefill ${prefillSecs(followUp)}`,
    task.stopped > 0 ? `${task.stopped} stopped` : '',
    task.ungraded > 0 ? `${task.ungraded} ungraded` : '',
  ].filter(Boolean)

  return `${cols.join('  ')}  ${notes.join('  ')}`
}

// per-model block: summary line then one line per task
function formatModelBlock(
  model: ModelReport,
  set: TaskSet,
  pinned: boolean
): string
{
  const idWidth = model.results.reduce(
    (max, t) => Math.max(max, t.taskId.length),
    0
  )

  const summary =
    `${model.model}  ` +
    `${SCORE_LABELS[set]} ${formatScore(model.score, pinned)}  ` +
    `cleanliness ${pct(model.meanCleanliness)}  ` +
    `tok/s ${tps(model.meanTokensPerSecond)}  ` +
    `first-round ${model.firstRoundPromptTokens.toFixed(0)} tok  ` +
    `window ${model.contextWindow ?? 'unknown'}`

  const lines = model.results.flatMap((task) => [
    formatTaskLine(task, idWidth),
    ...task.runs.flatMap((run, rep) =>
    {
      const multiTurn = run.rounds.some((sample) => (sample.turn ?? 1) > 1)
      return run.rounds.map((sample) =>
      {
        const duration = (ns: number | null) =>
          ns === null ? 'unavailable' : `${(ns / 1e6).toFixed(1)}ms`
        const turn = multiTurn ? `, turn ${sample.turn ?? 1}` : ''
        return `    rep ${rep + 1} round ${sample.round}${turn}: prompt ${sample.promptTokens}, decode ${sample.completionTokens}, context ~${sample.contextTokens}, prompt time ${duration(sample.promptEvalDurationNs)}, decode time ${duration(sample.evalDurationNs)}, reason ${sample.doneReason ?? 'unavailable'}`
      })
    }),
  ])

  return [summary, ...lines].join('\n')
}

// say how much an incomplete report is missing
function incompleteNote(report: EvalReport): string[]
{
  if (report.complete) return []
  const tasks = report.models.flatMap((model) => model.results)
  const reps = tasks.reduce((total, task) => total + task.reps, 0)
  const ungraded = tasks.reduce((total, task) => total + task.ungraded, 0)
  return [
    `INCOMPLETE: ${ungraded} of ${reps} runs could not be graded and are left out of the score`,
  ]
}

// tasks w/o a scored run for every rep. ungraded runs leave the score, so a model
// that lost its hard tasks that way would look better than one that ran them
export function missingRuns(
  { model, results }: ModelReport,
  { tasks, reps }: RunMetadata
): string[]
{
  return tasks.flatMap((id) =>
  {
    const task = results.find((result) => result.taskId === id)
    const scored = task?.score?.scored ?? 0
    return scored === reps
      ? []
      : [`${model} has ${scored} of ${reps} ${id} runs scored`]
  })
}

// why the models in one report cannot be ranked. they share every setting but
// the window, which Coral sizes per model
function rankingProblems({ models, metadata }: EvalReport): string[]
{
  const windows = models.map((model) => model.contextWindow)
  const listed = models.map(
    ({ model, contextWindow }) => `${model} ${contextWindow ?? 'unknown'}`
  )
  return [
    ...(metadata.sampling === 'pinned' ? ['sampling is pinned'] : []),
    ...models.flatMap((model) => missingRuns(model, metadata)),
    ...(windows.includes(null) || new Set(windows).size > 1
      ? [`context windows are not the same: ${listed.join(', ')}`]
      : []),
  ]
}

function rankingHeading({ set, tasks }: RunMetadata): string
{
  const full = TASKS.filter((task) => task.set === set).map((task) => task.id)
  const wholeSet =
    tasks.length === full.length && full.every((id) => tasks.includes(id))
  return wholeSet
    ? 'Ranking by pass rate'
    : `Ranking by pass rate (${tasks.join(', ')})`
}

// order models by pass rate & say which neighbours the runs cannot separate
function formatRanking(report: EvalReport): string[]
{
  if (report.models.length < 2) return []
  const problems = rankingProblems(report)
  if (problems.length > 0)
  {
    return ['', 'No ranking', ...problems.map((problem) => `  ${problem}`)]
  }
  const ranked = [...report.models].sort(
    (a, b) => b.score!.rate - a.score!.rate
  )
  return [
    '',
    rankingHeading(report.metadata),
    ...ranked.map((model, index) =>
    {
      const above = ranked[index - 1]
      const tie =
        above && scoreVerdict(above.score, model.score) === 'tie'
          ? `  tie with ${above.model}`
          : ''
      return `  ${model.model}  ${formatScore(model.score)}${tie}`
    }),
  ]
}

function formatMetadata(metadata: RunMetadata): string
{
  return [
    `Coral eval: ${formatRevision(metadata)}`,
    `${metadata.set} set`,
    `Ollama ${metadata.ollamaVersion} (${metadata.server})`,
    `reps ${metadata.reps}`,
    `think ${metadata.think}`,
    `sampling ${metadata.sampling}`,
  ].join(', ')
}

// human-readable report: header, a block per model, then their order
export function formatReport(report: EvalReport): string
{
  const { set, sampling } = report.metadata
  const pinned = sampling === 'pinned'
  return [
    formatMetadata(report.metadata),
    ...incompleteNote(report),
    '',
    ...interleave(
      report.models.map((model) => formatModelBlock(model, set, pinned))
    ),
    ...(set === 'hard' ? formatRanking(report) : []),
  ].join('\n')
}

// join model blocks w/ a blank line between them
function interleave(blocks: string[]): string[]
{
  const out: string[] = []

  blocks.forEach((block, i) =>
  {
    if (i > 0)
    {
      out.push('')
    }
    out.push(block)
  })

  return out
}

export function reportToJson(report: EvalReport): string
{
  return JSON.stringify(report, null, 2)
}
