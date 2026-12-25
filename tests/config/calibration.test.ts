// tests/config/calibration.test.ts
// tests for when a measured context window applies

import { strict as assert } from 'node:assert'
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, beforeEach, test } from 'node:test'
import {
  ACCURACY_WORKLOAD_VERSION,
  CALIBRATION_RECORD_VERSION,
  checkCalibration,
  readCalibrationRecord,
  writeCalibrationRecord,
  type CalibrationConditions,
  type CalibrationRecord,
  type CalibrationTrial,
} from '../../src/config/calibration.js'
import {
  resolvePinnedContextWindow,
  type ContextWindowResolverDependencies,
} from '../../src/config/context.js'
import {
  resolveMachineIdentity,
  resolveMemoryBudget,
} from '../../src/config/memory-budget.js'
import type { ChatRequest, ModelInfo } from '../../src/types/inference.js'
import { makeAgentEvents, makeFakeAgent } from '../helpers/agent-harness.js'
import { captureCoralHome } from '../helpers/coral-home.js'
import { withFetch } from '../helpers/fetch.js'
import { makeTempDirPool } from '../helpers/temp.js'

const MiB = 1024 ** 2
const DIGEST = 'a'.repeat(64)
const HOST = 'http://localhost:11434'
const MEASURED = 98_304
const GPU = {
  kind: 'discrete' as const,
  totalBytes: 24_576 * MiB,
  gpu: 'NVIDIA GeForce RTX 3090',
}
// dense enough that the memory estimate always lands on the 8,192 minimum
const MODEL: ModelInfo = {
  contextLength: 262_144,
  architecture: 'dense',
  blockCount: 80,
  kvHeadCount: 80,
  keyLength: 128,
  valueLength: 128,
  runner: 'llamacpp',
}

const { tempDirSync, cleanup } = makeTempDirPool({ autoCleanup: false })
const restoreCoralHome = captureCoralHome()

beforeEach(() =>
{
  process.env.CORAL_HOME = tempDirSync('coral-calibration-home-')
})

after(async () =>
{
  restoreCoralHome()
  await cleanup()
})

// a confirm trial that passes every profile on either kind of memory
function trial(window: number): CalibrationTrial
{
  return {
    window,
    kind: 'confirm',
    promptTokens: Math.floor(window * 0.9),
    lowestFreeBytes: 2_048 * MiB,
    modelShare: 0.3,
    fullyOnGpu: true,
    ok: true,
    seconds: 60,
    at: '2026-12-21T00:00:00.000Z',
  }
}

async function save(patch: Partial<CalibrationRecord> = {}): Promise<void>
{
  writeCalibrationRecord({
    version: CALIBRATION_RECORD_VERSION,
    digest: DIGEST,
    server: HOST,
    model: 'measured:latest',
    machine: await resolveMachineIdentity(GPU),
    kvCacheType: 'f16',
    ollamaVersion: '0.40.25',
    runner: 'llamacpp',
    measuredAt: '2026-12-21T00:00:00.000Z',
    trials: [trial(65_536), trial(MEASURED)],
    ...patch,
  })
}

// rewrite the only record on disk the way an older or newer Coral, or a
// damaged disk, would leave it
function rewriteRecord(edit: (text: string) => string): void
{
  const dir = join(process.env.CORAL_HOME!, 'calibration.d')
  const path = join(dir, readdirSync(dir)[0]!)
  writeFileSync(path, edit(readFileSync(path, 'utf8')))
}

// size the model & count the version probes only a record should cause
async function size(
  patch: Partial<ContextWindowResolverDependencies> = {},
  digest = DIGEST
)
{
  const model = patch.model ?? 'measured:latest'
  let probes = 0
  const resolved = await withFetch(
    () =>
    {
      probes += 1
      return Response.json({ version: '0.40.25' })
    },
    () =>
      resolvePinnedContextWindow({
        model,
        cwd: tempDirSync(),
        host: HOST,
        memory: GPU,
        showModel: async () => MODEL,
        listModels: async () => [{ name: model, size: 17e9, digest }],
        ...patch,
      })
  )
  assert.ok(resolved)
  return { ...resolved, probes }
}

