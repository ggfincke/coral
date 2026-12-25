// tests/scripts/eval/harness.ts
// headless Agent driver, per-rep metric capture, & cross-rep/model aggregation

import { randomUUID } from 'node:crypto'
import { appendFile, mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  Agent,
  type AgentEvents,
  type TokenUsage,
} from '../../../src/agent/agent.js'
import type { AgentRunOutcome } from '../../../src/agent/contracts.js'
import { defaultToolPermissions } from '../../../src/config/permissions.js'
import { createInferenceClient } from '../../../src/providers/router.js'
import { allTools } from '../../../src/tools/registry.js'
import type { Tool } from '../../../src/tools/tool.js'
import {
  DEFAULT_OLLAMA_HOST,
  normalizeOllamaHost,
} from '../../../src/ollama/host.js'
import {
  makeReliabilityStats,
  type OllamaMessage,
  type ReliabilityStats,
} from '../../../src/types/inference.js'
import { coralHomePath } from '../../../src/utils/coral-home.js'
import { toErrorMessage } from '../../../src/utils/errors.js'
import { collectMetadata, redact } from './metadata.js'
import {
  addReliability,
  evalTelemetryPath,
  recordReliability,
} from '../../../src/telemetry/store.js'
import type {
  EvalOptions,
  EvalReport,
  EvalSettings,
  EvalTask,
  ModelReport,
  PassScore,
  RunMetrics,
  RunOutcome,
  RunVerdict,
  RoundSample,
  TaskResult,
  TaskSet,
} from './types.js'

const DEFAULT_MAX_ITERATIONS = 15
// a dead server fails at once; a healthy one may have to load a large model
const SERVER_PROBE_TIMEOUT_MS = 120_000

// a ranking needs reps that differ, which temperature 0 does not give
const SET_DEFAULTS = {
  smoke: { reps: 1, timeoutMs: 120_000, sampling: 'pinned' },
  hard: { reps: 10, timeoutMs: 600_000, sampling: 'model' },
} as const satisfies Record<TaskSet, Partial<EvalOptions>>

// no shell on hard tasks: this checkout holds their checks & reference fixes
const HARD_TOOLS = new Set([
  'read_file',
  'write_file',
  'edit_file',
  'grep',
  'glob',
  'list_files',
])

type EvalAgent = Pick<
  Agent,
  | 'dispose'
  | 'getLastRequestBudget'
  | 'getMessages'
  | 'getReliabilityStats'
  | 'run'
>

interface RunRepDependencies
{
  createAgent?: () => EvalAgent
}

interface StopResult
{
  reason: string
  // true for runtime/server errors; false for timeouts, caps, & doom loops
  failed: boolean
}

// what driving the agent produced, before any grading
interface AgentRun
{
  // why the run ended early; null when every turn completed
  stop: string | null
  failed: boolean
  messages: OllamaMessage[]
  contextWindow: number | null
  metrics: RunMetrics
  rounds: RoundSample[]
}

function evalToolsForSet(set: TaskSet): readonly Tool[]
{
  return set === 'hard'
    ? allTools.filter((tool) => HARD_TOOLS.has(tool.name))
    : allTools
}

function evalSettings(opts: EvalOptions, set: TaskSet): EvalSettings
{
  const defaults = SET_DEFAULTS[set]
  return {
    host: normalizeOllamaHost(opts.host ?? DEFAULT_OLLAMA_HOST),
    reps: opts.reps ?? defaults.reps,
    maxIterations: opts.maxIterations ?? DEFAULT_MAX_ITERATIONS,
    timeoutMs: opts.timeoutMs ?? defaults.timeoutMs,
    think: opts.think ?? true,
    sampling: opts.sampling ?? defaults.sampling,
  }
}

// count only tool-format compensations; other reliability flags stay separate
function countCompensations(stats: ReliabilityStats): number
{
  return (
    stats.repairedToolCalls +
    stats.nameRepairs +
    stats.stallNudges +
    stats.validationFailures +
    stats.editRepairs +
    stats.reprompts
  )
}

// measure tool activity that completed without a compensation
function computeCleanliness(
  toolCallsExecuted: number,
  compensations: number
): number
{
  const denom = toolCallsExecuted + compensations
  if (denom === 0) return 1
  return 1 - compensations / denom
}

// derive throughput from the last usage sample
function computeTokensPerSecond(usage: TokenUsage | undefined): number
{
  if (!usage || usage.totalEvalDurationNs <= 0) return 0
  return usage.totalCompletionTokens / (usage.totalEvalDurationNs / 1e9)
}

