// tests/scripts/eval/types.ts
// shared type contract for the model eval harness

import type {
  CompactionResult,
  CompactionStop,
} from '../../../src/agent/state/compaction.js'
import type { ToolsConfig } from '../../../src/config/tools.js'
import type {
  OllamaMessage,
  ReliabilityStats,
  ThinkingMode,
} from '../../../src/types/inference.js'

// smoke tasks check that the agent works at all; hard tasks rank models. a run
// covers one set, so an easy pass never lifts a ranking
export type TaskSet = 'smoke' | 'hard'

// one benchmark case: seed a scratch dir, run the agent, then grade the result
export interface EvalTask
{
  id: string
  set: TaskSet
  description: string
  prompt: string
  // later user turns sent to the same agent once the previous turn settles
  followUps?: string[]
  // seed the scratch dir before the agent runs
  setup(dir: string): Promise<void>
  // throws only when the check itself broke, which leaves the run ungraded
  grade(ctx: GradeContext): Promise<GradeResult>
  // turn the seeded dir into a passing one; preflight uses it to test the
  // grader, so a task graded on the agent's answer has none
  applyReference?(dir: string): Promise<void>
}

// inputs a grader inspects: the scratch dir & the agent's transcript
export interface GradeContext
{
  dir: string
  messages: OllamaMessage[]
  finalText: string
}

export interface GradeResult
{
  passed: boolean
  detail: string
}

// per-run measurements captured around a single agent run
export interface RunMetrics
{
  // mean per-rep share for a task, absent from older reports
  cacheShare?: number | null
  // onToolResult callbacks fired during the run
  toolCallsExecuted: number
  // onToolResult callbacks whose error arg is defined
  toolErrors: number
  // agent.getReliabilityStats() captured AFTER run() resolves
  reliability: ReliabilityStats
  // (toolCallsExecuted + compensations === 0) ? 1 : 1 - compensations / (toolCallsExecuted + compensations)
  cleanlinessRate: number
  // last onUsage totalPromptTokens
  promptTokens: number
  // last onUsage totalCompletionTokens
  completionTokens: number
  // last onUsage: totalEvalDurationNs > 0 ? totalCompletionTokens / (totalEvalDurationNs / 1e9) : 0
  tokensPerSecond: number
  // wall time measured around run()
  wallMs: number
  // first round's prompt tokens: the system prompt plus task prompt cost
  firstRoundPromptTokens: number
}

// why a follow-up request ran within one turn
export type EvalRequestReason =
  'answer_only' | 'continuation' | 'window_replan' | 'overflow_retry'

// compaction lifecycle callbacks captured independently during one rep
export interface RunCompaction
{
  starts: number
  changes: CompactionResult[]
  stops: CompactionStop[]
}

// stopped: the run ended before the agent finished, so its work has no verdict
// (time limit, iteration limit, doom loop, or a one-off error); scores as a miss.
// ungraded: setup, the grader, the sandbox, or the model server broke
export type RunVerdict = 'passed' | 'failed' | 'stopped' | 'ungraded'

// a single rep: metrics plus how it ended
export interface RunOutcome extends RunMetrics
{
  rounds: RoundSample[]
  outcome: RunVerdict
  detail: string
  // window the Agent planned its last request for; null when it sent none
  contextWindow: number | null
  // structured reason the rep ended early; null when it completed normally
  stopKind?: string | null
  // compaction events observed during the rep; absent in older reports
  compaction?: RunCompaction
}

export interface RoundSample
{
  // counts across every turn of the rep
  round: number
  // 1-based user turn this round served; absent in reports that predate it
  turn?: number
  promptTokens: number
  completionTokens: number
  contextTokens: number
  promptEvalDurationNs: number | null
  evalDurationNs: number | null
  doneReason: string | null
  // thinking control requested on this round; absent in older reports
  requestedThinking?: ThinkingMode
  // scale used to plan this request before its counts recalibrated the next one
  promptScale?: number
  // why this follow-up request ran; absent on ordinary rounds & older reports
  requestReason?: EvalRequestReason
  // true when Ollama rejected the think field and omitted it
  thinkingOmitted?: boolean
  // prompt tokens served from cache; null when the backend omitted it
  cachedPromptTokens?: number | null
  // true when the backend omitted prompt or completion token counts
  missingPromptTokens?: boolean
  missingCompletionTokens?: boolean
}

// passes over the runs that count, w/ a 95% interval on the rate
export interface PassScore
{
  passes: number
  // passed, failed, and stopped runs
  scored: number
  rate: number
  low: number
  high: number
}

// one task aggregated across reps; metrics leave out ungraded reps
export interface TaskResult
{
  taskId: string
  reps: number
  // null when every rep is ungraded
  score: PassScore | null
  stopped: number
  ungraded: number
  passed: boolean
  detail: string
  metrics: RunMetrics
  runs: RunOutcome[]
}

export interface ModelReport
{
  model: string
  // Ollama manifest digest, or 'hosted' for a hosted model
  digest: string
  // null when no run sent a request or the reps disagree
  contextWindow: number | null
  results: TaskResult[]
  score: PassScore | null
  ungraded: number
  meanCleanliness: number
  meanCacheShare?: number | null
  meanTokensPerSecond: number
  // median across tasks of each task's median first-round prompt tokens
  firstRoundPromptTokens: number
}

// options w/ every default filled in
export type EvalSettings = Required<Omit<EvalOptions, 'saveTelemetry'>>

export interface Hardware
{
  // chip name on a Mac
  cpu: string
  // name & memory of each NVIDIA GPU
  gpus: string[]
  memoryGiB: number
}

// everything besides the model that decides whether two reports compare.
// never holds a user name, a hostname, or a home path
export interface RunMetadata
{
  // diff hashes the uncommitted changes; null for a clean checkout
  coral: { revision: string; diff: string | null }
  ollamaVersion: string
  nodeVersion: string
  server: 'local' | 'remote'
  // null for a remote server, whose hardware Coral cannot see
  hardware: Hardware | null
  set: TaskSet
  // hash of the set's task, fixture, and grader sources
  taskSet: string
  tasks: string[]
  // tools offered under this set & host; code_intel only reaches tasks whose
  // workspace holds a JS or TS project
  tools: string[]
  reps: number
  think: ThinkingMode
  sampling: 'pinned' | 'model'
  maxIterations: number
  timeoutMs: number
  // user settings that change what every eval agent is given
  userConfig: { maxPromptTokens: number | null; tools: ToolsConfig }
}

export interface EvalReport
{
  metadata: RunMetadata
  // false when any run is ungraded
  complete: boolean
  models: ModelReport[]
}

export interface EvalOptions
{
  host?: string
  reps?: number
  maxIterations?: number
  timeoutMs?: number
  think?: ThinkingMode
  // pinned (smoke default) sends temperature 0 and seed = rep index so reps
  // differ only by what changed; model (hard default) keeps Ollama's sampling
  sampling?: 'pinned' | 'model'
  // append each model's summed run reliability under ~/.coral/eval-telemetry.d
  saveTelemetry?: boolean
}
