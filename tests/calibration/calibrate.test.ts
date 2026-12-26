// tests/calibration/calibrate.test.ts
// tests for the windows calibrate picks, what it leaves alone & no-fit runs

import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import type { MemoryMeter } from '../../src/calibration/machine.js'
import { MIN_FREE_RAM_SHARE, windowGrid } from '../../src/calibration/policy.js'
import {
  CalibrationRun,
  type CalibrationClient,
  type CalibrationProgress,
  type CalibrationSetup,
} from '../../src/calibration/run.js'
import { questionsFor } from '../../src/calibration/workload.js'
import { OllamaApiError } from '../../src/ollama/errors.js'
import { PromptOverflowError } from '../../src/types/inference.js'

const MiB = 1024 ** 2
const K = 1_024
const DIGEST = 'a'.repeat(64)
const GPU_BYTES = 24_576 * MiB
const MAC_BYTES = 128 * 1024 * MiB
const CHARS_PER_TOKEN = 3.1

// window in K or prompt tokens -> the reading recorded there
type Readings = [number, number][]

interface FakeMachine
{
  kind: 'discrete' | 'unified'
  native: number
  runner?: 'llamacpp' | 'mlx'
  // where MLX starts
  estimate?: number
  // bytes in use for a loaded window & prompt
  used: (window: number, promptTokens: number) => number
  // other apps' memory a Mac compresses once the model takes 60% of RAM. it
  // stays used after the unload
  compresses?: number
  // full prompts above this many tokens answer wrong
  forgetsAbove?: number
  // override the server's token counts for a fresh document
  countPrompt?: (tokens: number) => { tokens: number; cached?: number }
  // fails a request before it runs. the empty request that loads a window has 0
  // prompt tokens, & a repeated one asks about the cached document
  refuse?: (
    window: number,
    promptTokens: number,
    repeated: boolean,
    server: FakeServer
  ) => Error | undefined
  // runs before each /api/ps answer & each memory reading
  onList?: (server: FakeServer) => void
  onRead?: (server: FakeServer) => void
}

interface FakeServer
{
  loaded?: { digest: string; window: number; gpuShare: number }
  chats: number
  evictions: number
}

// straight lines between readings, & past the ends
function interpolate(readings: Readings): (x: number) => number
{
  return (x) =>
  {
    const next = readings.findIndex(([at]) => at >= x)
    const right = next === -1 ? readings.length - 1 : Math.max(next, 1)
    const [x0, y0] = readings[right - 1]!
    const [x1, y1] = readings[right]!
    return y0 + ((x - x0) * (y1 - y0)) / (x1 - x0)
  }
}

// llama.cpp on the RTX 3090: MiB left at each window in K, all claimed at load
function rtx3090(freeMiB: Readings, native: number): FakeMachine
{
  const free = interpolate(freeMiB)
  return {
    kind: 'discrete',
    native,
    runner: 'llamacpp',
    used: (window) => GPU_BYTES - free(window / K) * MiB,
  }
}