// read the agent's final answer from the last assistant message
function extractFinalText(
  messages: { role: string; content: string }[]
): string
{
  for (let i = messages.length - 1; i >= 0; i--)
  {
    const message = messages[i]
    if (message && message.role === 'assistant')
    {
      return message.content
    }
  }
  return ''
}

// map a settled turn's status to why it stopped; null only for completed.
// a status added later fails typecheck here & stops the rep at runtime
function stopForOutcome(outcome: AgentRunOutcome): StopResult | null
{
  switch (outcome.status)
  {
    case 'completed':
      return null
    case 'iteration_limit':
      return { reason: 'iteration limit reached', failed: false }
    case 'doom_loop_stopped':
      return { reason: 'doom loop stopped', failed: false }
    case 'stopped':
    case 'cancelled':
      return { reason: 'aborted', failed: false }
    case 'failed':
      return { reason: `run failed: ${outcome.error.message}`, failed: true }
    default:
    {
      const unknown: never = outcome
      return {
        reason: `unknown run status ${String((unknown as { status?: unknown }).status)}`,
        failed: false,
      }
    }
  }
}

// counters filled in by the agent's callbacks
interface RunTally
{
  toolCalls: number
  toolErrors: number
  turn: number
  rounds: RoundSample[]
  lastUsage?: TokenUsage
}

// collect only the callbacks needed for the eval metrics
function evalEvents(tally: RunTally, set: TaskSet): AgentEvents
{
  const ignore = () =>
  {}
  return {
    onToken: ignore,
    onToolCall: ignore,
    onDone: ignore,
    onError: ignore,
    onToolResult: (_name, _result, error) =>
    {
      tally.toolCalls++
      if (error !== undefined) tally.toolErrors++
    },
    // keep eval runs headless by approving gated tools, except a hard task's
    // call that leaves the workspace
    onToolApproval: async (_name, _args, _presentation, _callId, promoted) =>
      set === 'smoke' || promoted !== true,
    // stop a run when the agent reports a doom loop
    onDoomLoop: async () => false,
    onUsage: (usage) =>
    {
      tally.lastUsage = usage
      tally.rounds.push({
        round: tally.rounds.length + 1,
        turn: tally.turn,
        promptTokens: usage.promptTokens,
        completionTokens: usage.completionTokens,
        contextTokens: usage.contextTokens,
        promptEvalDurationNs: usage.promptEvalDurationNs ?? null,
        evalDurationNs: usage.evalDurationNs ?? null,
        doneReason: usage.doneReason ?? null,
      })
    },
  }
}

// send every turn to one agent, so a cross-turn prefix break shows up in the
// later turns' rounds. returns why the run stopped early, or null
async function runTurns(
  agent: EvalAgent,
  task: EvalTask,
  timeoutMs: number,
  tally: RunTally
): Promise<StopResult | null>
{
  const events = evalEvents(tally, task.set)
  // turn a timeout into the cancellation signal received by Agent.run
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  let stop: StopResult | null = null
  try
  {
    for (const prompt of [task.prompt, ...(task.followUps ?? [])])
    {
      stop = stopForOutcome(await agent.run(prompt, events, controller.signal))
      if (stop) break
      tally.turn++
    }
  }
  catch (err)
  {
    stop = { reason: `run failed: ${toErrorMessage(err)}`, failed: true }
  }
  finally
  {
    clearTimeout(timer)
  }
  // the timeout explains whatever status or error the abort surfaced as
  if (stop && controller.signal.aborted)
  {
    return {
      reason: `time limit reached (${timeoutMs / 1000}s)`,
      failed: false,
    }
  }
  return stop
}

// run the task's turns & read everything needed from the agent before disposal
async function driveAgent(
  agent: EvalAgent,
  task: EvalTask,
  timeoutMs: number
): Promise<AgentRun>
{
  const tally: RunTally = { toolCalls: 0, toolErrors: 0, turn: 1, rounds: [] }
  const startMs = Date.now()
  const stop = await runTurns(agent, task, timeoutMs, tally)
  const wallMs = Date.now() - startMs

  const reliability = agent.getReliabilityStats()
  const { toolCalls, toolErrors, rounds, lastUsage } = tally
  return {
    stop: stop?.reason ?? null,
    failed: stop?.failed ?? false,
    messages: agent.getMessages(),
    contextWindow: agent.getLastRequestBudget()?.contextWindow ?? null,
    rounds,
    metrics: {
      toolCallsExecuted: toolCalls,
      toolErrors,
      reliability,
      cleanlinessRate: computeCleanliness(
        toolCalls,
        countCompensations(reliability)
      ),
      promptTokens: lastUsage?.totalPromptTokens ?? 0,
      completionTokens: lastUsage?.totalCompletionTokens ?? 0,
      tokensPerSecond: computeTokensPerSecond(lastUsage),
      wallMs,
      firstRoundPromptTokens: rounds[0]?.promptTokens ?? 0,
    },
  }
}

