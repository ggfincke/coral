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
import { PromptOverflowError } from '../types/inference.js'
import {
  CalibrationStop,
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
  // unset on servers that do not report it
  cachedTokens?: number
}

interface Answer extends WatchedRequest<Reply>
{
  // our runner as the server reported it afterwards
  running?: RunningModel
}

// === Checks before loading anything ===

// refuse a setup whose numbers would be wrong or would disturb someone else
export async function prepareCalibration(
  deps: CalibrationDeps,
  host: string,
  model: string,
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
 * Owns the runner it loads: every request checks that the server still holds
 * that model at that window, and only a matching runner is ever unloaded.
 */
export class CalibrationRun
{
  private readonly runId = randomBytes(6).toString('hex')
  private readonly trials: CalibrationTrial[] = []
  private readonly scores: CalibrationScore[] = []
  // answers to each round's questions w/ a short prompt
  private readonly control: (boolean[] | undefined)[] = []
  private loaded?: { window: number; document: string; filled: boolean }
  // free memory before the last load
  private baseline = 0
  private documents = 0
  private tokensPerChar = 0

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
      // the first model load that fits is the cheapest place to ask
      if (
        !this.control[0] &&
        trialMeetsProfile(trial, plan.memoryKind, 'aggressive')
      )
        await this.askControl(0)
      next = nextSearch(plan, this.trials)
    }

    await this.confirm('aggressive')
    const aggressive = confirmedWindows(plan, this.trials).at(-1)
    if (aggressive === undefined)
      return { status: 'no fit', trials: this.trials }
    // ask now, while the prompt that filled this window is still cached
    let verdict = await this.judge(aggressive)
    await this.confirm('default')
    await this.confirm('safe')

    let capWindow: number | undefined
    const smaller = confirmedWindows(plan, this.trials).filter(
      (window) => window < aggressive
    )
    while (verdict === 'lost' && smaller.length > 0)
    {
      capWindow = smaller.pop()!
      verdict = await this.judge(capWindow)
    }
    return this.result(capWindow)
  }

  // unload what this run loaded, on the way out of a finished or stopped run.
  // anything else the server holds by now belongs to someone else
  async release(): Promise<void>
  {
    if (!this.loaded) return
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

  // one fresh load & one request, w/ memory sampled from before the load
  private async measure(
    kind: CalibrationTrial['kind'],
    window: number
  ): Promise<CalibrationTrial>
  {
    const { meter, signal } = this.deps
    const { memoryBytes } = this.setup.plan
    await this.unload(signal)
    await meter.checkPower()
    const baseline = await settledFree(meter, signal, this.baseline)
    this.baseline = baseline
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
    this.loaded = { window, document: '', filled: false }
    const watched =
      kind === 'confirm' ? await this.fillWindow() : await this.askShort()
    const { running } = watched
    const promptTokens = Math.min(watched.value?.promptTokens ?? 0, window)
    // rounded, since a Mac reports whole percents & 0.95 - 0.6 is not 0.35
    const share = (baseline - watched.lowestFree) / memoryBytes
    const trial: CalibrationTrial = {
      window,
      kind,
      promptTokens,
      lowestFreeBytes: watched.lowestFree,
      modelShare: Math.min(Math.max(Math.round(share * 1e4) / 1e4, 0), 1),
      fullyOnGpu:
        running !== undefined &&
        running.sizeBytes > 0 &&
        running.gpuBytes >= running.sizeBytes,
      ok: !watched.error,
      ...(watched.error && { failure: watched.error.message }),
      seconds: Math.round((performance.now() - started) / 100) / 10,
      at: new Date().toISOString(),
    }
    if (kind === 'confirm' && trial.ok && !isFilledTrial(trial))
    {
      trial.ok = false
      trial.failure = `the prompt filled only ${Math.floor((promptTokens / window) * 100)}% of the window`
    }
    this.loaded.filled = kind === 'confirm' && trial.ok
    this.trials.push(trial)
    this.onProgress({ type: 'trial finished', trial })
    return trial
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
  private async fillWindow(): Promise<Answer>
  {
    const loaded = this.loaded!
    const limit = promptLimit(loaded.window)
    const fill = (chars: number) =>
    {
      loaded.document = longDocument(this.documentId(), Math.floor(chars))
      return this.ask(questionsFor(0)[0]!)
    }
    const chars = limit / this.tokensPerChar
    const first = await fill(chars)
    // a refusal names the real size, so one correction is enough
    return first.error instanceof PromptOverflowError
      ? fill((chars * limit) / first.error.promptTokens)
      : first
  }

  private askShort(): Promise<Answer>
  {
    this.loaded!.document = shortDocument(this.documentId(), 0)
    return this.ask(questionsFor(0)[0]!)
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
    if (this.loaded?.window !== window || !this.loaded.filled)
    {
      await this.unload(this.deps.signal)
      this.loaded = { window, document: '', filled: false }
      const { error } = await this.fillWindow()
      if (error) return this.skipAccuracy(error.message)
      this.loaded.filled = true
    }
    const long: boolean[] = []
    let verdict: ReturnType<typeof judgeAccuracy> = 'ask more'
    for (let round = 0; verdict === 'ask more'; round++)
    {
      const answers = await this.askRound(round)
      // the control replaces the cached prompt, so it always goes second
      if (answers && !this.control[round]) await this.askControl(round)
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

  private async askControl(round: number): Promise<void>
  {
    const loaded = this.loaded!
    loaded.document = shortDocument(this.documentId(), round)
    loaded.filled = false
    const answers = await this.askRound(round)
    this.control[round] = answers
    if (answers) this.addScore('control', loaded.window, answers)
  }

  // one round against the prompt that is loaded, or undefined when the rest of
  // the questions would not say anything
  private async askRound(round: number): Promise<boolean[] | undefined>
  {
    const answers: boolean[] = []
    for (const question of questionsFor(round))
    {
      const { value, error } = await this.ask(question)
      if (!value)
      {
        this.skipAccuracy(error?.message ?? 'no reply')
        return undefined
      }
      // rereading a full window for every question could take hours
      const cached = value.cachedTokens ?? value.promptTokens
      if (this.loaded?.filled && cached < value.promptTokens / 2)
      {
        this.skipAccuracy('Ollama reads the whole prompt again each time')
        return undefined
      }
      answers.push(isCorrect(question, value.text))
    }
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

  // ask one question after the loaded document & keep watching memory
  private async ask(question: Question): Promise<Answer>
  {
    const { client, meter, signal } = this.deps
    const { model, plan } = this.setup
    const { document, window } = this.loaded!
    const content = `${document}Question: ${question.text}`
    const floor =
      plan.memoryKind === 'unified' ? MIN_FREE_RAM_SHARE * plan.memoryBytes : 0
    const watched = await watchMemory(meter, floor, signal, async (guarded) =>
    {
      const reply: Reply = { text: '', promptTokens: 0 }
      for await (const chunk of client.chatStream(
        {
          model,
          messages: [{ role: 'user', content }],
          think: false,
          num_ctx: window,
          num_predict: MAX_ANSWER_TOKENS,
          strictContext: true,
          temperature: 0,
        },
        guarded
      ))
      {
        reply.text += chunk.message.content
        reply.promptTokens = chunk.prompt_eval_count ?? reply.promptTokens
        reply.cachedTokens = chunk.cached_prompt_count ?? reply.cachedTokens
      }
      return reply
    })
    if (watched.value?.promptTokens)
      this.tokensPerChar = watched.value.promptTokens / content.length
    const running = await this.checkServer(!watched.error)
    return { ...watched, running }
  }

  // the server must hold our model at our window & nothing else. after a failed
  // request it may also be empty
  private async checkServer(
    expectLoaded: boolean
  ): Promise<RunningModel | undefined>
  {
    const running = await this.deps.client.listRunning(this.deps.signal)
    if (running.length === 0 && !expectLoaded) return undefined
    if (this.owns(running)) return running[0]
    throw new CalibrationStop(
      running.length === 0
        ? 'Ollama unloaded the model during the run. Something else may be using it.'
        : `Something else is using Ollama: it now has ${describe(running)} loaded.`
    )
  }

  private owns(running: readonly RunningModel[]): boolean
  {
    return (
      running.length === 1 &&
      running[0]!.digest === this.setup.digest &&
      running[0]!.contextLength === this.loaded?.window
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