function calibration(machine: FakeMachine)
{
  const server: FakeServer = { chats: 0, evictions: 0 }
  const events: CalibrationProgress[] = []
  const total = machine.kind === 'discrete' ? GPU_BYTES : MAC_BYTES
  // MLX rewinds to a multiple of 8,192 tokens, & llama.cpp takes a hybrid model
  // to a checkpoint 2,048 back
  const keptTokens = (promptTokens: number) =>
    machine.runner === 'mlx'
      ? promptTokens - (promptTokens % 8_192)
      : promptTokens - 2_048
  let used = 0
  let compressed = 0
  // document the runner holds in its prompt cache
  let cached = ''
  const client: CalibrationClient = {
    listModels: async () => [],
    showModel: async () => ({ contextLength: machine.native }),
    async evictModel()
    {
      server.evictions++
      server.loaded = undefined
      cached = ''
      used = 0
    },
    async listRunning()
    {
      machine.onList?.(server)
      if (!server.loaded) return []
      const { digest, window, gpuShare } = server.loaded
      return [
        {
          name: 'measured:latest',
          digest,
          contextLength: window,
          sizeBytes: 100,
          gpuBytes: 100 * gpuShare,
        },
      ]
    },
    async *chatStream(request, signal)
    {
      const window = request.num_ctx!
      const content = request.messages[0]?.content ?? ''
      const tokens = Math.ceil(content.length / CHARS_PER_TOKEN)
      const question = [...questionsFor(0), ...questionsFor(1)].find((each) =>
        content.endsWith(each.text)
      )
      const document = content.slice(0, -(question?.text.length ?? 0))
      const repeated = question !== undefined && document === cached
      const counts =
        question && !repeated ? machine.countPrompt?.(tokens) : undefined
      const promptTokens = counts?.tokens ?? tokens
      server.chats++
      const refusal = machine.refuse?.(window, promptTokens, repeated, server)
      if (refusal) throw refusal
      if (promptTokens > window)
        throw new PromptOverflowError(promptTokens, window)
      used = machine.used(window, promptTokens)
      if (used > 0.6 * total) compressed = machine.compresses ?? 0
      // llama.cpp moves layers to the CPU rather than leave under 1 GiB
      const spills = machine.kind === 'discrete' && total - used < 1_024 * MiB
      if (spills) used = total - 1_500 * MiB
      server.loaded = { digest: DIGEST, window, gpuShare: spills ? 0.9 : 1 }
      // give the memory guard a reading, as a real prompt would
      await new Promise((resolve) => setTimeout(resolve, 5))
      signal?.throwIfAborted()
      if (!question)
      {
        yield { message: { role: 'assistant', content: '' }, done: true }
        return
      }
      cached = document
      yield {
        message: {
          role: 'assistant',
          content:
            promptTokens > (machine.forgetsAbove ?? Infinity)
              ? 'unknown'
              : question.answer,
        },
        done: true,
        prompt_eval_count: promptTokens,
        cached_prompt_count: repeated
          ? keptTokens(promptTokens)
          : (counts?.cached ?? 0),
      }
    },
  }
  const meter: MemoryMeter = {
    intervalMs: 1,
    async readFree()
    {
      machine.onRead?.(server)
      return total - used - compressed
    },
    readCompressed: async () => compressed,
    checkPower: async () =>
    {},
  }
  const windows = windowGrid(machine.native)
  const setup: CalibrationSetup = {
    model: 'measured:latest',
    digest: DIGEST,
    server: 'http://localhost:11434',
    nativeContext: machine.native,
    currentWindow: 8_192,
    machine: {
      platform: machine.kind === 'discrete' ? 'linux' : 'darwin',
      arch: 'x64',
      memoryKind: machine.kind,
      memoryBytes: total,
      gpu: 'fake',
    },
    kvCacheType: 'q8_0',
    ollamaVersion: '0.40.25',
    runner: machine.runner,
    plan: {
      windows,
      memoryKind: machine.kind,
      memoryBytes: total,
      allocatesAtLoad: machine.runner !== 'mlx',
      firstConfirm: machine.estimate ?? windows[0]!,
    },
  }
  const run = new CalibrationRun(
    setup,
    { client, meter, signal: new AbortController().signal },
    (event) => events.push(event)
  )
  return { run, server, events }
}

// window, promptTokens & reading of each trial, for a failed assertion
function trail(events: CalibrationProgress[]): string
{
  return events
    .flatMap((event) =>
      event.type === 'trial finished'
        ? [
            `${event.trial.kind} ${event.trial.window / K}K ${event.trial.promptTokens} ${Math.round(event.trial.lowestFreeBytes / MiB)} ${event.trial.modelShare} ${event.trial.ok}`,
          ]
        : event.type === 'questions answered'
          ? [JSON.stringify(event.score)]
          : []
    )
    .join('\n')
}

