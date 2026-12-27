// tests/agent/model-controls.test.ts
// regression tests for Agent idle budget and live model control changes

import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { Agent } from '../../src/agent/agent.js'
import {
  MAX_HOSTED_RESPONSE_RESERVE_TOKENS,
  MAX_SUMMARY_RESPONSE_RESERVE_TOKENS,
} from '../../src/agent/request/budget.js'
import { subagentTools } from '../../src/tools/registry.js'
import type { ChatRequest, ModelInfo } from '../../src/types/inference.js'
import {
  makeAgentEvents,
  makeFakeAgent,
  useContextFloor,
} from '../helpers/agent-harness.js'
import { makeTempDirPool } from '../helpers/temp.js'

const { tempDir } = makeTempDirPool()

test('getIdleBudget stays undefined until sized, then applies local and hosted reserves', async (t) =>
{
  await useContextFloor(t, await tempDir(), 32_768)
  const dir = await tempDir('coral-idle-budget-')
  const { agent: localAgent } = makeFakeAgent(dir, [], {
    tools: subagentTools,
    inferenceClient: {
      async showModel()
      {
        return { contextLength: 32_768, architecture: 'gemma' }
      },
    },
  })

  try
  {
    assert.equal(localAgent.getIdleBudget(), undefined)

    assert.equal(await localAgent.fetchContextWindow(), 32_768)
    const localBudget = localAgent.getIdleBudget()
    assert.ok(localBudget)
    assert.equal(localBudget.hosted, false)
    assert.equal(localBudget.contextWindow, 32_768)
    assert.equal(localBudget.responseReserve, 4_096)
    assert.equal(localBudget.promptLimit, 32_768 - 4_096)
    assert.ok(localBudget.promptTokens > 0)
    assert.equal(
      localBudget.totalTokens,
      localBudget.promptTokens + localBudget.responseReserve
    )
    assert.equal(localBudget.fits, true)
  }
  finally
  {
    await localAgent.dispose()
  }

  const hostedLimits: Record<string, ModelInfo> = {
    'anthropic/claude-big': {
      contextLength: 180_000,
      hosted: { maxOutputTokens: 128_000, nativeContextTokens: 200_000 },
    },
    'anthropic/claude-small': {
      contextLength: 100_000,
      hosted: { maxOutputTokens: 16_384, nativeContextTokens: 100_000 },
    },
  }
  const hostedAgent = new Agent('anthropic/claude-big', undefined, dir, {
    tools: subagentTools,
    inferenceClient: {
      startKeepAlive()
      {},
      async showModel(model)
      {
        const info = hostedLimits[model]
        if (!info) throw new Error(`Unknown model: ${model}`)
        return info
      },
      async listModels()
      {
        return []
      },
      chatStream()
      {
        throw new Error('chatStream must not run during idle budget checks')
      },
    },
  })

  try
  {
    assert.equal(hostedAgent.getIdleBudget(), undefined)

    assert.equal(await hostedAgent.fetchContextWindow(), 180_000)
    const cappedBudget = hostedAgent.getIdleBudget()
    assert.ok(cappedBudget)
    assert.equal(cappedBudget.hosted, true)
    assert.equal(cappedBudget.contextWindow, 180_000)
    assert.equal(cappedBudget.promptLimit, 180_000)
    assert.equal(
      cappedBudget.responseReserve,
      MAX_HOSTED_RESPONSE_RESERVE_TOKENS
    )
    assert.equal(
      cappedBudget.summaryResponseReserve,
      MAX_SUMMARY_RESPONSE_RESERVE_TOKENS
    )
    assert.equal(
      cappedBudget.totalTokens,
      cappedBudget.promptTokens + MAX_HOSTED_RESPONSE_RESERVE_TOKENS
    )
    assert.equal(
      cappedBudget.remainingContextTokens,
      cappedBudget.remainingPromptTokens
    )
    assert.equal(cappedBudget.fits, true)

    await hostedAgent.configureModel(
      'anthropic/claude-small',
      {},
      new AbortController().signal
    )
    const smallerBudget = hostedAgent.getIdleBudget()
    assert.ok(smallerBudget)
    assert.equal(smallerBudget.hosted, true)
    assert.equal(smallerBudget.contextWindow, 100_000)
    assert.equal(smallerBudget.promptLimit, 100_000)
    assert.equal(smallerBudget.responseReserve, 16_384)
  }
  finally
  {
    await hostedAgent.dispose()
  }
})

test('configureModel switches the model sent on the next turn', async () =>
{
  const dir = await tempDir('coral-switch-model-')
  const models: string[] = []
  const { agent } = makeFakeAgent(
    dir,
    async function* (request)
    {
      models.push(request.model)
      yield { message: { role: 'assistant', content: 'ok' }, done: true }
    },
    { tools: subagentTools }
  )
  try
  {
    assert.equal(agent.getModel(), 'fake-model')
    await agent.configureModel('other-model', {}, new AbortController().signal)
    await agent.run('one turn', makeAgentEvents())
    assert.equal(agent.getModel(), 'other-model')
    assert.deepEqual(models, ['other-model'])
  }
  finally
  {
    await agent.dispose()
  }
})

