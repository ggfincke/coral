// tests/agent/request/budget.test.ts
// thinking-aware response capacity and summary budget regressions

import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import {
  createRequestBudgetBreakdown,
  replyTokenLimit,
  requestBudgetCapacity,
  usefulLocalContextWindow,
} from '../../../src/agent/request/budget.js'
import { MAX_REQUEST_PROMPT_TOKENS } from '../../../src/config/context.js'

test('local thinking reserves keep a quarter of small windows up to 4k', () =>
{
  for (const [window, thinkingReserve, plainReserve] of [
    [8192, 2048, 1024],
    [16384, 4096, 2048],
    [21504, 4096, 2688],
    [65536, 8192, 8192],
    [262144, 16384, 16384],
  ] as const)
  {
    const thinking = requestBudgetCapacity(window)
    const plain = requestBudgetCapacity(window, undefined, undefined, false)
    assert.equal(thinking.responseReserve, thinkingReserve)
    assert.equal(plain.responseReserve, plainReserve)
    assert.equal(
      thinking.promptLimit,
      Math.min(MAX_REQUEST_PROMPT_TOKENS, window - thinkingReserve)
    )
    assert.equal(thinking.summaryResponseReserve, plain.summaryResponseReserve)
    assert.equal(thinking.summaryPromptLimit, plain.summaryPromptLimit)
  }
  assert.deepEqual(
    requestBudgetCapacity(200000, 32000),
    requestBudgetCapacity(200000, 32000, undefined, false)
  )
})

// a short prompt lends its unused window to the reply, a full one keeps the
// guaranteed reserve, & hosted caps never move
test('local replies borrow unused window up to 8k', () =>
{
  for (const [window, prompt, scale, expected] of [
    [8_192, 1_000, 1, 7_192],
    [8_192, 1_000, 2, 6_192],
    [8_192, 6_144, 1, 2_048],
    [24_576, 1_000, 1, 8_192],
    [24_576, 20_000, 1, 4_576],
    [24_576, 20_480, 1, 4_096],
    [65_536, 1_000, 1, 8_192],
    [65_536, 57_344, 1, 8_192],
  ] as const)
  {
    const budget = createRequestBudgetBreakdown(window, {
      storedHistory: prompt,
    })
    assert.equal(replyTokenLimit(budget, scale), expected)
  }
  const hosted = createRequestBudgetBreakdown(
    200_000,
    { storedHistory: 1_000 },
    32_000
  )
  assert.equal(replyTokenLimit(hosted, 1), 32_000)
})

// the pinned local num_ctx must let the planner fill the configured prompt cap
test('the local num_ctx pin reaches the prompt cap w/ and w/o thinking', () =>
{
  assert.equal(usefulLocalContextWindow(), 65_536)
  for (const cap of [8_192, 32_768, 65_536, 131_072])
  {
    const window = usefulLocalContextWindow(cap, false)
    assert.equal(
      requestBudgetCapacity(window, undefined, cap, false).promptLimit,
      cap
    )
  }
  for (const cap of [8_192, 14_336, 16_384, 28_000, 32_768, 131_072])
  {
    const window = usefulLocalContextWindow(cap)
    assert.equal(requestBudgetCapacity(window, undefined, cap).promptLimit, cap)
  }
  assert.equal(requestBudgetCapacity(200_000, 32_000).promptLimit, 200_000)
})