// stand in for a rep whose setup broke before the agent ran
function emptyRun(): AgentRun
{
  return {
    stop: null,
    failed: false,
    messages: [],
    contextWindow: null,
    rounds: [],
    metrics: {
      toolCallsExecuted: 0,
      toolErrors: 0,
      reliability: makeReliabilityStats(),
      cleanlinessRate: 1,
      promptTokens: 0,
      completionTokens: 0,
      tokensPerSecond: 0,
      wallMs: 0,
      firstRoundPromptTokens: 0,
    },
  }
}

// send one tiny chat request after an error to tell a dead runner apart from a
// model-caused failure. another num_ctx or shift value would reload the model
async function probeChatServer(
  model: string,
  settings: EvalSettings,
  contextWindow: number | null
): Promise<boolean>
{
  const client = createInferenceClient(settings.host)
  const signal = AbortSignal.timeout(
    Math.min(settings.timeoutMs, SERVER_PROBE_TIMEOUT_MS)
  )
  try
  {
    for await (const chunk of client.chatStream(
      {
        model,
        messages: [{ role: 'user', content: 'ping' }],
        num_predict: 1,
        strictContext: true,
        ...(contextWindow ? { num_ctx: contextWindow } : {}),
      },
      signal
    ))
    {
      if (chunk.done) return true
    }
    return false
  }
  catch
  {
    return false
  }
}

async function removeScratchDir(dir: string): Promise<void>
{
  try
  {
    await rm(dir, { recursive: true, force: true })
  }
  catch (err)
  {
    console.error(`warning: could not remove ${dir}: ${toErrorMessage(err)}`)
  }
}

function createEvalAgent(
  model: string,
  dir: string,
  set: TaskSet,
  settings: EvalSettings,
  rep: number
): EvalAgent
{
  return new Agent(model, settings.host, dir, {
    tools: set === 'hard' ? evalToolsForSet(set) : undefined,
    maxIterations: settings.maxIterations,
    think: settings.think,
    // pinned reps should differ from an earlier run only by what changed
    sampling:
      settings.sampling === 'pinned'
        ? { seed: rep, temperature: 0 }
        : undefined,
    permissions: defaultToolPermissions(),
  })
}

// run one agent in an isolated scratch dir, dispose it, then grade its work
export async function runRep(
  model: string,
  task: EvalTask,
  opts: EvalOptions,
  dependencies: RunRepDependencies = {},
  rep = 0
): Promise<RunOutcome>
{
  const settings = evalSettings(opts, task.set)
  const dir = await mkdtemp(join(tmpdir(), 'coral-eval-'))
  let run: AgentRun | undefined
  const settle = (outcome: RunVerdict, detail: string): RunOutcome =>
  {
    const { metrics, rounds, contextWindow } = run ?? emptyRun()
    return {
      ...metrics,
      rounds,
      contextWindow,
      outcome,
      detail: redact(detail, settings.host),
    }
  }

  try
  {
    await task.setup(dir)
    const agent =
      dependencies.createAgent?.() ??
      createEvalAgent(model, dir, task.set, settings, rep)
    try
    {
      run = await driveAgent(agent, task, settings.timeoutMs)
    }
    finally
    {
      // grading starts only once the agent can no longer touch the workspace
      await agent.dispose()
    }
    if (run.stop)
    {
      // an injected agent has no server behind it to ask
      const serverDied =
        run.failed &&
        !dependencies.createAgent &&
        !(await probeChatServer(model, settings, run.contextWindow))
      return serverDied
        ? settle('ungraded', `server unusable after ${run.stop}`)
        : settle('stopped', run.stop)
    }

    const { messages } = run
    const finalText = extractFinalText(messages)
    const { passed, detail } = await task.grade({ dir, messages, finalText })
    return settle(passed ? 'passed' : 'failed', detail)
  }
  catch (err)
  {
    const stage = run ? 'grading' : 'setup'
    return settle('ungraded', `${stage} broke: ${toErrorMessage(err)}`)
  }
  finally
  {
    await removeScratchDir(dir)
  }
}

