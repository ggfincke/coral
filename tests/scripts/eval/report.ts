// tests/scripts/eval/report.ts
// renders an EvalReport as plain aligned text or pretty JSON

import { median, passScore } from './harness.js'
import { TASKS } from './tasks.js'
import type {
  EvalReport,
  ModelReport,
  PassScore,
  RoundSample,
  RunMetadata,
  RunOutcome,
  RunVerdict,
  TaskResult,
  TaskSet,
} from './types.js'

// a report read back from disk. reports from before run metadata have none, &
// the first ones w/ metadata do not name their set
export type SavedReport = Omit<EvalReport, 'metadata'> & {
  metadata?: Omit<RunMetadata, 'set'> & { set?: TaskSet }
}

// per-run & per-task verdicts written before outcomes & scores replaced them
type SavedRun = Partial<RunOutcome> & {
  passed?: boolean
  aborted?: boolean
  errored?: boolean
}
type SavedTask = Omit<TaskResult, 'runs'> & {
  passes?: number
  runs?: SavedRun[]
}

function savedVerdict({ passed, aborted, errored }: SavedRun): RunVerdict
{
  if (passed) return 'passed'
  return aborted || errored ? 'stopped' : 'failed'
}

function upgradeTask(task: SavedTask): TaskResult
{
  const runs = (task.runs ?? []).map((run) => ({
    ...run,
    rounds: run.rounds ?? [],
    outcome: run.outcome ?? savedVerdict(run),
  })) as RunOutcome[]
  return {
    ...task,
    runs,
    score:
      task.passes === undefined
        ? (task.score ?? null)
        : passScore(task.passes, task.reps),
    stopped:
      task.stopped ?? runs.filter((run) => run.outcome === 'stopped').length,
    ungraded: task.ungraded ?? 0,
  }
}

// fill in what an older report lacks so it renders; compare never uses this
export function upgradeSavedReport(report: SavedReport): SavedReport
{
  const models = report.models.map((model) =>
  {
    const results = model.results.map(upgradeTask)
    const total = (key: 'passes' | 'scored') =>
      results.reduce((sum, task) => sum + (task.score?.[key] ?? 0), 0)
    return {
      ...model,
      results,
      score: model.score ?? passScore(total('passes'), total('scored')),
    }
  })
  return { ...report, models, complete: report.complete ?? true }
}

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
export function formatRevision({ coral }: Pick<RunMetadata, 'coral'>): string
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

// ungraded reps say nothing about the model, so every figure leaves them out
function gradedRuns(task: TaskResult): RunOutcome[]
{
  return task.runs.filter((run) => run.outcome !== 'ungraded')
}

function gradedRounds(task: TaskResult): RoundSample[]
{
  return gradedRuns(task).flatMap((run) => run.rounds ?? [])
}

// median of one per-rep figure, skipping reps that could not report it
function medianAcrossReps(
  task: TaskResult,
  figure: (run: RunOutcome) => number | null
): number | null
{
  const values = gradedRuns(task)
    .map(figure)
    .filter((value) => value !== null)
  return values.length === 0 ? null : median(values)
}

// median across reps of total prompt-eval time. prompt_eval_count is the full
// prompt even on a cache hit, so time tracks misses w/o any cached counts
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

// a count the server left out was summed as 0, so totals built on it are wrong
export function lacksCounts(
  tasks: TaskResult[],
  field: 'missingPromptTokens' | 'missingCompletionTokens'
): boolean
{
  return tasks.some((task) => gradedRounds(task).some((round) => round[field]))
}

export function lacksFirstRoundCount(tasks: TaskResult[]): boolean
{
  return tasks.some((task) =>
    gradedRuns(task).some((run) => run.rounds?.[0]?.missingPromptTokens)
  )
}

interface CacheUse
{
  cachedTokens: number
  promptTokens: number
  // rounds that reported both counts, out of all of them
  covered: number
  rounds: number
}

// add up rounds rather than the run totals, which include summary requests
function cacheUse(task: TaskResult): CacheUse
{
  const rounds = gradedRounds(task)
  const use = {
    cachedTokens: 0,
    promptTokens: 0,
    covered: 0,
    rounds: rounds.length,
  }
  for (const round of rounds)
  {
    if (typeof round.cachedPromptTokens !== 'number') continue
    if (round.missingPromptTokens) continue
    use.cachedTokens += round.cachedPromptTokens
    use.promptTokens += round.promptTokens
    use.covered++
  }
  return use
}

// mean of the reps' cached shares; null unless every round reported its counts
export function taskCacheShare(task: TaskResult): number | null
{
  return task.metrics.cacheShare ?? null
}

