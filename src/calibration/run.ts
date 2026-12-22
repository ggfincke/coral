// src/calibration/run.ts
// check that a model can be measured, then load it at each window & record it

import { randomBytes } from 'node:crypto'
import { setTimeout as wait } from 'node:timers/promises'
import { usefulLocalContextWindow } from '../agent/request/budget.js'
import {
  ACCURACY_WORKLOAD_VERSION,
  CALIBRATION_RECORD_VERSION,
  isFilledTrial,
  selectCalibratedWindows,
  trialMeetsProfile,
  type CalibratedWindows,
  type CalibrationAccuracy,
  type CalibrationConditions,
  type CalibrationRecord,
  type CalibrationScore,
  type CalibrationTrial,
  type ContextProfile,
} from '../config/calibration.js'
import {
  resolveKvCacheType,
  resolvePinnedContextWindow,
} from '../config/context.js'
import {
  resolveMachineIdentity,
  type MemoryBudget,
} from '../config/memory-budget.js'
import type { OllamaClient, RunningModel } from '../ollama/client.js'
import { isLoopbackOllamaHost, normalizeOllamaHost } from '../ollama/host.js'
import {
  modelLookupKey,
  normalizedArtifactDigest,
} from '../ollama/model-name.js'
import { readOllamaVersion } from '../ollama/server-version.js'
import { PromptOverflowError, type Model } from '../types/inference.js'
import { toErrorMessage } from '../utils/errors.js'
import {
  CalibrationStop,
  MemoryFloorError,
  settledFree,
  watchMemory,
  type MemoryMeter,
  type WatchedRequest,
} from './machine.js'
import {
  confirmedWindows,
  judgeAccuracy,
  MIN_FREE_RAM_SHARE,
  MIN_MEASURED_WINDOW,
  nextConfirm,
  nextSearch,
  promptLimit,
  windowGrid,
  type WindowPlan,
} from './policy.js'
import {
  isCorrect,
  longDocument,
  questionsFor,
  shortDocument,
  type Question,
} from './workload.js'

const MAX_ANSWER_TOKENS = 64
// long documents came out up to 1.8% denser than the short one they are first
// sized from, which is enough to pass the edge of a 1M window
const FIRST_FILL_SHARE = 0.98
// share of the input limit a confirm has to read fresh, & a floor on the
// server's token counts that keeps the generated document finite
const MIN_FILL_SHARE = 0.97
const MIN_TOKENS_PER_CHAR = 0.05
// a question reused the document when the server says so, or when it read the
// prompt in a small part of the time the first read took
const MIN_CACHED_SHARE = 0.5
const MAX_REUSED_TIME_SHARE = 0.25
// phrases Ollama's own IsOutOfMemoryMessage looks for
const OUT_OF_MEMORY =
  /out ?of ?memory|insufficient memory|not enough memory|allocation failed|(?:failed|unable) to allocate|(?:cuda|hip)malloc failed/i
const UNLOAD_POLL_MS = 250
const UNLOAD_TIMEOUT_MS = 60_000

export type CalibrationClient = Pick<
  OllamaClient,
  'chatStream' | 'evictModel' | 'listModels' | 'listRunning' | 'showModel'
>

export interface CalibrationDeps
{
  client: CalibrationClient
  meter: MemoryMeter
  signal: AbortSignal
}

// everything decided before a model is loaded
export interface CalibrationSetup extends CalibrationConditions
{
  // exact installed tag
  model: string
  digest: string
  server: string
  nativeContext: number
  // window Coral pins for this model today
  currentWindow: number
  plan: WindowPlan
}

export type CalibrationProgress =
  | {
      type: 'trial started'
      kind: CalibrationTrial['kind']
      window: number
      // confirm only
      promptTokens?: number
      // an earlier confirm, the only honest basis for a duration
      basis?: CalibrationTrial
    }
  | { type: 'trial finished'; trial: CalibrationTrial }
  // the prompt missed its size, so the window is loaded & filled again
  | { type: 'refilling'; window: number }
  | { type: 'questions answered'; score: CalibrationScore }
  | { type: 'accuracy skipped'; reason: string }

export type CalibrationResult =
  | {
      status: 'measured'
      windows: CalibratedWindows
      record: CalibrationRecord
    }
  | { status: 'no fit'; trials: CalibrationTrial[] }