// recorded on 2026-12-21. 64K spilled there, so its entry continues the 168 MiB
// one 8K step cost between 40K & 48K
const ORCAROUTER_FREE: Readings = [
  [16, 1_609],
  [24, 1_498],
  [32, 1_376],
  [40, 1_145],
  [48, 1_118],
  [64, 782],
]
const QWEN38_FREE: Readings = [
  [16, 5_026],
  [32, 4_364],
  [64, 2_986],
  [96, 1_533],
]
// shares of a Mac's RAM by prompt tokens for MLX, & by window in K for llama.cpp
const STOCK_SHARE: Readings = [
  [600, 0.18],
  [235_945, 0.29],
  [294_925, 0.32],
  [471_885, 0.38],
]
const ORCAROUTER_SHARE: Readings = [
  [16, 0.17],
  [32, 0.19],
  [64, 0.21],
  [128, 0.23],
  [256, 0.31],
  [512, 0.48],
  [768, 0.64],
  [1_024, 0.82],
]

test('recorded readings give each machine its picks', async () =>
{
  const stock = interpolate(STOCK_SHARE)
  const orcarouter = interpolate(ORCAROUTER_SHARE)
  const cases: [string, FakeMachine, number[]][] = [
    ['RTX 3090 Orcarouter', rtx3090(ORCAROUTER_FREE, 1_024 * K), [16, 32, 48]],
    ['RTX 3090 Qwen3.8', rtx3090(QWEN38_FREE, 256 * K), [88, 96, 104]],
    [
      'M4 Max Orcarouter',
      {
        kind: 'unified',
        native: 1_024 * K,
        runner: 'llamacpp',
        used: (window) => orcarouter(window / K) * MAC_BYTES,
      },
      [256, 512, 768],
    ],
    [
      'M4 Max stock Qwen4',
      {
        kind: 'unified',
        native: 1_024 * K,
        runner: 'mlx',
        estimate: 1_024 * K,
        used: (_, promptTokens) => stock(promptTokens) * MAC_BYTES,
      },
      [384, 768, 1_024],
    ],
  ]
  for (const [name, machine, picks] of cases)
  {
    const { run, events } = calibration(machine)
    const result = await run.run()
    assert.ok(result.status === 'measured', name)
    const { safe, default: standard, aggressive } = result.windows
    assert.deepEqual(
      [safe / K, standard / K, aggressive / K],
      picks,
      `${name}\n${trail(events)}`
    )
    assert.ok(result.record.accuracy, `${name} skipped its questions`)
  }
})

test('a model that spills at 16K or never passes aggressive saves nothing', async () =>
{
  // the stock Qwen4 build left less than 1 GiB on the 3090 even at 8K
  const spills = calibration(
    rtx3090(
      [
        [16, 700],
        [32, 400],
      ],
      1_024 * K
    )
  )
  const spilled = await spills.run.run()
  assert.equal(spilled.status, 'no fit')
  assert.ok(spilled.status === 'no fit')
  assert.deepEqual(
    spilled.trials.map((trial) => [trial.window, trial.fullyOnGpu]),
    [[16 * K, false]]
  )
  assert.ok(!spills.events.some((event) => event.type === 'questions answered'))

  // MLX looks fine on a short request & then hits the free memory floor
  const grows = calibration({
    kind: 'unified',
    native: 32 * K,
    runner: 'mlx',
    estimate: 32 * K,
    used: (_, promptTokens) =>
      (promptTokens > 8 * K ? 1.05 - MIN_FREE_RAM_SHARE : 0.4) * MAC_BYTES,
  })
  const grown = await grows.run.run()
  assert.ok(grown.status === 'no fit')
  assert.ok(
    grown.trials
      .filter((trial) => trial.kind === 'confirm')
      .every((trial) => !trial.ok && /ran too low/.test(trial.failure ?? ''))
  )
  assert.equal(grown.trials.at(-1)?.window, 16 * K)
})

test('a Mac run survives memory that macOS compressed & skips a hopeless window', async () =>
{
  const share = interpolate(ORCAROUTER_SHARE)
  const { run, events } = calibration({
    kind: 'unified',
    native: 1_024 * K,
    runner: 'llamacpp',
    used: (window) => share(window / K) * MAC_BYTES,
    compresses: 0.12 * MAC_BYTES,
  })
  const result = await run.run()
  assert.ok(result.status === 'measured', trail(events))
  assert.ok(
    result.record.trials.every((trial) => trial.window < 1_024 * K),
    trail(events)
  )
})

