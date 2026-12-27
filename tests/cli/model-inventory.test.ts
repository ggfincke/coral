// tests/cli/model-inventory.test.ts
// regression tests for model inventory and bounded detail inspection

import { strict as assert } from 'node:assert'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, beforeEach, test } from 'node:test'
import {
  CALIBRATION_RECORD_VERSION,
  writeCalibrationRecord,
  type CalibrationTrial,
} from '../../src/config/calibration.js'
import { resolveMachineIdentity } from '../../src/config/memory-budget.js'
import {
  collectModelDetails,
  collectModelInventory,
  MAX_MODEL_DETAILS_BATCH,
} from '../../src/inventory/models.js'
import { parseOllamaThinkingMetadata } from '../../src/ollama/metadata.js'
import type { ModelInfo } from '../../src/types/inference.js'
import { captureCoralHome } from '../helpers/coral-home.js'
import { withFetch } from '../helpers/fetch.js'
import { makeTempDirPool } from '../helpers/temp.js'

const MiB = 1024 ** 2
const HOST = 'http://localhost:11434'
const DIGEST = 'a'.repeat(64)
const GPU = {
  kind: 'discrete' as const,
  totalBytes: 24_576 * MiB,
  gpu: 'NVIDIA GeForce RTX 3090',
}
const DENSE_MODEL: ModelInfo = {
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
  process.env.CORAL_HOME = tempDirSync('coral-inventory-home-')
})

after(async () =>
{
  restoreCoralHome()
  await cleanup()
})

function confirmedTrial(window: number, freeMiB: number): CalibrationTrial
{
  return {
    window,
    kind: 'confirm',
    promptTokens: Math.floor(window * 0.9),
    lowestFreeBytes: freeMiB * MiB,
    modelShare: 0.3,
    fullyOnGpu: true,
    ok: true,
    seconds: 30,
    at: '2026-12-22T00:00:00.000Z',
  }
}

test('collectModelDetails honors calibrated profile limits and collapses colliding ceilings', async () =>
{
  writeCalibrationRecord({
    version: CALIBRATION_RECORD_VERSION,
    digest: DIGEST,
    server: HOST,
    model: 'calibrated:latest',
    machine: await resolveMachineIdentity(GPU),
    kvCacheType: 'f16',
    ollamaVersion: '0.40.25',
    runner: 'llamacpp',
    measuredAt: '2026-12-22T00:00:00.000Z',
    trials: [
      confirmedTrial(32_768, 1_600),
      confirmedTrial(65_536, 1_300),
      confirmedTrial(98_304, 1_050),
    ],
  })

  const fetchedUrls: string[] = []
  const inspect = (cwd: string) =>
    withFetch(
      (input) =>
      {
        const url = String(input)
        fetchedUrls.push(url)
        assert.equal(url, `${HOST}/api/version`)
        return Response.json({ version: '0.40.25' })
      },
      () =>
        collectModelDetails({
          names: ['calibrated:latest'],
          cwd,
          host: HOST,
          memory: GPU,
          listOllamaModels: async () => [
            { name: 'calibrated:latest', size: 17e9, digest: DIGEST },
          ],
          showOllamaMetadata: async () => ({
            info: DENSE_MODEL,
            thinking: parseOllamaThinkingMetadata({
              values: ['xhigh', 'off', false, 'other', 'high', true],
              default: 'off',
            }),
          }),
          readRunning: async () => [
            {
              name: 'calibrated:latest',
              digest: DIGEST,
              contextLength: 65_536,
              sizeBytes: 18e9,
              gpuBytes: 18e9,
            },
          ],
        })
    )

  const uncapped = await inspect(tempDirSync('coral-inv-uncapped-'))
  assert.equal(uncapped.models.length, 1)
  assert.deepEqual(uncapped.models[0], {
    name: 'calibrated:latest',
    digest: DIGEST,
    window: 65_536,
    native: 262_144,
    provenance: 'measured',
    loaded: true,
    loadedWindow: 65_536,
    vramBytes: 18e9,
    profiles: ['safe', 'default', 'aggressive'],
    profileWindows: { safe: 32_768, default: 65_536, aggressive: 98_304 },
    thinking: ['xhigh', 'false', 'high', 'true'],
    thinkingDefault: 'false',
  })

  const midCappedDir = tempDirSync('coral-inv-midcap-')
  writeFileSync(
    join(midCappedDir, '.coral.json'),
    JSON.stringify({ context: { maxNumCtx: 65_536 } })
  )
  const midCapped = await inspect(midCappedDir)
  assert.equal(midCapped.models[0]?.window, 65_536)
  assert.deepEqual(midCapped.models[0]?.profiles, ['safe', 'default'])

  const tightCappedDir = tempDirSync('coral-inv-tightcap-')
  writeFileSync(
    join(tightCappedDir, '.coral.json'),
    JSON.stringify({ context: { maxNumCtx: 32_768 } })
  )
  const tightCapped = await inspect(tightCappedDir)
  assert.equal(tightCapped.models[0]?.window, 32_768)
  assert.equal(tightCapped.models[0]?.reason, 'context.maxNumCtx')
  assert.deepEqual(tightCapped.models[0]?.profiles, ['default'])

  assert.equal(fetchedUrls.length, 3)
  assert.ok(fetchedUrls.every((url) => url.endsWith('/api/version')))
})