test('each change since measuring is ignored, marked stale, or harmless', () =>
{
  const linux: CalibrationConditions = {
    machine: {
      platform: 'linux',
      arch: 'x64',
      memoryKind: 'discrete',
      memoryBytes: GPU.totalBytes,
      gpu: GPU.gpu,
    },
    kvCacheType: 'q8_0',
    ollamaVersion: '0.40.25',
    runner: 'llamacpp',
  }
  const mac: CalibrationConditions = {
    ...linux,
    machine: {
      platform: 'darwin',
      arch: 'arm64',
      memoryKind: 'unified',
      memoryBytes: 128 * 1024 * MiB,
      gpu: 'Apple M4 Max',
    },
  }
  const onMachine = (
    base: CalibrationConditions,
    patch: Partial<CalibrationConditions['machine']>
  ) => ({ ...base, machine: { ...base.machine, ...patch } })

  const rows: [
    string,
    CalibrationConditions,
    CalibrationConditions,
    'fresh' | 'stale' | 'ignored',
  ][] = [
    ['nothing, NVIDIA', linux, linux, 'fresh'],
    ['nothing, Mac', mac, mac, 'fresh'],
    ['known runner', linux, { ...linux, runner: 'mlx' }, 'ignored'],
    ['OS', linux, onMachine(linux, { platform: 'win32' }), 'ignored'],
    ['CPU type', linux, onMachine(linux, { arch: 'arm64' }), 'ignored'],
    ['GPU', linux, onMachine(linux, { gpu: 'RTX 4090' }), 'ignored'],
    ['VRAM', linux, onMachine(linux, { memoryBytes: 1 }), 'ignored'],
    ['Mac chip', mac, onMachine(mac, { gpu: 'Apple M5' }), 'ignored'],
    ['Mac chip unknown', mac, onMachine(mac, { gpu: '' }), 'stale'],
    ['RAM', mac, onMachine(mac, { memoryBytes: 1 }), 'ignored'],
    ['KV cache type', linux, { ...linux, kvCacheType: 'f16' }, 'ignored'],
    ['Ollama version', linux, { ...linux, ollamaVersion: '0.41.0' }, 'stale'],
    ['version unknown', linux, { ...linux, ollamaVersion: undefined }, 'stale'],
    ['runner unknown', linux, { ...linux, runner: undefined }, 'stale'],
    ['runner unmeasured', { ...linux, runner: undefined }, linux, 'stale'],
  ]
  for (const [name, record, current, status] of rows)
  {
    assert.equal(checkCalibration(record, current).status, status, name)
  }
})

test('a record follows the model digest & server, not the tag', async () =>
{
  await save()
  const used = await size()
  assert.equal(used.contextWindow, MEASURED)
  assert.equal(used.maxPromptTokens, MEASURED)
  assert.equal(used.capSource, 'measured, default profile')
  assert.equal((await size({ model: 'renamed:v2' })).contextWindow, MEASURED)

  for (const other of [
    await size({}, 'b'.repeat(64)),
    await size({ host: 'http://localhost:11500' }),
  ])
  {
    assert.equal(other.contextWindow, 8_192)
    assert.equal(other.maxPromptTokens, undefined)
    assert.equal(other.capSource, 'memory estimate')
    assert.equal(other.probes, 0)
  }
})

test('stale and ignored records say why', async () =>
{
  await save({ ollamaVersion: '0.40.20' })
  const stale = await size()
  assert.equal(stale.contextWindow, MEASURED)
  assert.match(stale.staleMeasurement ?? '', /0\.40\.20 to 0\.40\.25/)

  // the ceiling names the window, but only the measurement allowed it
  process.env.CORAL_NUM_CTX = '65536'
  try
  {
    const capped = await size()
    assert.equal(capped.contextWindow, 65_536)
    assert.equal(capped.capSource, 'CORAL_NUM_CTX')
    assert.equal(capped.staleMeasurement, stale.staleMeasurement)
  }
  finally
  {
    delete process.env.CORAL_NUM_CTX
  }

  await save({ kvCacheType: 'q8_0' })
  const ignored = await size()
  assert.equal(ignored.contextWindow, 8_192)
  assert.equal(ignored.capSource, 'memory estimate')
  assert.match(ignored.ignoredMeasurement ?? '', /kvCacheType/)
})

test('a new accuracy workload drops the accuracy cap but keeps the trials', async () =>
{
  await save({
    accuracy: {
      workloadVersion: ACCURACY_WORKLOAD_VERSION,
      scores: [{ kind: 'window', window: MEASURED, correct: 4, total: 12 }],
      capWindow: 65_536,
    },
  })
  assert.equal((await size()).contextWindow, 65_536)

  rewriteRecord((text) =>
    text.replace(
      `"workloadVersion": ${ACCURACY_WORKLOAD_VERSION}`,
      `"workloadVersion": ${ACCURACY_WORKLOAD_VERSION + 1}`
    )
  )
  assert.equal(readCalibrationRecord(DIGEST, HOST)?.accuracy, undefined)
  assert.equal((await size()).contextWindow, MEASURED)
})