interface Reply
{
  text: string
  promptTokens: number
  // unset on servers that do not report them
  cachedTokens?: number
  promptNs?: number
}

// what this run last asked the server to load
interface LoadedWindow
{
  window: number
  // a request of ours went to an empty server, so a matching runner is ours
  sent: boolean
  // that runner as the server last reported it
  runner?: RunningModel
  document: string
  // the document was made to fill the window, & a confirm accepted it
  long: boolean
  filled: boolean
  // reply that read the document into the cache, & its question
  first?: { question: Question; reply: Reply }
}

// === Checks before loading anything ===

// refuse a setup whose numbers would be wrong or would disturb someone else
export async function prepareCalibration(
  deps: CalibrationDeps,
  host: string,
  pickModel: (installed: readonly Model[]) => string,
  memory: MemoryBudget
): Promise<CalibrationSetup>
{
  const { client, meter, signal } = deps
  if (!isLoopbackOllamaHost(host))
    throw new CalibrationStop(
      `${host} is another machine. Run coral calibrate on the machine that runs Ollama.`
    )
  if (memory.kind !== 'discrete' && process.platform !== 'darwin')
    throw new CalibrationStop(
      'Calibration needs an NVIDIA GPU that nvidia-smi can read, or a Mac.'
    )
  await meter.checkPower()
  await meter.readFree()

  const models = await client.listModels(signal)
  const model = pickModel(models)
  const key = modelLookupKey(model)
  const installed = models.find(({ name }) => modelLookupKey(name) === key)
  if (!installed)
    throw new CalibrationStop(
      `${model} is not installed. Run: ollama pull ${model}`
    )
  if (installed.remote_host)
    throw new CalibrationStop(`${model} is hosted, so it uses no local memory.`)
  const digest = normalizedArtifactDigest(installed.digest)
  if (!digest)
    throw new CalibrationStop(`Ollama reports no digest for ${model}.`)
  const running = await client.listRunning(signal)
  if (running.length > 0)
    throw new CalibrationStop(
      `Ollama already has ${describe(running)} loaded. Run ollama stop on it, then try again.`
    )

  const info = await client.showModel(installed.name, signal)
  const resolved = await resolvePinnedContextWindow(
    {
      model: installed.name,
      cwd: process.cwd(),
      host,
      memory,
      showModel: async () => info,
      listModels: async () => models,
    },
    signal
  )
  const windows = windowGrid(resolved?.nativeContext ?? 0)
  if (!resolved || windows.length === 0)
    throw new CalibrationStop(
      `${model} has no window of ${MIN_MEASURED_WINDOW} tokens or more to measure.`
    )
  return {
    model: installed.name,
    digest,
    server: normalizeOllamaHost(host),
    nativeContext: resolved.nativeContext,
    currentWindow: Math.min(
      resolved.contextWindow,
      usefulLocalContextWindow(resolved.maxPromptTokens)
    ),
    machine: await resolveMachineIdentity(memory),
    kvCacheType: resolveKvCacheType(),
    ollamaVersion: await readOllamaVersion(host, signal),
    runner: info.runner,
    plan: {
      windows,
      memoryKind: memory.kind,
      memoryBytes: memory.totalBytes,
      // an unnamed runner on a Mac may be MLX
      allocatesAtLoad: info.runner
        ? info.runner !== 'mlx'
        : memory.kind === 'discrete',
      // ceilings the user set today must not hide what the hardware can do
      firstConfirm:
        windows.findLast((window) => window <= resolved.memoryCap) ??
        windows[0]!,
    },
  }
}

// === Measuring ===

/**
 * One calibration of one model.
 *
 * Owns only a runner that one of its own requests loaded into an empty server.
 * The server is checked right before and after every request, and nothing else
 * is ever unloaded.
 */
export class CalibrationRun
{
  private readonly runId = randomBytes(6).toString('hex')
  private readonly trials: CalibrationTrial[] = []
  private readonly scores: CalibrationScore[] = []
  // answers to each round's questions w/ a short prompt
  private readonly control: (boolean[] | undefined)[] = []
  // every short question after the first was served from the cache
  private reusesPrompt = false
  private loaded?: LoadedWindow
  // free memory before the first load
  private firstFree?: number
  private documents = 0
  // from the last full prompt, or the short one until there is one
  private density?: { tokensPerChar: number; full: boolean }

