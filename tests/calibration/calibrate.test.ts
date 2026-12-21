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
  // runs before each /api/ps answer
  onList?: (server: FakeServer) => void
}

interface FakeServer
{
  loaded?: { digest: string; window: number; gpuShare: number }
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
function furnace(freeMiB: Readings, native: number): FakeMachine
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
  const server: FakeServer = { evictions: 0 }
  const events: CalibrationProgress[] = []
  const total = machine.kind === 'discrete' ? GPU_BYTES : MAC_BYTES
  let used = 0
  const client: CalibrationClient = {
    listModels: async () => [],
    showModel: async () => ({ contextLength: machine.native }),
    async evictModel()
    {
      server.evictions++
      server.loaded = undefined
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
      const content = request.messages[0]!.content
      const promptTokens = Math.ceil(content.length / CHARS_PER_TOKEN)
      if (promptTokens > window)
        throw new PromptOverflowError(promptTokens, window)
      used = machine.used(window, promptTokens)
      // llama.cpp moves layers to the CPU rather than leave under 1 GiB
      const spills = machine.kind === 'discrete' && total - used < 1_024 * MiB
      if (spills) used = total - 1_500 * MiB
      server.loaded = { digest: DIGEST, window, gpuShare: spills ? 0.9 : 1 }
      // give the memory guard a reading, as a real prompt would
      await new Promise((resolve) => setTimeout(resolve, 5))
      signal?.throwIfAborted()
      const question = [...questionsFor(0), ...questionsFor(1)].find((each) =>
        content.endsWith(each.text)
      )!
      yield {
        message: {
          role: 'assistant',
          content: question.answer,
        },
        done: true,
        prompt_eval_count: promptTokens,
      }
    },
  }
  const meter: MemoryMeter = {
    intervalMs: 1,
    readFree: async () => total - used,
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
    ['furnace Orcarouter', furnace(ORCAROUTER_FREE, 1_024 * K), [16, 32, 48]],
    ['furnace Qwen3.8', furnace(QWEN38_FREE, 256 * K), [88, 96, 104]],
    [
      'Benson Orcarouter',
      {
        kind: 'unified',
        native: 1_024 * K,
        runner: 'llamacpp',
        used: (window) => orcarouter(window / K) * MAC_BYTES,
      },
      [256, 512, 768],
    ],
    [
      'Benson stock Qwen4',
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
  }
})

test('a model that spills at 16K or never passes aggressive saves nothing', async () =>
{
  // the stock Qwen4 build left less than 1 GiB on furnace even at 8K
  const spills = calibration(
    furnace(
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

test('a runner this run did not load stops it & is never unloaded', async () =>
{
  const takeovers: FakeServer['loaded'][] = [
    { digest: 'b'.repeat(64), window: 16 * K, gpuShare: 1 },
    { digest: DIGEST, window: 8 * K, gpuShare: 1 },
  ]
  for (const takeover of takeovers)
  {
    const { run, server } = calibration({
      ...furnace(QWEN38_FREE, 256 * K),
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

  const own = calibration(furnace(QWEN38_FREE, 256 * K))
  await own.run.run()
  assert.ok(own.server.loaded)
  await own.run.release()
  assert.equal(own.server.loaded, undefined)
})