test('corrupt and unknown-version records read as absent', async () =>
{
  const damage: ((text: string) => string)[] = [
    (text) => text.slice(0, -20),
    (text) => text.replace('"version": 1', '"version": 2'),
    (text) => text.replace('"fullyOnGpu": true', '"fullyOnGpu": "yes"'),
    (text) => text.replace(DIGEST, 'b'.repeat(64)),
  ]
  for (const edit of damage)
  {
    await save()
    rewriteRecord(edit)
    const resolved = await size()
    assert.equal(resolved.contextWindow, 8_192)
    assert.equal(resolved.ignoredMeasurement, undefined)
    assert.equal(resolved.probes, 0)
  }
})

test('a confirm trial counts only when its prompt filled the window', async () =>
{
  await save({
    trials: [trial(65_536), { ...trial(MEASURED), promptTokens: 100 }],
  })
  assert.equal((await size()).contextWindow, 65_536)
  await save({ trials: [{ ...trial(MEASURED), promptTokens: 0 }] })
  assert.equal((await size()).contextWindow, 8_192)
})

test('a project file cannot raise a measured window', async () =>
{
  const at = (window: number, freeMiB: number) => ({
    ...trial(window),
    lowestFreeBytes: freeMiB * MiB,
  })
  await save({ trials: [at(MEASURED, 1_300), at(131_072, 1_030)] })
  const cwd = tempDirSync('coral-calibration-project-')
  writeFileSync(
    join(cwd, '.coral.json'),
    JSON.stringify({
      ollama: { contextProfile: 'aggressive', minNumCtx: 262_144 },
      context: { maxNumCtx: 262_144, maxPromptTokens: 262_144 },
    })
  )
  const resolved = await size({ cwd })
  assert.equal(resolved.contextWindow, MEASURED)
  assert.equal(resolved.maxPromptTokens, MEASURED)
})

test('a remote server never reads a record', async () =>
{
  const host = 'http://192.168.1.20:11434'
  await save({ server: host })
  assert.ok(readCalibrationRecord(DIGEST, host))
  const resolved = await size({ host })
  assert.equal(resolved.contextWindow, 8_192)
  assert.equal(resolved.capSource, 'memory estimate from this machine')
  assert.equal(resolved.probes, 0)
})

test('subagents get the measured prompt cap & a plain numCtx does not', async () =>
{
  // the Agent probes real hardware, so the record has to name it
  await save({
    machine: await resolveMachineIdentity(await resolveMemoryBudget()),
    trials: [trial(131_072)],
  })
  const dir = tempDirSync('coral-calibration-agent-')
  writeFileSync(
    join(dir, '.coral.json'),
    JSON.stringify({ tools: { localTask: true } })
  )
  // about 70,000 tokens, over the generic 57,344 cap but under the measured one
  const prompt = 'x'.repeat(280_000)
  const requests: ChatRequest[] = []
  const { agent } = makeFakeAgent(
    dir,
    async function* (request)
    {
      requests.push(request)
      yield {
        message: {
          role: 'assistant',
          content: requests.length === 1 ? '' : 'done',
          ...(requests.length === 1
            ? {
                tool_calls: [
                  { function: { name: 'task', arguments: { prompt } } },
                ],
              }
            : {}),
        },
        done: true,
      }
    },
    {
      permissions: { task: 'always_allow' },
      inferenceClient: {
        showModel: async () => MODEL,
        listModels: async () => [{ name: 'fake-model', digest: DIGEST }],
      },
    }
  )
  try
  {
    await withFetch(
      () => Response.json({ version: '0.40.25' }),
      () => agent.run('delegate', makeAgentEvents())
    )
  }
  finally
  {
    await agent.dispose()
  }
  const child = requests[1]!
  assert.equal(child.num_ctx, 131_072)
  assert.equal(child.messages.at(-1)?.content, prompt)

  const plain = makeFakeAgent(dir, [], { numCtx: 131_072 }).agent
  const errors: string[] = []
  try
  {
    await plain.run(
      prompt,
      makeAgentEvents({ onError: (error) => errors.push(error.message) })
    )
  }
  finally
  {
    await plain.dispose()
  }
  assert.match(errors[0] ?? '', /\/57344 prompt tokens/)
})