test('inventory and details never choose a hosted default during an Ollama outage', async () =>
{
  const unexpectedFetch = (input: Parameters<typeof fetch>[0]) =>
  {
    throw new Error(`Unexpected network call: ${String(input)}`)
  }

  await withFetch(unexpectedFetch, async () =>
  {
    const inventory = await collectModelInventory({
      host: HOST,
      listModelsByBackend: async () => ({
        backends: {
          ollama: false,
          openai: true,
          anthropic: true,
          google: false,
        },
        models: [
          { name: 'anthropic/claude-sonnet-4-6' },
          { name: 'openai/gpt-5.4' },
        ],
      }),
      readRunning: async () =>
      {
        throw new Error('connect ECONNREFUSED')
      },
    })

    assert.equal(inventory.preferredModel, undefined)
    assert.deepEqual(inventory.backends, {
      ollama: false,
      openai: true,
      anthropic: true,
      google: false,
    })
    assert.deepEqual(
      inventory.models.map((entry) => entry.name),
      ['anthropic/claude-sonnet-4-6', 'openai/gpt-5.4']
    )
    for (const entry of inventory.models)
    {
      assert.ok(entry.effort)
      assert.equal(entry.loaded, undefined)
    }

    let showOllamaCalls = 0
    const details = await collectModelDetails({
      names: ['local-down:latest', 'anthropic/claude-sonnet-4-6'],
      cwd: tempDirSync('coral-inv-outage-'),
      host: HOST,
      memory: GPU,
      listOllamaModels: async () =>
      {
        throw new Error('connect ECONNREFUSED')
      },
      readRunning: async () => undefined,
      showOllamaMetadata: async () =>
      {
        showOllamaCalls += 1
        throw new Error('showOllamaMetadata must not run when Ollama is down')
      },
      showHostedModel: async () => ({
        contextLength: 200_000,
        hosted: { maxOutputTokens: 64_000, nativeContextTokens: 200_000 },
      }),
    })

    assert.equal(showOllamaCalls, 0)
    assert.equal(details.preferredModel, undefined)
    assert.deepEqual(details.backends, {
      ollama: false,
      openai: false,
      anthropic: true,
      google: false,
    })
    assert.deepEqual(details.models[0], {
      name: 'local-down:latest',
      provenance: 'unavailable',
      reason: 'connect ECONNREFUSED',
    })
    assert.equal(details.models[1]?.name, 'anthropic/claude-sonnet-4-6')
    assert.equal(details.models[1]?.window, 200_000)
    assert.equal(details.models[1]?.native, 200_000)
    assert.ok(details.models[1]?.effort)
  })
})

test('collectModelDetails bounds batch size and concurrency without triggering generation', async () =>
{
  const chatNames = Array.from(
    { length: MAX_MODEL_DETAILS_BATCH + 8 },
    (_, index) => `model-${index}:latest`
  )
  const rawNames = [
    '',
    '   ',
    'nomic-embed-text:latest',
    ' model-0:latest ',
    ...chatNames,
    'model-1:latest',
  ]

  let inFlight = 0
  let maxInFlight = 0
  const inspected: string[] = []

  const details = await withFetch(
    (input) =>
    {
      throw new Error(`Unexpected network call: ${String(input)}`)
    },
    () =>
      collectModelDetails({
        names: rawNames,
        cwd: tempDirSync('coral-inv-bounded-'),
        host: HOST,
        memory: GPU,
        listOllamaModels: async () =>
          chatNames.map((name) => ({ name, size: 0, modified_at: '' })),
        readRunning: async () => [],
        showOllamaMetadata: async (model) =>
        {
          inFlight += 1
          maxInFlight = Math.max(maxInFlight, inFlight)
          inspected.push(model)
          try
          {
            await new Promise((resolve) => setTimeout(resolve, 5))
            return { info: { contextLength: 16_384, architecture: 'gemma' } }
          }
          finally
          {
            inFlight -= 1
          }
        },
      })
  )

  assert.equal(details.models.length, MAX_MODEL_DETAILS_BATCH)
  assert.equal(details.models[0]?.name, 'nomic-embed-text:latest')
  assert.equal(details.models[0]?.provenance, 'unavailable')
  assert.equal(inspected.includes('nomic-embed-text:latest'), false)
  assert.equal(inspected.length, MAX_MODEL_DETAILS_BATCH - 1)
  assert.equal(new Set(details.models.map((entry) => entry.name)).size, 32)
  assert.ok(maxInFlight > 1, `expected concurrent lookups, got ${maxInFlight}`)
  assert.ok(
    maxInFlight <= 4,
    `expected concurrency bounded at 4, got ${maxInFlight}`
  )
})