// return the arithmetic mean, or zero for an empty set
function mean(values: number[]): number
{
  if (values.length === 0) return 0
  return values.reduce((acc, value) => acc + value, 0) / values.length
}

// return the arithmetic sum, or zero for an empty set
function sum(values: number[]): number
{
  return values.reduce((acc, value) => acc + value, 0)
}

// sum raw reliability counters before persisting one model-level telemetry entry
export function sumReliability(runs: RunOutcome[]): ReliabilityStats
{
  return runs.reduce(
    (acc, run) => addReliability(acc, run.reliability),
    makeReliabilityStats()
  )
}

// average each reliability counter across runs
function meanReliability(runs: RunOutcome[]): ReliabilityStats
{
  if (runs.length === 0) return makeReliabilityStats()
  const n = runs.length
  const mean = makeReliabilityStats()
  for (const key of Object.keys(mean) as (keyof ReliabilityStats)[])
  {
    mean[key] = sum(runs.map((run) => run.reliability[key])) / n
  }
  return mean
}

// return the median, or zero for an empty set; even counts average the middle pair
export function median(values: number[]): number
{
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1
    ? sorted[mid]
    : (sorted[mid - 1] + sorted[mid]) / 2
}

// score passes w/ a 95% Wilson interval, which stays inside 0..1 & keeps a
// width at 0% and 100%; null when no run counts
export function passScore(passes: number, scored: number): PassScore | null
{
  if (scored === 0) return null
  const z = 1.96
  const rate = passes / scored
  const scale = 1 + z ** 2 / scored
  const center = (rate + z ** 2 / (2 * scored)) / scale
  const margin =
    (z / scale) *
    Math.sqrt((rate * (1 - rate)) / scored + z ** 2 / (4 * scored ** 2))
  return {
    passes,
    scored,
    rate,
    low: Math.max(0, center - margin),
    high: Math.min(1, center + margin),
  }
}

// aggregate a task's reps using a strict majority; ungraded reps say nothing
// about the model, so they leave every figure. counters and rates use the
// mean, time and token totals the median so one cold rep cannot swing the task
export function aggregateTask(taskId: string, runs: RunOutcome[]): TaskResult
{
  const scored = runs.filter((r) => r.outcome !== 'ungraded')
  const passes = scored.filter((r) => r.outcome === 'passed').length
  // prefer the first detail that explains a miss, else the first run's detail
  const firstMiss = runs.find((r) => r.outcome !== 'passed')
  const metrics: RunMetrics = {
    toolCallsExecuted: mean(scored.map((r) => r.toolCallsExecuted)),
    toolErrors: mean(scored.map((r) => r.toolErrors)),
    reliability: meanReliability(scored),
    cleanlinessRate: mean(scored.map((r) => r.cleanlinessRate)),
    promptTokens: median(scored.map((r) => r.promptTokens)),
    completionTokens: median(scored.map((r) => r.completionTokens)),
    tokensPerSecond: mean(scored.map((r) => r.tokensPerSecond)),
    wallMs: median(scored.map((r) => r.wallMs)),
    firstRoundPromptTokens: median(scored.map((r) => r.firstRoundPromptTokens)),
  }

  return {
    taskId,
    reps: runs.length,
    score: passScore(passes, scored.length),
    stopped: scored.filter((r) => r.outcome === 'stopped').length,
    ungraded: runs.length - scored.length,
    // ties fail because a passing result needs a strict majority
    passed: passes > scored.length / 2,
    detail: (firstMiss ?? runs[0])?.detail ?? '',
    metrics,
    runs,
  }
}

// the one window every rep used, or null when none did or they disagree
function sharedContextWindow(results: TaskResult[]): number | null
{
  const windows = new Set(
    results.flatMap((task) => task.runs.map((run) => run.contextWindow))
  )
  windows.delete(null)
  return windows.size === 1 ? [...windows][0]! : null
}