  constructor(
    private readonly setup: CalibrationSetup,
    private readonly deps: CalibrationDeps,
    private readonly onProgress: (event: CalibrationProgress) => void
  )
  {}

  async run(): Promise<CalibrationResult>
  {
    const { plan } = this.setup
    let next = nextSearch(plan, this.trials)
    while (next !== undefined)
    {
      const trial = await this.measure('search', next)
      // the first load that fits already holds the short document
      if (this.trials.length === 1 && this.fits(trial)) await this.askControl(0)
      next = nextSearch(plan, this.trials)
    }

    await this.confirm('aggressive')
    const aggressive = confirmedWindows(plan, this.trials).at(-1)
    if (aggressive === undefined)
      return { status: 'no fit', trials: this.trials }
    // ask now, while the prompt that filled this window is still cached
    const verdict = await this.judge(aggressive)
    await this.confirm('default')
    await this.confirm('safe')
    return this.result(
      verdict === 'lost' ? await this.stepDown(aggressive) : undefined
    )
  }

  // unload what this run loaded, on the way out of a finished or stopped run.
  // anything else the server holds by now belongs to someone else
  async release(): Promise<void>
  {
    if (!this.loaded?.sent) return
    const signal = AbortSignal.timeout(UNLOAD_TIMEOUT_MS)
    if (this.owns(await this.deps.client.listRunning(signal)))
      await this.unload(signal)
  }

  private result(capWindow: number | undefined): CalibrationResult
  {
    const { model, digest, server, plan, ...rest } = this.setup
    const windows = selectCalibratedWindows(
      this.trials,
      plan.memoryKind,
      capWindow
    )
    if (!windows) return { status: 'no fit', trials: this.trials }
    const accuracy: CalibrationAccuracy | undefined = this.scores.some(
      (score) => score.kind === 'window'
    )
      ? {
          workloadVersion: ACCURACY_WORKLOAD_VERSION,
          scores: this.scores,
          capWindow,
        }
      : undefined
    return {
      status: 'measured',
      windows,
      record: {
        version: CALIBRATION_RECORD_VERSION,
        digest,
        server,
        model,
        machine: rest.machine,
        kvCacheType: rest.kvCacheType,
        ollamaVersion: rest.ollamaVersion,
        runner: rest.runner,
        measuredAt: new Date().toISOString(),
        trials: this.trials,
        accuracy,
      },
    }
  }

  private async confirm(profile: ContextProfile): Promise<void>
  {
    const { plan } = this.setup
    let next = nextConfirm(plan, this.trials, profile)
    while (next !== undefined)
    {
      await this.measure('confirm', next)
      next = nextConfirm(plan, this.trials, profile)
    }
  }

  private fits(trial: CalibrationTrial): boolean
  {
    return trialMeetsProfile(trial, this.setup.plan.memoryKind, 'aggressive')
  }

  // record one trial. a prompt that missed its size is filled once more first,
  // since it says nothing about the window
  private async measure(
    kind: CalibrationTrial['kind'],
    window: number
  ): Promise<CalibrationTrial>
  {
    let trial = await this.tryWindow(kind, window)
    if (kind === 'confirm' && trial.ok && this.fillProblem())
    {
      this.onProgress({ type: 'refilling', window })
      trial = await this.tryWindow(kind, window)
      const problem = trial.ok ? this.fillProblem() : undefined
      if (problem) throw new CalibrationStop(problem)
    }
    this.loaded!.filled = kind === 'confirm' && trial.ok
    this.trials.push(trial)
    this.onProgress({ type: 'trial finished', trial })
    return trial
  }