function describeCache(task: TaskResult): string
{
  const { cachedTokens, promptTokens, covered, rounds } = cacheUse(task)
  if (covered === 0) return 'unavailable'
  const share = taskCacheShare(task)
  if (share !== null)
  {
    return `mean ${pct(share)} (${cachedTokens} of ${promptTokens} prompt tok, ${rounds} rounds)`
  }
  const idle = gradedRuns(task).filter((run) => run.rounds.length === 0).length
  return (
    `share unavailable, ${cachedTokens} tok cached on ${covered}/${rounds} rounds` +
    (idle > 0 ? `, ${idle} reps w/o a round` : '')
  )
}

const REQUEST_REASONS: Record<
  NonNullable<RoundSample['requestReason']>,
  string
> = {
  answer_only: 'reply-limit retry',
  continuation: 'continuation',
  window_replan: 'window replan',
  overflow_retry: 'overflow retry',
}

// count each value in first-seen order, such as `high 10, false 2`
function tally(values: unknown[]): string
{
  const counts = new Map<string, number>()
  for (const value of values.map(String))
  {
    counts.set(value, (counts.get(value) ?? 0) + 1)
  }
  return counts.size === 0
    ? 'none'
    : [...counts].map(([value, count]) => `${value} ${count}`).join(', ')
}

// keep a figure that was never recorded apart from one that is zero
function withCoverage(
  text: string,
  known: number,
  total: number,
  unit: string
): string
{
  if (known === 0) return 'unavailable'
  return known === total ? text : `${text} (partial, ${known}/${total} ${unit})`
}

// a round w/ none of these fields predates them, so a missing request reason
// there does not mean an ordinary request
function recordsRequest(round: RoundSample): boolean
{
  return [
    round.requestedThinking,
    round.promptScale,
    round.requestReason,
    round.cachedPromptTokens,
  ].some((value) => value !== undefined)
}

function describeThinking(rounds: RoundSample[]): string
{
  const requested = rounds.flatMap(({ requestedThinking }) =>
    requestedThinking === undefined ? [] : [requestedThinking]
  )
  const omitted = rounds.filter((round) => round.thinkingOmitted).length
  const text = withCoverage(
    tally(requested),
    requested.length,
    rounds.length,
    'rounds'
  )
  return `requested ${text}; omitted on ${withCoverage(
    `${omitted}`,
    rounds.filter(recordsRequest).length,
    rounds.length,
    'rounds'
  )}`
}

function describeScale(rounds: RoundSample[]): string
{
  const scales = rounds.flatMap(({ promptScale }) =>
    promptScale === undefined ? [] : [promptScale]
  )
  const low = Math.min(...scales).toFixed(2)
  const high = Math.max(...scales).toFixed(2)
  return withCoverage(
    low === high ? low : `${low}-${high}`,
    scales.length,
    rounds.length,
    'rounds'
  )
}

function describeRetries(rounds: RoundSample[]): string
{
  const reasons = rounds.flatMap(({ requestReason }) =>
    requestReason ? [REQUEST_REASONS[requestReason] ?? requestReason] : []
  )
  return withCoverage(
    tally(reasons),
    rounds.filter(recordsRequest).length,
    rounds.length,
    'rounds'
  )
}

// starts, changes, & stops do not pair up: pruning changes history w/o a start
// or a stop, & one operation can make several changes
function describeCompaction(runs: RunOutcome[]): string
{
  const known = runs.flatMap(({ compaction }) => compaction ?? [])
  const starts = known.reduce((sum, { starts }) => sum + starts, 0)
  const changes = known.flatMap(({ changes }) => changes.map((c) => c.type))
  const stops = known.flatMap(({ stops }) => stops.map((s) => s.status))
  return withCoverage(
    `starts ${starts}; changes ${tally(changes)}; stops ${tally(stops)}`,
    known.length,
    runs.length,
    'reps'
  )
}

function describeStops(runs: RunOutcome[]): string
{
  const known = runs.filter((run) => run.stopKind !== undefined)
  return withCoverage(
    tally(known.flatMap(({ stopKind }) => stopKind ?? [])),
    known.length,
    runs.length,
    'reps'
  )
}

export type EvidenceTopic =
  'cache' | 'thinking' | 'scale' | 'retries' | 'compaction' | 'stopped by'

// what a task's requests did, totalled over its graded reps, as short text.
// stop kinds cover every rep, since a dead server leaves its rep ungraded
export function taskEvidence(task: TaskResult): Record<EvidenceTopic, string>
{
  const rounds = gradedRounds(task)
  return {
    cache: describeCache(task),
    thinking: describeThinking(rounds),
    scale: describeScale(rounds),
    retries: describeRetries(rounds),
    compaction: describeCompaction(gradedRuns(task)),
    'stopped by': describeStops(task.runs),
  }
}