// aggregate per-task results into one model report
export function aggregateModel(
  model: string,
  digest: string,
  results: TaskResult[]
): ModelReport
{
  // weight the score by reps so each run contributes equally
  const passes = sum(results.map((r) => r.score?.passes ?? 0))
  const scored = sum(results.map((r) => r.score?.scored ?? 0))
  // a task w/ no scored rep has no metrics to average
  const measured = results.filter((r) => r.score !== null)

  return {
    model,
    digest,
    contextWindow: sharedContextWindow(results),
    results,
    score: passScore(passes, scored),
    ungraded: sum(results.map((r) => r.ungraded)),
    meanCleanliness: mean(measured.map((r) => r.metrics.cleanlinessRate)),
    meanTokensPerSecond: mean(measured.map((r) => r.metrics.tokensPerSecond)),
    firstRoundPromptTokens: median(
      measured.map((r) => r.metrics.firstRoundPromptTokens)
    ),
  }
}

// keep partial logs under CORAL_HOME so a machine freeze does not wipe /tmp
export function defaultPartialPath(): string
{
  const stamp = new Date().toISOString().replaceAll(':', '-')
  return coralHomePath(
    'eval-runs',
    `${stamp}-${randomUUID().slice(0, 8)}.jsonl`
  )
}

// start a JSONL log & return its append; the first failed write warns & ends it
async function openPartialLog(
  path: string,
  header: Record<string, unknown>
): Promise<(entry: Record<string, unknown>) => Promise<void>>
{
  let usable = true
  const append = async (entry: Record<string, unknown>): Promise<void> =>
  {
    if (!usable) return
    try
    {
      await appendFile(path, `${JSON.stringify(entry)}\n`, { mode: 0o600 })
    }
    catch (err)
    {
      usable = false
      console.error(
        `warning: could not write partial results to ${path}: ${toErrorMessage(err)}`
      )
    }
  }
  // a missing folder shows up as the first append's error
  await mkdir(dirname(path), { recursive: true, mode: 0o700 }).catch(
    () => undefined
  )
  await append(header)
  if (usable) console.error(`partial results: ${path}`)
  return append
}

function formatRepProgress(
  done: number,
  total: number,
  label: string,
  run: RunOutcome
): string
{
  const elapsed = `${(run.wallMs / 1000).toFixed(1)}s`
  const detail = run.detail ? ` - ${run.detail}` : ''
  return `[${done}/${total}] ${label}: ${run.outcome} (${elapsed})${detail}`
}

function saveModelTelemetry(model: string, runs: RunOutcome[]): void
{
  try
  {
    recordReliability(
      model,
      sumReliability(runs),
      new Date().toISOString(),
      evalTelemetryPath()
    )
  }
  catch (err)
  {
    console.error(
      `warning: could not save eval telemetry for ${model}: ${toErrorMessage(err)}`
    )
  }
}

// run one set's tasks in sequence so a local Ollama runner keeps the model warm.
// the caller removes the partial log once the report is out
export async function runEval(
  models: string[],
  tasks: EvalTask[],
  opts: EvalOptions,
  partialPath: string = defaultPartialPath()
): Promise<EvalReport>
{
  const set = tasks[0]!.set
  const settings = evalSettings(opts, set)
  const { metadata, digests } = await collectMetadata(
    models,
    tasks,
    settings,
    evalToolsForSet(set)
  )
  const appendPartial = await openPartialLog(partialPath, {
    type: 'start',
    metadata,
    digests,
  })

  const total = models.length * tasks.length * settings.reps
  let done = 0
  const modelReports: ModelReport[] = []

  for (const [index, model] of models.entries())
  {
    const taskResults: TaskResult[] = []
    const modelRuns: RunOutcome[] = []

    for (const task of tasks)
    {
      const runs: RunOutcome[] = []
      for (let rep = 0; rep < settings.reps; rep++)
      {
        const outcome = await runRep(model, task, opts, {}, rep)
        runs.push(outcome)
        done++
        await appendPartial({
          type: 'rep',
          model,
          taskId: task.id,
          rep,
          outcome,
        })
        const label = `${model} ${task.id} rep ${rep + 1}/${settings.reps}`
        console.error(formatRepProgress(done, total, label, outcome))
      }
      modelRuns.push(...runs)
      taskResults.push(aggregateTask(task.id, runs))
    }

    modelReports.push(aggregateModel(model, digests[index]!, taskResults))

    // persist one model-level entry outside interactive telemetry
    if (opts.saveTelemetry) saveModelTelemetry(model, modelRuns)

    // leave model eviction to Ollama's keep_alive policy
  }

  const complete = modelReports.every((report) => report.ungraded === 0)
  return { metadata, complete, models: modelReports }
}