  // one fresh load & one request, w/ memory sampled from before the load
  private async tryWindow(
    kind: CalibrationTrial['kind'],
    window: number
  ): Promise<CalibrationTrial>
  {
    const { meter, signal } = this.deps
    const { memoryBytes } = this.setup.plan
    await this.unload(signal)
    await meter.checkPower()
    const baseline = await settledFree(
      meter,
      signal,
      memoryBytes,
      this.firstFree
    )
    this.firstFree ??= baseline
    this.onProgress({
      type: 'trial started',
      kind,
      window,
      ...(kind === 'confirm' && {
        promptTokens: promptLimit(window),
        basis: this.nearestConfirm(window),
      }),
    })
    const started = performance.now()
    this.loaded = {
      window,
      sent: false,
      document: '',
      long: false,
      filled: false,
    }
    const { value, error, lowestFree } =
      kind === 'confirm' ? await this.fillWindow() : await this.readShort(0)
    const { runner } = this.loaded
    // rounded, since a Mac reports whole percents & 0.95 - 0.6 is not 0.35
    const share = (baseline - lowestFree) / memoryBytes
    return {
      window,
      kind,
      promptTokens: value?.promptTokens ?? 0,
      lowestFreeBytes: lowestFree,
      modelShare: Math.min(Math.max(Math.round(share * 1e4) / 1e4, 0), 1),
      fullyOnGpu:
        runner !== undefined &&
        runner.sizeBytes > 0 &&
        runner.gpuBytes >= runner.sizeBytes,
      ok: !error,
      ...(error && { failure: error.message }),
      seconds: Math.round((performance.now() - started) / 100) / 10,
      at: new Date().toISOString(),
    }
  }

  // why the prompt that was just read does not count as a full one
  private fillProblem(): string | undefined
  {
    const { window, first } = this.loaded!
    const { promptTokens, cachedTokens = 0 } = first!.reply
    const limit = promptLimit(window)
    if (promptTokens - cachedTokens >= limit * MIN_FILL_SHARE) return undefined
    return cachedTokens > 0
      ? `Ollama took ${cachedTokens} of ${promptTokens} prompt tokens from its cache at a ${window} window, so the load was not fresh.`
      : `The prompt reached only ${promptTokens} of ${limit} tokens at a ${window} window.`
  }

  // the finished confirm closest in size, to scale a duration from
  private nearestConfirm(window: number): CalibrationTrial | undefined
  {
    return this.trials
      .filter(isFilledTrial)
      .sort(
        (left, right) =>
          Math.abs(left.window - window) - Math.abs(right.window - window)
      )[0]
  }

  // a prompt at the Agent's input limit, sized from the server's own counts
  private async fillWindow(): Promise<WatchedRequest<Reply>>
  {
    const limit = promptLimit(this.loaded!.window)
    const { tokensPerChar, full } = this.density!
    const chars = (full ? limit : limit * FIRST_FILL_SHARE) / tokensPerChar
    this.loaded!.long = true
    const fill = (size: number) =>
      this.read(
        longDocument(this.documentId(), Math.floor(size)),
        questionsFor(0)[0]!
      )
    try
    {
      return await fill(chars)
    }
    catch (error)
    {
      // a refusal names the real size, so one correction is enough
      const refusal = error instanceof CalibrationStop ? error.cause : undefined
      if (!(refusal instanceof PromptOverflowError)) throw error
      return fill((chars * limit) / refusal.promptTokens)
    }
  }

  private readShort(round: number): Promise<WatchedRequest<Reply>>
  {
    this.loaded!.long = false
    return this.read(
      shortDocument(this.documentId(), round),
      questionsFor(round)[0]!
    )
  }

  // read a new document into the cache w/ its first question
  private async read(
    document: string,
    question: Question
  ): Promise<WatchedRequest<Reply>>
  {
    const loaded = this.loaded!
    loaded.document = document
    loaded.filled = false
    loaded.first = undefined
    const watched = await this.ask(question)
    if (watched.value) loaded.first = { question, reply: watched.value }
    return watched
  }

  // new first bytes every time, so nothing is served from an older prompt
  private documentId(): string
  {
    return `${this.runId}-${++this.documents}`
  }

  // === Accuracy ===

  // ask about modules across the whole prompt, & the same about a short one
  private async judge(window: number): Promise<'kept' | 'lost' | 'unknown'>
  {
    if (!this.control[0]) return 'unknown'
    if (!this.reusesPrompt)
      return this.skipAccuracy(
        'Ollama reads the whole prompt for each question'
      )
    if (this.loaded?.window !== window || !this.loaded.filled)
    {
      const trial = await this.measure('confirm', window)
      if (!trial.ok) return 'unknown'
    }
    const long: boolean[] = []
    let verdict: ReturnType<typeof judgeAccuracy> = 'ask more'
    for (let round = 0; verdict === 'ask more'; round++)
    {
      const answers = await this.askRound(round)
      // the control replaces the cached prompt, so it always goes second
      if (answers && !this.control[round])
      {
        const { error } = await this.readShort(round)
        if (!error) await this.askControl(round)
      }
      if (!answers || !this.control[round]) return 'unknown'
      long.push(...answers)
      verdict = judgeAccuracy(
        long,
        this.control.flatMap((round) => round ?? [])
      )
    }
    this.addScore('window', window, long)
    return verdict
  }