// true when any rep recorded evidence; older reports have none to show
export function hasEvidence(task: TaskResult): boolean
{
  return task.runs.some(
    (run) =>
      run.compaction !== undefined ||
      run.stopKind !== undefined ||
      (run.rounds ?? []).some(recordsRequest)
  )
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
    padLeft(
      lacksCounts([task], 'missingCompletionTokens')
        ? 'n/a'
        : tps(task.metrics.tokensPerSecond),
      8
    ),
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

function formatEvidence(task: TaskResult): string[]
{
  if (!hasEvidence(task)) return ['    run evidence unavailable']
  return Object.entries(taskEvidence(task)).map(
    ([topic, text]) => `    ${topic}: ${text}`
  )
}

function formatRound(
  sample: RoundSample,
  rep: number,
  multiTurn: boolean
): string
{
  const duration = (ns: number | null) =>
    ns === null ? 'unavailable' : `${(ns / 1e6).toFixed(1)}ms`
  const count = (tokens: number, missing?: boolean) =>
    missing ? 'unavailable' : `${tokens}`
  const { cachedPromptTokens, requestedThinking, promptScale, requestReason } =
    sample
  const turn = multiTurn ? `, turn ${sample.turn ?? 1}` : ''
  return [
    `    rep ${rep} round ${sample.round}${turn}: prompt ${count(sample.promptTokens, sample.missingPromptTokens)}`,
    `decode ${count(sample.completionTokens, sample.missingCompletionTokens)}`,
    `context ~${sample.contextTokens}`,
    `prompt time ${duration(sample.promptEvalDurationNs)}`,
    `decode time ${duration(sample.evalDurationNs)}`,
    `reason ${sample.doneReason ?? 'unavailable'}`,
    ...(cachedPromptTokens === undefined
      ? []
      : [`cached ${cachedPromptTokens ?? 'unavailable'}`]),
    ...(requestedThinking === undefined ? [] : [`think ${requestedThinking}`]),
    ...(sample.thinkingOmitted ? ['thinking omitted'] : []),
    ...(promptScale === undefined ? [] : [`scale ${promptScale.toFixed(2)}`]),
    ...(requestReason ? [REQUEST_REASONS[requestReason] ?? requestReason] : []),
  ].join(', ')
}

// per-model block: summary line, then each task w/ its evidence & rounds
function formatModelBlock(
  model: ModelReport,
  set: TaskSet | undefined,
  pinned: boolean
): string
{
  const idWidth = model.results.reduce(
    (max, t) => Math.max(max, t.taskId.length),
    0
  )
  const lacksDecode = lacksCounts(model.results, 'missingCompletionTokens')
  // the first saved reports did not record this figure
  const recorded = model.firstRoundPromptTokens as number | undefined
  const firstRound =
    recorded === undefined || lacksFirstRoundCount(model.results)
      ? 'n/a'
      : `${recorded.toFixed(0)} tok`
  const cache = model.meanCacheShare

  const summary =
    `${model.model}  ` +
    `${set ? SCORE_LABELS[set] : 'pass rate'} ${formatScore(model.score, pinned)}  ` +
    `cleanliness ${pct(model.meanCleanliness)}  ` +
    `tok/s ${lacksDecode ? 'n/a' : tps(model.meanTokensPerSecond)}  ` +
    `first-round ${firstRound}  ` +
    `cache ${typeof cache === 'number' ? pct(cache) : 'n/a'}  ` +
    `window ${model.contextWindow ?? 'unknown'}`

  const lines = model.results.flatMap((task) => [
    formatTaskLine(task, idWidth),
    ...formatEvidence(task),
    ...task.runs.flatMap((run, rep) =>
    {
      const multiTurn = run.rounds.some((sample) => (sample.turn ?? 1) > 1)
      return run.rounds.map((sample) => formatRound(sample, rep + 1, multiTurn))
    }),
  ])

  return [summary, ...lines].join('\n')
}

// say how much an incomplete report is missing
function incompleteNote(report: SavedReport): string[]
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

function formatMetadata(metadata: SavedReport['metadata']): string
{
  if (!metadata) return 'Coral eval: run metadata unavailable'
  return [
    `Coral eval: ${formatRevision(metadata)}`,
    ...(metadata.set ? [`${metadata.set} set`] : []),
    `Ollama ${metadata.ollamaVersion} (${metadata.server})`,
    `reps ${metadata.reps}`,
    `think ${metadata.think}`,
    `sampling ${metadata.sampling}`,
  ].join(', ')
}

// human-readable report: header, a block per model, then their order
export function formatReport(report: SavedReport): string
{
  const { metadata } = report
  const set = metadata?.set
  // unknown sampling cannot promise independent reps, so it gets no range
  const pinned = metadata?.sampling !== 'model'
  return [
    formatMetadata(metadata),
    ...incompleteNote(report),
    '',
    ...interleave(
      report.models.map((model) => formatModelBlock(model, set, pinned))
    ),
    ...(metadata && set === 'hard'
      ? formatRanking({ ...report, metadata: { ...metadata, set } })
      : []),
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
