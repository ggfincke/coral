// src/calibration/run.ts
// check that a model can be measured, then load it at each window & record it

import { randomBytes } from 'node:crypto'
import { setTimeout as wait } from 'node:timers/promises'
import { effectiveWindow } from '../agent/request/budget.js'
import {
  ACCURACY_WORKLOAD_VERSION,
  CALIBRATION_RECORD_VERSION,
  isFilledTrial,
  passingWindows,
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
  findModelManifest,
  resolveKvCacheType,
  resolvePinnedContextWindow,
} from '../config/context.js'
import {
  resolveMachineIdentity,
  type MemoryBudget,
} from '../config/memory-budget.js'
import {
  isEmbeddingOnlyCapabilities,
  isEmbeddingOnlyModel,
} from '../config/model-controls.js'
import type { OllamaClient, RunningModel } from '../ollama/client.js'
import { OllamaApiError } from '../ollama/errors.js'
import { isLoopbackOllamaHost, normalizeOllamaHost } from '../ollama/host.js'
import { modelLookupKey } from '../ollama/model-name.js'
import { readOllamaVersion } from '../ollama/server-version.js'
import {
  PromptOverflowError,
  type Model,
  type ModelInfo,
  type ModelRequestMessage,
} from '../types/inference.js'
import { ollamaCommandHint, toErrorMessage } from '../utils/errors.js'
import {
  batteryStop,
  CalibrationStop,
  gainedMemory,
  MemoryFloorError,
  settledBaseline,
  watchMemory,
  type Baseline,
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
  SAMPLE_TOKENS,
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

// some models think even when told not to. a short answer still ends early
const MAX_ANSWER_TOKENS = 1_024
// short prompt answers a model needs right before losing them means anything
const MIN_CONTROL_CORRECT = 6
// long documents came out up to 1.8% denser than a short one, which is enough to
// pass the edge of a 1M window, so the first full prompt leaves some room
const FIRST_FILL_SHARE = 0.98
// share of the input limit a confirm has to read fresh, & a floor on the
// server's token counts that keeps the generated document finite
const MIN_FILL_SHARE = 0.97
const MIN_TOKENS_PER_CHAR = 0.05
// fallback step when Ollama refuses a prompt w/o reporting its token count
const UNCOUNTED_REFUSAL_SHARE = 0.85
// cap repeats on a busy Mac where another app keeps freeing memory mid-prompt
const MAX_REMEASURES = 3
// a question reused the document when the server says so, or when it read the
// prompt in a small part of the time the first read took
const MIN_CACHED_SHARE = 0.5
const MAX_REUSED_TIME_SHARE = 0.25
// hybrid models on llama.cpp only rewind to a checkpoint one batch (up to 2,048
// tokens) before the end, which is most of a short prompt
const MAX_REREAD_TOKENS = 4_096
// outOfMemorySubstrings in Ollama 0.40.25 llm/status.go, in lowercase
const OUT_OF_MEMORY = [
  'out of memory',
  'out of device memory',
  'cudamalloc failed',
  'hipmalloc failed',
  'failed to allocate',
  'allocation failed',
  'not enough memory',
  'insufficient memory',
  'vk_error_out_of_device_memory',
  'erroroutofmemory',
  'failed to reserve graph',
  // Ollama's own words when even system RAM cannot take the load
  'model is too large for system memory',
]
// the load check in Ollama 0.40.25 mlxrunner/client.go
const MLX_TOO_LARGE =
  /model requires [\d.]+ [KMG]?i?B but only [\d.]+ [KMG]?i?B are available \(after [\d.]+ [KMG]?i?B overhead\)/
const UNLOAD_POLL_MS = 250
const UNLOAD_TIMEOUT_MS = 60_000
// memory readings to wait for a cancelled load to leave the server
const FAILED_LOAD_POLLS = 50
const EXIT_POLLS = 10

export type CalibrationClient = Pick<
  OllamaClient,
  'chatStream' | 'evictModel' | 'listModels' | 'listRunning' | 'showModel'
> &
  Partial<Pick<OllamaClient, 'showModelMetadata'>>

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
  // another app freed memory during this trial, so it is measured again
  | { type: 'remeasuring'; window: number }
  | { type: 'questions answered'; score: CalibrationScore }
  | { type: 'accuracy skipped'; reason: string }
  | { type: 'window dropped'; window: number; reason: string }
  // cleanup found a runner this run cannot call its own
  | { type: 'left loaded'; running: string; stopHint: string }

export type CalibrationResult =
  | {
      status: 'measured'
      windows: CalibratedWindows
      record: CalibrationRecord
    }
  | { status: 'no fit'; trials: CalibrationTrial[] }

// whether a window kept its answers, or ran out of memory while asked
type Verdict = 'kept' | 'lost' | 'missed' | 'unknown'

interface Reply
{
  text: string
  promptTokens: number
  // unset on servers that do not report them
  cachedTokens?: number
  promptNs?: number
  // hit the token limit, so the text may be empty or cut short
  cut?: boolean
}

// what a document was made for: the questions alone, a first look at how long
// ones tokenize, or filling the window
type DocumentSize = 'short' | 'sample' | 'full'

// what this run last asked the server to load
interface LoadedWindow
{
  window: number
  // a request of ours reached the server, so something may be left behind
  sent: boolean
  // that request finished loading the window, so a matching runner is ours
  owned: boolean
  // our runner as the server last reported it
  runner?: RunningModel
  document: string
  size: DocumentSize
  // a confirm accepted the document as filling the window
  filled: boolean
  // free memory right before this load, for updating a confirm trial
  baseline?: Baseline
  // the recorded confirm trial for this load, once filled
  trial?: CalibrationTrial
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
      `${host} is not a loopback URL. Calibration measures local memory. If Ollama runs here, use the same loopback URL (localhost, 127.0.0.1 or [::1]) for calibration and chat. Coral ignores calibration for remote hosts.`
    )
  if (memory.kind !== 'discrete' && process.platform !== 'darwin')
    throw new CalibrationStop(
      'Calibration needs an NVIDIA GPU that nvidia-smi can read, or a Mac.'
    )
  await meter.checkPower()
  await meter.readFree()
  const machine = await resolveMachineIdentity(memory)
  // a record w/o the chip name could never be matched to this Mac again
  if (memory.kind === 'unified' && !machine.gpu)
    throw new CalibrationStop(
      'The name of this Mac chip could not be read. Try again.'
    )

  const models = await client.listModels(signal)
  const model = pickModel(models)
  const manifest = findModelManifest(model, models)
  if (manifest.matches.length === 0)
    throw new CalibrationStop(
      `${model} is not installed. Run ${ollamaCommandHint('pull', model, host)}.`
    )
  if (!manifest.match)
    throw new CalibrationStop(
      `${model} matches multiple installed models; pass an exact installed tag.`
    )
  const installed = manifest.match
  if (manifest.remote)
    throw new CalibrationStop(`${model} is hosted, so it uses no local memory.`)
  const digest = manifest.digest
  if (!digest)
    throw new CalibrationStop(`Ollama reports no digest for ${model}.`)
  const running = await client.listRunning(signal)
  if (running.length > 0)
    throw new CalibrationStop(
      `Ollama already has ${describe(running)} loaded. Wait for other work to finish before unloading. ${stopHint(running, host)}`
    )

  const info = await inspectCalibrationModel(client, installed.name, signal)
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
    currentWindow: effectiveWindow(resolved),
    machine,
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
 * Owns only a runner that its own load request finished loading into an empty
 * server. The server is checked right before and after every request, and
 * nothing else is ever unloaded.
 */
export class CalibrationRun
{
  private readonly runId = randomBytes(6).toString('hex')
  private readonly trials: CalibrationTrial[] = []
  private readonly scores: CalibrationScore[] = []
  // answers to each round's questions w/ a short prompt
  private readonly control: (boolean[] | undefined)[] = []
  // settled accuracy verdicts by window, so remeasuring never asks twice
  private readonly judged = new Map<number, Exclude<Verdict, 'missed'>>()
  // every short question after the first was served from the cache
  private reusesPrompt = false
  // a document long enough to tell showed whether prompts are reused
  private reuseProbed = false
  // why the last window asked about got no verdict
  private accuracySkipped?: string
  private loaded?: LoadedWindow
  // free memory before the first load
  private firstBaseline?: Baseline
  // the last full prompt's trial & free memory right before its load
  private lastConfirm?: { trial: CalibrationTrial; before: Baseline }
  private remeasures = 0
  private documents = 0
  // from the last full prompt, or the longest document read until there is one
  private density?: { tokensPerChar: number; from: DocumentSize }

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
      if (!this.control[0] && this.fits(trial)) await this.askControl(0)
      // running out of memory while asked fails the trial after all
      if (this.fits(trial)) await this.readSample()
      next = nextSearch(plan, this.trials)
    }

    let aggressive: number | undefined
    let verdict: Verdict
    do
    {
      await this.confirm('aggressive')
      aggressive = confirmedWindows(plan, this.trials).at(-1)
      if (aggressive === undefined)
        return { status: 'no fit', trials: this.trials }
      // ask now, while the prompt that filled this window is still cached
      verdict = await this.judge(aggressive)
      if (verdict === 'missed') continue
      const askBelow = verdict === 'lost' ? aggressive : undefined
      await this.confirm('default', plan, askBelow)
      await this.confirm('safe', plan, askBelow)
      await this.checkFinalConfirm()
      // a trial dropped on the way leaves a gap to measure again
    } while (
      verdict === 'missed' ||
      confirmedWindows(plan, this.trials).at(-1) !== aggressive ||
      nextConfirm(plan, this.trials, 'default') !== undefined ||
      nextConfirm(plan, this.trials, 'safe') !== undefined
    )
    const capWindow =
      verdict === 'lost' ? await this.stepDown(aggressive) : undefined
    if (capWindow !== undefined) await this.confirmBelowCap(capWindow)
    await this.confirmFloorIfNeeded(capWindow)
    return this.result(capWindow)
  }

  // unload what this run loaded, on the way out of a finished or stopped run.
  // anything else the server holds by now may belong to someone else
  async release(): Promise<void>
  {
    if (!this.loaded?.sent) return
    const signal = AbortSignal.timeout(UNLOAD_TIMEOUT_MS)
    if (this.owns(await this.deps.client.listRunning(signal)))
      return this.unload(signal)
    if (this.loaded.owned) return
    const running = await this.untilEmpty(EXIT_POLLS, signal)
    if (running.length > 0)
      this.onProgress({
        type: 'left loaded',
        running: describe(running),
        stopHint: stopHint(running, this.setup.server),
      })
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
        accuracySkipped: this.accuracySkipped,
      },
    }
  }

  // fill windows for a profile until none larger is expected to fit; true when
  // it measured any. askBelow is a window that lost its answers
  private async confirm(
    profile: ContextProfile,
    plan = this.setup.plan,
    askBelow?: number
  ): Promise<boolean>
  {
    let next = nextConfirm(plan, this.trials, profile)
    if (next === undefined) return false
    while (next !== undefined)
    {
      await this.measure('confirm', next)
      if (askBelow !== undefined) await this.askWhileLoaded(askBelow)
      next = nextConfirm(plan, this.trials, profile)
    }
    return true
  }

  // a step down asks about the largest confirmed window next. ask now if that is
  // the one just filled, since asking later means filling it again
  private async askWhileLoaded(limit: number): Promise<void>
  {
    const next = confirmedWindows(this.setup.plan, this.trials).findLast(
      (window) => window < limit && this.judged.get(window) !== 'lost'
    )
    if (next === undefined || this.judged.has(next)) return
    if (this.loaded?.window !== next || !this.loaded.filled) return
    // its memory still counts for the smaller profiles unless it was dropped
    if ((await this.judge(next, true)) === 'missed')
      this.lastConfirm = undefined
  }

  // the window kept by a step down may be loaded again, & a worse reading can rule
  // it out for the smaller profiles while a window below it still fits them
  private async confirmBelowCap(capWindow: number): Promise<void>
  {
    const { plan } = this.setup
    const windows = plan.windows.filter((window) => window <= capWindow)
    let measured: boolean
    do
    {
      measured = await this.confirm('default', { ...plan, windows })
      measured = (await this.confirm('safe', { ...plan, windows })) || measured
      // a trial dropped on the way is measured again in the next pass
      await this.checkFinalConfirm()
    } while (measured)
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
    this.loaded!.trial = this.loaded!.filled ? trial : undefined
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
    const stop = await batteryStop(meter)
    if (stop) throw stop
    const baseline = await settledBaseline(
      meter,
      signal,
      memoryBytes,
      this.firstBaseline
    )
    this.firstBaseline ??= baseline
    this.checkLastConfirm(baseline)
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
      owned: false,
      document: '',
      size: 'short',
      filled: false,
      baseline,
    }
    const { value, error, lowestFree } =
      kind === 'confirm' ? await this.fillWindow() : await this.readShort(0)
    const { runner } = this.loaded
    const trial: CalibrationTrial = {
      window,
      kind,
      promptTokens: value?.promptTokens ?? 0,
      lowestFreeBytes: lowestFree,
      modelShare: computeModelShare(
        baseline.freeBytes,
        lowestFree,
        memoryBytes
      ),
      fullyOnGpu: isFullyOnGpu(runner),
      ok: !error,
      ...(error && { failure: error.message }),
      seconds: Math.round((performance.now() - started) / 100) / 10,
      at: new Date().toISOString(),
    }
    if (kind === 'confirm') this.lastConfirm = { trial, before: baseline }
    return trial
  }

  // another app that closed during a full prompt hides what the model used, so
  // that window is forgotten & measured again
  private checkLastConfirm(now: Baseline): boolean
  {
    const { memoryKind, memoryBytes } = this.setup.plan
    const last = this.lastConfirm
    this.lastConfirm = undefined
    if (!last || memoryKind !== 'unified') return false
    if (!gainedMemory(now, last.before, memoryBytes)) return false
    const at = this.trials.indexOf(last.trial)
    if (at === -1) return false
    if (this.remeasures >= MAX_REMEASURES)
    {
      throw new CalibrationStop(
        'Other apps keep freeing memory during full prompts, so the readings are not reliable. Close apps that are busy, then try again.'
      )
    }
    this.remeasures++
    this.trials.splice(at, 1)
    this.onProgress({ type: 'remeasuring', window: last.trial.window })
    return true
  }

  // the last full prompt has no later load to compare w/, so unload it now
  private async checkFinalConfirm(): Promise<boolean>
  {
    const { meter, signal } = this.deps
    const { memoryKind, memoryBytes } = this.setup.plan
    if (!this.lastConfirm || memoryKind !== 'unified') return false
    await this.unload(signal)
    return this.checkLastConfirm(
      await settledBaseline(meter, signal, memoryBytes, this.firstBaseline)
    )
  }

  // confirm 16K after step-down when safe or default has no passing window, so
  // selection falls back to it instead of a larger aggressive window
  private async confirmFloorIfNeeded(
    capWindow: number | undefined
  ): Promise<void>
  {
    const { plan } = this.setup
    const limit = capWindow ?? Number.POSITIVE_INFINITY
    const meetsLimit = (profile: ContextProfile) =>
      passingWindows(this.trials, plan.memoryKind, profile).some(
        (window) => window <= limit
      )
    const floor = plan.windows[0]!
    if (meetsLimit('safe') && meetsLimit('default')) return
    if (
      this.trials.some(
        (trial) => trial.kind === 'confirm' && trial.window === floor
      )
    )
      return
    do
    {
      const trial = await this.measure('confirm', floor)
      if (!this.fits(trial)) return
    } while (await this.checkFinalConfirm())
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
  private fillWindow(): Promise<WatchedRequest<Reply>>
  {
    const limit = promptLimit(this.loaded!.window)
    const sized = this.density!.from === 'full'
    this.loaded!.size = 'full'
    return this.readLong(sized ? limit : limit * FIRST_FILL_SHARE, limit)
  }

  // read a long document of about this many tokens, & once more at the right
  // size when Ollama refuses it as too long
  private async readLong(
    tokens: number,
    limit: number
  ): Promise<WatchedRequest<Reply>>
  {
    const chars = tokens / this.density!.tokensPerChar
    const read = (size: number) =>
      this.read(
        longDocument(this.documentId(), Math.floor(size)),
        questionsFor(0)[0]!
      )
    try
    {
      return await read(chars)
    }
    catch (error)
    {
      // a refusal names the real size, or omits counts under shift: false
      const refusal = promptRefusal(error)
      if (!refusal) throw error
      return read(
        refusal.promptTokens === undefined
          ? chars * UNCOUNTED_REFUSAL_SHARE
          : (chars * limit) / refusal.promptTokens
      )
    }
  }

  private readShort(round: number): Promise<WatchedRequest<Reply>>
  {
    this.loaded!.size = 'short'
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
    loaded.trial = undefined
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

  // ask about modules across the whole prompt, & the same about a short one.
  // below a real loss, answers lost to cut replies count too, since smaller
  // windows can still be tried & a skipped check would end the run
  private async judge(window: number, countCuts = false): Promise<Verdict>
  {
    const previous = this.judged.get(window)
    if (previous !== undefined) return previous
    // when no window was large enough to probe, the second question about the
    // full prompt settles it
    if (!this.reusesPrompt && this.reuseProbed)
      return this.skipAccuracy(
        'Ollama reads the whole prompt for each question'
      )
    const correct = this.control[0]?.filter(Boolean).length ?? 0
    if (correct < MIN_CONTROL_CORRECT)
      return this.skipAccuracy(
        `the model got only ${correct} right with a short prompt`
      )
    if (this.loaded?.window !== window || !this.loaded.filled)
    {
      const trial = await this.measure('confirm', window)
      // it can finish & still miss the limit it met the first time
      if (!this.fits(trial))
        return this.dropWindow(
          trial.failure ?? 'it no longer fit when it was loaded again'
        )
    }
    const long: boolean[] = []
    const cut: boolean[] = []
    let verdict: ReturnType<typeof judgeAccuracy> = 'ask more'
    for (let round = 0; verdict === 'ask more'; round++)
    {
      const asked = await this.askRound(round)
      if (typeof asked === 'string')
        return asked === 'unknown' ? this.recordVerdict(window, asked) : asked
      // the control replaces the cached prompt, so it always goes second
      if (!this.control[round])
      {
        const { error } = await this.readShort(round)
        if (error) return this.dropWindow(error.message)
        if (!(await this.askControl(round))) return 'missed'
      }
      long.push(...asked.answers)
      cut.push(...asked.cut)
      verdict = judgeAccuracy(
        long,
        this.control.flatMap((each) => each ?? [])
      )
    }
    if (verdict === 'lost' && !countCuts && this.cutsDecide(long, cut))
    {
      return this.recordVerdict(
        window,
        this.skipAccuracy(
          `${cut.filter(Boolean).length} of ${long.length} replies hit the ${MAX_ANSWER_TOKENS} token limit`
        )
      )
    }
    this.addScore('window', window, long)
    this.accuracySkipped = undefined
    return this.recordVerdict(window, verdict)
  }

  // the loss would be gone had the replies cut at the token limit been right
  private cutsDecide(
    long: readonly boolean[],
    cut: readonly boolean[]
  ): boolean
  {
    const uncut = long.map((right, index) => right || cut[index]!)
    const control = this.control.flatMap((each) => each ?? [])
    return judgeAccuracy(uncut, control) !== 'lost'
  }

  private recordVerdict(
    window: number,
    verdict: Exclude<Verdict, 'missed'>
  ): Exclude<Verdict, 'missed'>
  {
    this.judged.set(window, verdict)
    return verdict
  }

  // step down through already-confirmed smaller windows first, measuring
  // smaller grid steps only once none is left. a window is never called good
  // w/o asking, so the run stops when none can be shown to be
  private async stepDown(from: number): Promise<number>
  {
    let window = await this.confirmedBelow(from)
    while (window !== undefined)
    {
      const verdict = await this.judge(window, true)
      if (verdict === 'kept')
      {
        if (await this.verifyStepDownConfirm(window)) return window
        window = await this.confirmedBelow(window)
        continue
      }
      if (verdict === 'unknown')
        throw new CalibrationStop(
          `Answers got worse at ${from} tokens and could not be checked at ${window}.`
        )
      // worse answers & running out of memory both mean going smaller, but a
      // window that only lost answers still says what the smaller ones use
      if (verdict === 'missed') this.lastConfirm = undefined
      window = await this.confirmedBelow(window)
    }
    throw new CalibrationStop(
      `Answers got worse with a full prompt at every window down to ${this.setup.plan.windows[0]} tokens.`
    )
  }

  // on a Mac, verify the last prompt of a step-down did not gain free memory
  private async verifyStepDownConfirm(window: number): Promise<boolean>
  {
    while (await this.checkFinalConfirm())
    {
      const trial = await this.measure('confirm', window)
      if (!this.fits(trial)) return false
    }
    return true
  }

  // largest already-confirmed window below limit, or measure a smaller grid
  // step when none is left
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

  // the short document of this round is loaded & its first question answered.
  // false when memory ran out
  private async askControl(round: number): Promise<boolean>
  {
    const asked = await this.askRound(round)
    if (typeof asked === 'string') return false
    this.control[round] = asked.answers
    this.addScore('control', this.loaded!.window, asked.answers)
    return true
  }

  // read a longer document in the first window that holds one, so the first full
  // prompt is sized from it. ask about it twice when the short one looked reread
  private async readSample(): Promise<void>
  {
    if (
      this.density!.from !== 'short' ||
      promptLimit(this.loaded!.window) < SAMPLE_TOKENS
    )
      return
    this.loaded!.size = 'sample'
    let read: WatchedRequest<Reply>
    try
    {
      read = await this.readLong(SAMPLE_TOKENS, SAMPLE_TOKENS)
    }
    catch (error)
    {
      // the sample only sharpens an estimate, so a run goes on w/o one
      if (promptRefusal(error)) return
      throw error
    }
    if (!read.value || this.reusesPrompt) return
    const { value } = await this.ask(questionsFor(0)[1]!)
    if (!value) return
    this.reuseProbed = true
    this.reusesPrompt = isReused(value, read.value)
  }

  // one round against the loaded document, or why it ended early: memory ran
  // out, or every question would read a full window again
  private async askRound(
    round: number
  ): Promise<{ answers: boolean[]; cut: boolean[] } | 'missed' | 'unknown'>
  {
    const loaded = this.loaded!
    const { filled, first, trial, baseline } = loaded
    const answers: boolean[] = []
    const cut: boolean[] = []
    let reused = true
    for (const question of questionsFor(round))
    {
      let reply = first!.question === question ? first!.reply : undefined
      if (!reply)
      {
        const { value, error, lowestFree } = await this.ask(question)
        if (filled && trial && baseline)
        {
          trial.lowestFreeBytes = Math.min(trial.lowestFreeBytes, lowestFree)
          trial.modelShare = computeModelShare(
            baseline.freeBytes,
            trial.lowestFreeBytes,
            this.setup.plan.memoryBytes
          )
          if (value || loaded.runner)
            trial.fullyOnGpu &&= isFullyOnGpu(loaded.runner)
        }
        if (!value) return this.dropWindow(toErrorMessage(error))
        if (filled && trial && !this.fits(trial))
          return this.dropWindow(this.missReason(trial))
        reply = value
        reused &&= isReused(value, first!.reply)
      }
      if (filled && !reused)
      {
        // no later window needs to find out again
        this.reuseProbed = true
        this.reusesPrompt = false
        return this.skipAccuracy('Ollama read the whole prompt again')
      }
      if (filled) cut.push(reply.cut === true)
      answers.push(isCorrect(question, reply.text))
    }
    // a later short round looks reread on MLX, which would undo readSample
    if (!filled && round === 0) this.reusesPrompt = reused
    return { answers, cut }
  }

  private missReason(trial: CalibrationTrial): string
  {
    if (this.setup.plan.memoryKind === 'discrete')
    {
      return trial.fullyOnGpu
        ? 'free VRAM fell below the aggressive limit'
        : 'part of the model moved to the CPU'
    }
    return 'memory use rose above the aggressive limit'
  }

  private skipAccuracy(reason: string): 'unknown'
  {
    if (this.accuracySkipped !== reason)
      this.onProgress({ type: 'accuracy skipped', reason })
    this.accuracySkipped = reason
    return 'unknown'
  }

  // memory ran out after this window's trial had passed, so the trial no longer
  // counts. a short request says nothing about a confirm, so it stays
  private dropWindow(reason: string): 'missed'
  {
    const { window } = this.loaded!
    const here = this.trials.filter((trial) => trial.window === window)
    const confirms = here.filter((trial) => trial.kind === 'confirm')
    for (const trial of confirms.length > 0 ? confirms : here)
    {
      trial.ok = false
      trial.failure = reason
    }
    this.onProgress({ type: 'window dropped', window, reason })
    return 'missed'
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
    if (watched.error && !isMemoryMiss(watched.error))
    {
      throw new CalibrationStop(
        `The request at a ${loaded.window} window failed: ${watched.error.message}`,
        { cause: watched.error }
      )
    }
    loaded.runner = await this.checkServer(watched.error !== undefined)
    if (watched.value) this.sizeFrom(watched.value, content.length)
    return watched
  }

  private async send(content: string, signal: AbortSignal): Promise<Reply>
  {
    if (!this.loaded!.owned) await this.loadWindow(signal)
    this.requireOurs(await this.deps.client.listRunning(signal))
    signal.throwIfAborted()
    return this.chat([{ role: 'user', content }], signal)
  }

  // load the window w/ an empty request, which Ollama answers once the load is
  // done. only that answer proves whose runner it is if a prompt fails later
  private async loadWindow(signal: AbortSignal): Promise<void>
  {
    const { client, meter } = this.deps
    const loaded = this.loaded!
    // settling can take long enough for another client to load something
    const running = await client.listRunning(signal)
    if (running.length > 0) throw otherRunner(running)
    signal.throwIfAborted()
    loaded.sent = true
    const started = performance.now()
    await this.chat([], signal)
    signal.throwIfAborted()
    // no model loads within one reading, so another client got there first
    if (performance.now() - started < meter.intervalMs)
      throw new CalibrationStop(
        `Something else loaded ${this.setup.model} first.`
      )
    loaded.owned = true
  }

  private async chat(
    messages: ModelRequestMessage[],
    signal: AbortSignal
  ): Promise<Reply>
  {
    const reply: Reply = { text: '', promptTokens: 0 }
    for await (const chunk of this.deps.client.chatStream(
      {
        model: this.setup.model,
        messages,
        think: false,
        num_ctx: this.loaded!.window,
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
      if (chunk.done_reason === 'length') reply.cut = true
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
    const from = this.loaded!.size
    if (from !== 'short' || (this.density?.from ?? 'short') === 'short')
      this.density = { tokensPerChar, from }
  }

  // the server must hold our runner & nothing else. after running out of memory
  // it may also be empty, & a load that failed gets time to be cleared away
  private async checkServer(
    ranOut: boolean
  ): Promise<RunningModel | undefined>
  {
    const { client, signal } = this.deps
    const running =
      ranOut && !this.loaded!.owned
        ? await this.untilEmpty(FAILED_LOAD_POLLS, signal)
        : await client.listRunning(signal)
    if (running.length === 0 && ranOut) return undefined
    this.requireOurs(running)
    return running[0]
  }

  // what the server still holds once it is empty or the polls run out
  private async untilEmpty(
    polls: number,
    signal: AbortSignal
  ): Promise<RunningModel[]>
  {
    const { client, meter } = this.deps
    let running = await client.listRunning(signal)
    for (let poll = 1; running.length > 0 && poll < polls; poll++)
    {
      await wait(meter.intervalMs, undefined, { signal })
      running = await client.listRunning(signal)
    }
    return running
  }

  private requireOurs(running: readonly RunningModel[]): void
  {
    if (this.owns(running)) return
    if (running.length > 0) throw otherRunner(running)
    throw new CalibrationStop(
      'Ollama unloaded the model during the run. Something else may be using it.'
    )
  }

  private owns(running: readonly RunningModel[]): boolean
  {
    const { model, digest } = this.setup
    return (
      this.loaded?.owned === true &&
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
      const deadline = performance.now() + UNLOAD_TIMEOUT_MS
      while (this.owns((running = await client.listRunning(signal))))
      {
        if (performance.now() > deadline)
          throw new CalibrationStop('Ollama did not unload the model.')
        await wait(UNLOAD_POLL_MS, undefined, { signal })
      }
    }
    if (running.length > 0) throw otherRunner(running)
    this.loaded = undefined
  }
}

// inspect model metadata & refuse models that cannot serve chat turns
async function inspectCalibrationModel(
  client: CalibrationClient,
  name: string,
  signal: AbortSignal
): Promise<ModelInfo>
{
  const metadata = client.showModelMetadata
    ? await client.showModelMetadata(name, signal)
    : undefined
  if (
    isEmbeddingOnlyCapabilities(metadata?.capabilities) ||
    (!metadata?.capabilities && isEmbeddingOnlyModel(name))
  )
  {
    throw new CalibrationStop(
      `${name} is an embedding model and cannot be calibrated for chat.`
    )
  }
  if (!metadata) return client.showModel(name, signal)
  return metadata.thinking
    ? { ...metadata.info, thinkingValues: metadata.thinking.values }
    : metadata.info
}

// rounded, since a Mac reports whole percents & 0.95 - 0.6 is not 0.35
function computeModelShare(
  baselineFree: number,
  lowestFree: number,
  memoryBytes: number
): number
{
  const share = (baselineFree - lowestFree) / memoryBytes
  return Math.min(Math.max(Math.round(share * 1e4) / 1e4, 0), 1)
}

function isFullyOnGpu(runner: RunningModel | undefined): boolean
{
  return (
    runner !== undefined &&
    runner.sizeBytes > 0 &&
    runner.gpuBytes >= runner.sizeBytes
  )
}

function describe(running: readonly RunningModel[]): string
{
  return running
    .map(({ name, contextLength }) => `${name} (${contextLength} tokens)`)
    .join(' and ')
}

function stopHint(running: readonly RunningModel[], host: string): string
{
  return running
    .map(({ name }) => `Run ${ollamaCommandHint('stop', name, host)}.`)
    .join(' ')
}

function otherRunner(running: readonly RunningModel[]): CalibrationStop
{
  return new CalibrationStop(
    `Something else is using Ollama: it now has ${describe(running)} loaded.`
  )
}

// the server's refusal of a prompt as too long, when that ended a request
function promptRefusal(error: unknown): PromptOverflowError | undefined
{
  const cause = error instanceof CalibrationStop ? error.cause : undefined
  return cause instanceof PromptOverflowError ? cause : undefined
}

// only these say the window itself is too large. the wording is matched in what
// Ollama sent, since this process can run out of memory on its own
function isMemoryMiss(error: Error): boolean
{
  if (error instanceof MemoryFloorError) return true
  const { message } = error
  if (
    !(error instanceof OllamaApiError) &&
    !message.startsWith('Ollama stream error:')
  )
    return false
  const text = message.toLowerCase()
  return (
    OUT_OF_MEMORY.some((phrase) => text.includes(phrase)) ||
    MLX_TOO_LARGE.test(message)
  )
}

// evidence that a question did not read the document again. a reported count
// settles it, & timing only stands in for a server that reports none
function isReused(reply: Reply, first: Reply): boolean
{
  const { cachedTokens, promptTokens } = reply
  if (cachedTokens !== undefined)
    return (
      cachedTokens >= promptTokens * MIN_CACHED_SHARE ||
      (cachedTokens > 0 && promptTokens - cachedTokens <= MAX_REREAD_TOKENS)
    )
  return (
    reply.promptNs !== undefined &&
    first.promptNs !== undefined &&
    reply.promptNs < first.promptNs * MAX_REUSED_TIME_SHARE
  )
}