  // the largest smaller window that keeps its answers. a window is never called
  // good w/o asking, so the run stops when none can be shown to be
  private async stepDown(from: number): Promise<number>
  {
    let window = await this.confirmedBelow(from)
    while (window !== undefined)
    {
      const verdict = await this.judge(window)
      if (verdict === 'kept') return window
      if (verdict === 'unknown')
        throw new CalibrationStop(
          `Answers got worse at ${from} tokens and could not be checked at ${window}.`
        )
      window = await this.confirmedBelow(window)
    }
    throw new CalibrationStop(
      `Answers got worse with a full prompt at every window down to ${this.setup.plan.windows[0]} tokens.`
    )
  }

  // next smaller window that fits, measured now when none is confirmed yet
  private async confirmedBelow(limit: number): Promise<number | undefined>
  {
    const { plan } = this.setup
    const confirmed = confirmedWindows(plan, this.trials).findLast(
      (window) => window < limit
    )
    if (confirmed !== undefined) return confirmed
    const tried = new Set(
      this.trials
        .filter((trial) => trial.kind === 'confirm')
        .map((trial) => trial.window)
    )
    for (const window of plan.windows.toReversed())
    {
      if (window >= limit || tried.has(window)) continue
      if (this.fits(await this.measure('confirm', window))) return window
    }
    return undefined
  }

  // the short document of this round is loaded & its first question answered
  private async askControl(round: number): Promise<void>
  {
    const answers = await this.askRound(round)
    this.control[round] = answers
    if (answers) this.addScore('control', this.loaded!.window, answers)
  }

  // one round against the loaded document, or undefined when memory ran out or
  // every question would read a full window again
  private async askRound(round: number): Promise<boolean[] | undefined>
  {
    const { filled, first } = this.loaded!
    const answers: boolean[] = []
    let reused = true
    for (const question of questionsFor(round))
    {
      let reply = first!.question === question ? first!.reply : undefined
      if (!reply)
      {
        const { value, error } = await this.ask(question)
        if (!value)
        {
          this.skipAccuracy(toErrorMessage(error))
          return undefined
        }
        reply = value
        reused &&= isReused(value, first!.reply)
      }
      if (filled && !reused)
      {
        this.skipAccuracy('Ollama read the whole prompt again')
        return undefined
      }
      answers.push(isCorrect(question, reply.text))
    }
    if (!filled) this.reusesPrompt = reused
    return answers
  }

  private skipAccuracy(reason: string): 'unknown'
  {
    this.onProgress({ type: 'accuracy skipped', reason })
    return 'unknown'
  }

  private addScore(
    kind: CalibrationScore['kind'],
    window: number,
    answers: readonly boolean[]
  ): void
  {
    const score: CalibrationScore = {
      kind,
      window,
      correct: answers.filter(Boolean).length,
      total: answers.length,
    }
    this.scores.push(score)
    this.onProgress({ type: 'questions answered', score })
  }

  // === Server ===

  // ask one question after the loaded document & keep watching memory. only
  // running out of memory comes back as an error, anything else ends the run
  private async ask(question: Question): Promise<WatchedRequest<Reply>>
  {
    const { meter, signal } = this.deps
    const { memoryKind, memoryBytes } = this.setup.plan
    const loaded = this.loaded!
    const content = `${loaded.document}Question: ${question.text}`
    const floor =
      memoryKind === 'unified' ? MIN_FREE_RAM_SHARE * memoryBytes : 0
    const watched = await watchMemory(meter, floor, signal, (guarded) =>
      this.send(content, guarded)
    )
    loaded.runner = await this.checkServer(!watched.error)
    if (watched.error && !isMemoryMiss(watched.error))
    {
      throw new CalibrationStop(
        `The request at a ${loaded.window} window failed: ${watched.error.message}`,
        { cause: watched.error }
      )
    }
    if (watched.value) this.sizeFrom(watched.value, content.length)
    return watched
  }

