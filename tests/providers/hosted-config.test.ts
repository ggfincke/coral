// tests/providers/hosted-config.test.ts
// verify hosted context ceilings never fall below a usable window

import { strict as assert } from 'node:assert'
import { utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { MIN_NUM_CTX } from '../../src/config/context.js'
import {
  DEFAULT_HOSTED_MAX_CONTEXT_TOKENS,
  hostedEffortLevels,
  resolveHostedSettings,
  supportedEffort,
} from '../../src/providers/config.js'
import { makeTempDirPool } from '../helpers/temp.js'

const pool = makeTempDirPool()

test('fractional and sub-minimum maxContextTokens stay usable', async (t) =>
{
  const previousKey = process.env.ANTHROPIC_API_KEY
  const previousHome = process.env.HOME
  // own the home here so a run w/o the preload cannot touch the real config
  const home = await pool.tempDir('coral-hosted-config-')
  process.env.HOME = home
  process.env.ANTHROPIC_API_KEY = 'test-key'
  t.after(() =>
  {
    if (previousKey === undefined) delete process.env.ANTHROPIC_API_KEY
    else process.env.ANTHROPIC_API_KEY = previousKey
    if (previousHome === undefined) delete process.env.HOME
    else process.env.HOME = previousHome
  })
  const path = join(home, '.coral.json')

  for (const [index, [configured, expected]] of [
    [0.5, DEFAULT_HOSTED_MAX_CONTEXT_TOKENS],
    [100, MIN_NUM_CTX],
  ].entries())
  {
    writeFileSync(
      path,
      JSON.stringify({
        providers: { anthropic: { maxContextTokens: configured } },
      })
    )
    // the config cache keys on mtime, so each value gets its own
    const stamp = new Date(Date.now() + index * 10_000)
    utimesSync(path, stamp, stamp)
    const settings = await resolveHostedSettings('anthropic')
    assert.equal(settings.maxContextTokens, expected, String(configured))
    assert.equal(settings.apiKeySource, 'ANTHROPIC_API_KEY')
  }
})

test('Google effort levels cap xhigh per model and omit Gemini 2.x', () =>
{
  assert.equal(
    supportedEffort('xhigh', hostedEffortLevels('google', 'gemini-4-carbon')),
    'high'
  )
  assert.equal(
    supportedEffort('xhigh', hostedEffortLevels('google', 'gemini-4-neon')),
    'xhigh'
  )
  assert.equal(
    supportedEffort('xhigh', hostedEffortLevels('google', 'gemini-2.5-pro')),
    undefined
  )
})