test('a model that fails the short questions gets no accuracy verdict', async () =>
{
  const { run, events } = calibration({
    ...rtx3090(QWEN38_FREE, 256 * K),
    forgetsAbove: 0,
  })
  const result = await run.run()
  assert.ok(result.status === 'measured')
  assert.equal(result.windows.aggressive, 104 * K)
  assert.ok(events.some((event) => event.type === 'accuracy skipped'))
  assert.equal(result.record.accuracy, undefined)
})

test('a short or mostly cached prompt still fails after one refill', async () =>
{
  for (const [counts, reason] of [
    [{ tokens: 10 * K }, /prompt reached only/],
    [{ tokens: 12 * K, cached: 8 * K }, /load was not fresh/],
  ] as const)
  {
    const { run, events } = calibration({
      ...rtx3090(QWEN38_FREE, 16 * K),
      countPrompt: (tokens) => (tokens > 8 * K ? counts : { tokens }),
    })
    await assert.rejects(run.run(), reason)
    assert.equal(events.filter((event) => event.type === 'refilling').length, 1)
    assert.ok(
      !events.some(
        (event) =>
          event.type === 'trial finished' && event.trial.kind === 'confirm'
      )
    )
  }
})

test('a prompt overflow resizes the document once and confirms the same window', async () =>
{
  const attempts: number[] = []
  const { run, events } = calibration({
    ...rtx3090(QWEN38_FREE, 16 * K),
    countPrompt(tokens)
    {
      if (tokens < 4 * K) return { tokens }
      // the long document tokenizes more densely than the short control
      const actual = Math.ceil(tokens * 1.5)
      attempts.push(actual)
      return { tokens: actual }
    },
  })
  const result = await run.run()
  assert.ok(result.status === 'measured', trail(events))
  assert.equal(result.windows.aggressive, 16 * K)
  assert.equal(attempts.length, 2)
  assert.ok(attempts[0]! > 16 * K)
  const confirmed = result.record.trials.find(
    (trial) => trial.kind === 'confirm'
  )
  assert.equal(confirmed?.promptTokens, attempts[1])
  assert.ok(attempts[1]! <= 16 * K)

  // a second refusal must stop the trial even if another retry would fit
  let refusals = 0
  const stillTooLarge = calibration({
    ...rtx3090(QWEN38_FREE, 16 * K),
    refuse(window, tokens)
    {
      if (tokens < 4 * K || refusals === 2) return
      refusals++
      return new PromptOverflowError(window + 1, window)
    },
  })
  await assert.rejects(stillTooLarge.run.run(), /prompt needs 16385 tokens/)
  assert.equal(refusals, 2)
})

test('a request that fails for another reason stops the run', async () =>
{
  const failing = (error: Error) =>
    calibration({
      ...rtx3090(QWEN38_FREE, 256 * K),
      refuse: (window, promptTokens) =>
        window === 104 * K && promptTokens > 16 * K ? error : undefined,
    })
  // a busy server says nothing about the window, so nothing is recorded
  const busy = failing(new OllamaApiError(503, 'server busy'))
  await assert.rejects(
    busy.run.run(),
    /106496 window failed: .*503 server busy/
  )

  // running out of memory does, so the next window down is measured
  const full = await failing(
    new OllamaApiError(500, 'cudaMalloc failed: out of memory')
  ).run.run()
  assert.ok(full.status === 'measured')
  assert.equal(full.windows.aggressive, 96 * K)

  // the 1M prompt itself fits, then the next question about it fails
  const stock = interpolate(STOCK_SHARE)
  const asking = (error: Error) =>
    calibration({
      kind: 'unified',
      native: 1_024 * K,
      runner: 'mlx',
      estimate: 1_024 * K,
      used: (_, promptTokens) => stock(promptTokens) * MAC_BYTES,
      refuse: (_, promptTokens, repeated) =>
        repeated && promptTokens > 1_000_000 ? error : undefined,
    })
  const exhausted = await asking(
    new OllamaApiError(500, 'insufficient memory')
  ).run.run()
  assert.ok(exhausted.status === 'measured')
  assert.equal(exhausted.windows.aggressive, 960 * K)
  await assert.rejects(
    asking(new OllamaApiError(503, 'server busy')).run.run(),
    /1048576 window failed: .*503 server busy/
  )
})