test('configureModel applies thinkingValues, resets false to auto, and retains config on unsupported values', async () =>
{
  const dir = await tempDir('coral-thinking-controls-')
  const requests: ChatRequest[] = []
  const { agent } = makeFakeAgent(
    dir,
    async function* (request)
    {
      requests.push(request)
      yield {
        message: { role: 'assistant', content: 'ok' },
        done: true,
      }
    },
    {
      tools: subagentTools,
      inferenceClient: {
        async showModel()
        {
          return {
            contextLength: 8_192,
            architecture: 'gemma',
            thinkingValues: ['true', 'false', 'low'],
          }
        },
      },
    }
  )

  try
  {
    const signal = new AbortController().signal

    await agent.configureModel('fake-model', { thinking: false }, signal)
    assert.deepEqual(agent.getModelControls(), {
      thinking: false,
      contextProfile: undefined,
      thinkingChoices: ['true', 'false', 'low'],
      profileChoices: [],
      native: 8_192,
    })
    assert.equal(agent.getIdleBudget()?.responseReserve, 1_024)

    await agent.run('turn 1', makeAgentEvents())
    assert.equal(requests.at(-1)?.think, false)

    await assert.rejects(
      () => agent.configureModel('fake-model', { thinking: 'high' }, signal),
      /Unsupported thinking value/
    )
    assert.deepEqual(agent.getModelControls(), {
      thinking: false,
      contextProfile: undefined,
      thinkingChoices: ['true', 'false', 'low'],
      profileChoices: [],
      native: 8_192,
    })

    await agent.run('turn 2', makeAgentEvents())
    assert.equal(requests.at(-1)?.think, false)

    // omitting thinking resets back to the agent's default thinking mode
    await agent.configureModel('fake-model', {}, signal)
    assert.deepEqual(agent.getModelControls(), {
      thinking: undefined,
      contextProfile: undefined,
      thinkingChoices: ['true', 'false', 'low'],
      profileChoices: [],
      native: 8_192,
    })
    assert.equal(agent.getIdleBudget()?.responseReserve, 2_048)

    await agent.run('turn 3', makeAgentEvents())
    assert.equal(requests.at(-1)?.think, true)
  }
  finally
  {
    await agent.dispose()
  }
})

test('configureModel rejects a smaller local window that cannot fit history and preserves state', async (t) =>
{
  await useContextFloor(t, await tempDir(), 65_536)
  const dir = await tempDir('coral-window-overflow-')
  const keepAliveCalls: string[] = []
  const models: Record<string, ModelInfo> = {
    'large-local': {
      contextLength: 65_536,
      architecture: 'gemma',
      thinkingValues: ['true', 'false'],
    },
    'small-local': {
      contextLength: 8_192,
      architecture: 'gemma',
      thinkingValues: ['true', 'false', 'low'],
    },
  }

  const agent = new Agent('large-local', 'http://localhost:11434', dir, {
    tools: subagentTools,
    inferenceClient: {
      startKeepAlive(model)
      {
        keepAliveCalls.push(model)
      },
      async showModel(model)
      {
        const info = models[model]
        if (!info) throw new Error(`Unknown model: ${model}`)
        return info
      },
      async listModels()
      {
        return [
          { name: 'large-local', size: 0, modified_at: '' },
          { name: 'small-local', size: 0, modified_at: '' },
          { name: 'nomic-embed-text:latest', size: 0, modified_at: '' },
        ]
      },
      async *chatStream()
      {
        yield {
          message: { role: 'assistant', content: 'b'.repeat(20_000) },
          done: true,
        }
      },
    },
  })

  try
  {
    const signal = new AbortController().signal
    await agent.configureModel('large-local', { thinking: false }, signal)
    // ~9,000 tokens fits in 65,536 but exceeds an 8,192 local prompt limit
    await agent.run('a'.repeat(16_000), makeAgentEvents())

    const beforeMessages = agent.getMessages()
    const beforeControls = agent.getModelControls()
    const beforeIdleBudget = agent.getIdleBudget()
    const beforeAcceptedBudget = agent.getLastAcceptedRequestBudget()
    assert.ok(beforeAcceptedBudget)

    await assert.rejects(
      () => agent.configureModel('small-local', { thinking: 'low' }, signal),
      /Start a new session, then retry/
    )

    assert.equal(agent.getModel(), 'large-local')
    assert.equal(await agent.fetchContextWindow(), 65_536)
    assert.deepEqual(agent.getModelControls(), beforeControls)
    assert.deepEqual(agent.getMessages(), beforeMessages)
    assert.deepEqual(agent.getIdleBudget(), beforeIdleBudget)
    assert.deepEqual(agent.getLastAcceptedRequestBudget(), beforeAcceptedBudget)
    assert.equal(keepAliveCalls.includes('small-local'), false)
  }
  finally
  {
    await agent.dispose()
  }
})

test('launch levels reset on changes and clearing, while --no-think stays locked', async (t) =>
{
  const cwd = await tempDir()
  const signal = new AbortController().signal
  const inferenceClient = {
    showModel: async () => ({
      contextLength: 8192,
      architecture: 'gemma',
      thinkingValues: ['false', 'true', 'xhigh'],
    }),
  }
  const { agent, streams } = makeFakeAgent(cwd, [], {
    think: 'xhigh',
    inferenceClient,
  })
  t.after(() => agent.dispose())
  await agent.fetchContextWindow()
  await assert.rejects(
    agent.configureModel('other', { thinking: 'low' }, signal),
    /Unsupported thinking/
  )
  assert.equal(agent.getModelControls().thinking, 'xhigh')
  await agent.configureModel('other', {}, signal)
  assert.equal(agent.getModelControls().thinking, undefined)
  await agent.configureModel('other', { thinking: false }, signal)
  agent.clearHistory()
  assert.equal(agent.getModelControls().thinking, undefined)
  await agent.fetchContextWindow()
  assert.equal(streams(), 0)
  const locked = makeFakeAgent(cwd, [], { think: false, inferenceClient }).agent
  t.after(() => locked.dispose())
  await locked.configureModel('other', {}, signal)
  locked.resetSessionMetrics()
  assert.equal(locked.getModelControls().thinkingLocked, true)
  await assert.rejects(
    locked.configureModel('other', { thinking: 'xhigh' }, signal),
    /--no-think/
  )
})