  // the last look at the server happens here, since settling can take long
  // enough for another client to load something
  private async send(content: string, signal: AbortSignal): Promise<Reply>
  {
    const { client } = this.deps
    const loaded = this.loaded!
    const running = await client.listRunning(signal)
    if (running.length > 0 || loaded.runner) this.requireOurs(running)
    signal.throwIfAborted()
    loaded.sent = true
    const reply: Reply = { text: '', promptTokens: 0 }
    for await (const chunk of client.chatStream(
      {
        model: this.setup.model,
        messages: [{ role: 'user', content }],
        think: false,
        num_ctx: loaded.window,
        num_predict: MAX_ANSWER_TOKENS,
        strictContext: true,
        temperature: 0,
      },
      signal
    ))
    {
      reply.text += chunk.message.content
      reply.promptTokens = chunk.prompt_eval_count ?? reply.promptTokens
      reply.cachedTokens = chunk.cached_prompt_count ?? reply.cachedTokens
      reply.promptNs = chunk.prompt_eval_duration ?? reply.promptNs
    }
    return reply
  }

  // full prompts are sized from this ratio, so a missing count must not pass
  private sizeFrom(reply: Reply, chars: number): void
  {
    const tokensPerChar = reply.promptTokens / chars
    if (!(tokensPerChar >= MIN_TOKENS_PER_CHAR && tokensPerChar < Infinity))
      throw new CalibrationStop(
        `Ollama reported ${reply.promptTokens} prompt tokens for ${chars} characters, so no prompt can be sized.`
      )
    const full = this.loaded!.long
    if (full || !this.density?.full) this.density = { tokensPerChar, full }
  }

  // the server must hold our runner & nothing else. after a failed request it
  // may also be empty
  private async checkServer(
    expectLoaded: boolean
  ): Promise<RunningModel | undefined>
  {
    const running = await this.deps.client.listRunning(this.deps.signal)
    if (running.length === 0 && !expectLoaded) return undefined
    this.requireOurs(running)
    return running[0]
  }

  private requireOurs(running: readonly RunningModel[]): void
  {
    if (this.owns(running)) return
    throw new CalibrationStop(
      running.length === 0
        ? 'Ollama unloaded the model during the run. Something else may be using it.'
        : `Something else is using Ollama: it now has ${describe(running)} loaded.`
    )
  }

  private owns(running: readonly RunningModel[]): boolean
  {
    const { model, digest } = this.setup
    return (
      this.loaded?.sent === true &&
      running.length === 1 &&
      running[0]!.digest === digest &&
      running[0]!.contextLength === this.loaded.window &&
      modelLookupKey(running[0]!.name) === modelLookupKey(model)
    )
  }

  // unload our runner & wait until it is gone, or throw & leave it alone when
  // the server holds something this run did not load
  private async unload(signal: AbortSignal): Promise<void>
  {
    const { client } = this.deps
    let running = await client.listRunning(signal)
    if (this.owns(running))
    {
      await client.evictModel(this.setup.model)
      const deadline = Date.now() + UNLOAD_TIMEOUT_MS
      while (this.owns((running = await client.listRunning(signal))))
      {
        if (Date.now() > deadline)
          throw new CalibrationStop('Ollama did not unload the model.')
        await wait(UNLOAD_POLL_MS, undefined, { signal })
      }
    }
    if (running.length > 0)
      throw new CalibrationStop(
        `Something else is using Ollama: it now has ${describe(running)} loaded.`
      )
    this.loaded = undefined
  }
}

function describe(running: readonly RunningModel[]): string
{
  return running
    .map(({ name, contextLength }) => `${name} (${contextLength} tokens)`)
    .join(' and ')
}

// only these say the window itself is too large
function isMemoryMiss(error: Error): boolean
{
  return error instanceof MemoryFloorError || OUT_OF_MEMORY.test(error.message)
}

// evidence that a question did not read the document again
function isReused(reply: Reply, first: Reply): boolean
{
  if ((reply.cachedTokens ?? 0) >= reply.promptTokens * MIN_CACHED_SHARE)
    return true
  return (
    reply.promptNs !== undefined &&
    first.promptNs !== undefined &&
    reply.promptNs < first.promptNs * MAX_REUSED_TIME_SHARE
  )
}