test('answers that get worse at every confirmed window measure a smaller one', async () =>
{
  // 104K, 96K & 88K are confirmed for the profiles. 80K is not
  const { run } = calibration({
    ...rtx3090(QWEN38_FREE, 256 * K),
    forgetsAbove: 75_000,
  })
  const result = await run.run()
  assert.ok(result.status === 'measured')
  assert.equal(result.record.accuracy?.capWindow, 80 * K)
  assert.deepEqual(
    result.record.accuracy?.scores
      .filter((score) => score.kind === 'window')
      .map(({ window, correct, total }) => [window / K, correct, total]),
    [
      [104, 0, 24],
      [96, 0, 24],
      [88, 0, 24],
      [80, 12, 12],
    ]
  )
  assert.deepEqual(Object.values(result.windows), [80 * K, 80 * K, 80 * K])

  // MLX reuses only whole blocks of 8,192 tokens, so a second round of short
  // questions looks reread & must not end the step down
  const stock = interpolate(STOCK_SHARE)
  const mlx = await calibration({
    kind: 'unified',
    native: 1_024 * K,
    runner: 'mlx',
    estimate: 1_024 * K,
    used: (_, promptTokens) => stock(promptTokens) * MAC_BYTES,
    forgetsAbove: 800_000,
  }).run.run()
  assert.ok(mlx.status === 'measured')
  assert.equal(mlx.record.accuracy?.capWindow, 768 * K)

  // nothing is called good when even the smallest window forgets
  const hopeless = calibration({
    ...rtx3090(QWEN38_FREE, 24 * K),
    forgetsAbove: 5_000,
  })
  await assert.rejects(hopeless.run.run(), /every window down to 16384/)
})

test('a runner this run did not load stops it & is never unloaded', async () =>
{
  const takeovers: FakeServer['loaded'][] = [
    { digest: 'b'.repeat(64), window: 16 * K, gpuShare: 1 },
    { digest: DIGEST, window: 8 * K, gpuShare: 1 },
  ]
  for (const takeover of takeovers)
  {
    const { run, server } = calibration({
      ...rtx3090(QWEN38_FREE, 256 * K),
      onList: (state) =>
      {
        if (state.loaded) state.loaded = takeover
      },
    })
    await assert.rejects(run.run(), /Something else is using Ollama/)
    await run.release()
    assert.equal(server.evictions, 0)
    assert.equal(server.loaded, takeover)
  }

  // the server is empty when checked & taken while memory settles, even by the
  // very model & window this run was about to load
  const settling = calibration({
    ...rtx3090(QWEN38_FREE, 256 * K),
    onRead: (state) =>
    {
      state.loaded ??= takeovers[1] && { ...takeovers[1], window: 16 * K }
    },
  })
  await assert.rejects(settling.run.run(), /Something else is using Ollama/)
  await settling.run.release()
  assert.equal(settling.server.chats, 0)
  assert.equal(settling.server.evictions, 0)
  assert.ok(settling.server.loaded)

  // another client loads the same model & window right before this run's first
  // request, which then fails. nothing proves whose runner that is
  const raced = calibration({
    ...rtx3090(QWEN38_FREE, 256 * K),
    refuse: (window, _promptTokens, _repeated, state) =>
    {
      state.loaded = { digest: DIGEST, window, gpuShare: 1 }
      return new OllamaApiError(503, 'server busy')
    },
  })
  await assert.rejects(raced.run.run(), /503 server busy/)
  await raced.run.release()
  assert.equal(raced.server.evictions, 0)
  assert.ok(raced.server.loaded)
  assert.equal(raced.events.at(-1)?.type, 'left loaded')

  const own = calibration(rtx3090(QWEN38_FREE, 256 * K))
  await own.run.run()
  assert.ok(own.server.loaded)
  await own.run.release()
  assert.equal(own.server.loaded, undefined)
})
