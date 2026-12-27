// tests/providers/session-cost.test.ts
// protect provider billing math and complete session inference accounting

import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import type { Response as OpenAIResponse } from 'openai/resources/responses/responses'
import type { BetaMessage } from '@anthropic-ai/sdk/resources/beta/messages/messages'
import { billingUsageFrom as openAIUsage } from '../../src/providers/openai/wire.js'
import { billingUsageFrom as anthropicUsage } from '../../src/providers/anthropic/wire.js'
import { estimateRequestCost } from '../../src/providers/pricing.js'
import {
  SessionCostTracker,
  SessionInferenceClient,
} from '../../src/agent/session-cost.js'
import type { AgentInferenceClient } from '../../src/agent/inference-client.js'
import { Agent } from '../../src/agent/agent.js'
import { taskTool } from '../../src/tools/task.js'
import { requestSessionTitle } from '../../src/tui/session/agent-session.js'
import type { BillingUsage } from '../../src/types/session-cost.js'
import type { ChatResponse } from '../../src/types/inference.js'
import { makeAgentEvents } from '../helpers/agent-harness.js'
import { makeTempDirPool } from '../helpers/temp.js'
import { withFetch } from '../helpers/fetch.js'

const { tempDir } = makeTempDirPool()
const openAIResponse = {
  id: 'resp_fixture',
  model: 'gpt-6.1-sol',
  object: 'response',
  status: 'completed',
  output: [],
  service_tier: 'default',
  usage: {
    input_tokens: 1000,
    output_tokens: 50,
    total_tokens: 1050,
    input_tokens_details: {
      cached_tokens: 200,
      cache_write_tokens: 300,
      cache_write_tokens_details: { ttl_30m_tokens: 200, ttl_12h_tokens: 100 },
    },
    output_tokens_details: { reasoning_tokens: 20 },
  },
} as unknown as OpenAIResponse
const anthropicMessage = {
  id: 'msg_fixture',
  type: 'message',
  role: 'assistant',
  model: 'claude-opus-5-5',
  content: [],
  stop_reason: 'end_turn',
  stop_sequence: null,
  usage: {
    input_tokens: 500,
    output_tokens: 50,
    cache_read_input_tokens: 200,
    cache_creation_input_tokens: 300,
    cache_creation: {
      ephemeral_5m_input_tokens: 200,
      ephemeral_1h_input_tokens: 100,
    },
    service_tier: 'standard',
    speed: 'standard',
  },
} as unknown as BetaMessage

function near(actual: number | undefined, expected: number): void
{
  assert.ok(
    actual !== undefined && Math.abs(actual - expected) < 1e-12,
    `${actual} != ${expected}`
  )
}

function transport(
  stream: AgentInferenceClient['chatStream']
): AgentInferenceClient
{
  return {
    startKeepAlive()
    {},
    showModel: async () => ({
      contextLength: 200_000,
      hosted: { maxOutputTokens: 1000 },
    }),
    listModels: async () => [],
    chatStream: stream,
  }
}

function billed(usage: BillingUsage): ChatResponse
{
  return {
    message: { role: 'assistant', content: '' },
    done: false,
    billingUsage: usage,
  }
}

test('billing normalization prices cache lifetimes and inclusive output without double counting', () =>
{
  const openai = openAIUsage(openAIResponse)!
  const anthropic = anthropicUsage(anthropicMessage)
  assert.deepEqual(openai, {
    model: 'openai/gpt-6.1-sol',
    serviceTier: 'default',
    inputTokens: 500,
    outputTokens: 50,
    cacheReadTokens: 200,
    cacheWriteShortTokens: 200,
    cacheWriteLongTokens: 100,
  })
  near(estimateRequestCost(openai), 0.00252)
  near(estimateRequestCost(anthropic), 0.00484)
  near(estimateRequestCost({ ...openai, serviceTier: 'fast' }), 0.00504)
  near(
    estimateRequestCost({
      ...openai,
      inputTokens: 272001,
      cacheReadTokens: 0,
      cacheWriteShortTokens: 0,
      cacheWriteLongTokens: 0,
      outputTokens: 100,
    }),
    1.089504
  )
  near(
    estimateRequestCost({
      ...anthropic,
      model: 'anthropic/claude-haiku-5-5',
      inputTokens: 100001,
      cacheReadTokens: 0,
      cacheWriteShortTokens: 0,
      cacheWriteLongTokens: 0,
      outputTokens: 100,
    }),
    0.0502505
  )
  assert.equal(
    estimateRequestCost({ ...openai, model: 'openai/gpt-future' }),
    undefined
  )
  assert.equal(
    estimateRequestCost({ ...openai, serviceTier: 'unknown' }),
    undefined
  )
  const helium: BillingUsage = {
    model: 'google/gemini-helium',
    serviceTier: 'standard',
    inputTokens: 1_000,
    cacheReadTokens: 2_000,
    cacheWriteShortTokens: 0,
    cacheWriteLongTokens: 0,
    outputTokens: 400,
  }
  near(estimateRequestCost(helium), 0.005025)
  near(
    estimateRequestCost({
      ...helium,
      model: 'google/gemini-3.1-pro-preview',
      inputTokens: 150_000,
      cacheReadTokens: 50_000,
      outputTokens: 1_000,
    }),
    0.322
  )
  near(
    estimateRequestCost({
      ...helium,
      model: 'google/gemini-3.1-pro-preview',
      inputTokens: 150_001,
      cacheReadTokens: 50_000,
      outputTokens: 1_000,
    }),
    0.638004
  )
  assert.equal(
    estimateRequestCost({ ...helium, model: 'google/gemini-future' }),
    undefined
  )
})

test('the session boundary records unknown usage, unpriced models, and known rejection separately', async () =>
{
  const costs = new SessionCostTracker()
  const usage = openAIUsage(openAIResponse)!
  const client = new SessionInferenceClient(
    transport(async function* (request)
    {
      if (request.model.endsWith('reject'))
      {
        yield {
          message: { role: 'assistant', content: '' },
          done: false,
          billingRejected: true,
        }
        throw new Error('rejected')
      }
      if (request.model.endsWith('interrupt'))
      {
        yield {
          message: { role: 'assistant', content: 'partial' },
          done: false,
        }
        throw new Error('connection interrupted')
      }
      yield {
        ...billed({ ...usage, model: request.model }),
        done: true,
        message: { role: 'assistant', content: 'answer' },
      }
    }),
    costs
  )
  const run = async (model: string) =>
  {
    const chunks: ChatResponse[] = []
    for await (const chunk of client.chatStream({ model, messages: [] }))
      chunks.push(chunk)
    return chunks
  }
  assert.equal((await run('openai/gpt-6.1-sol'))[0]!.message.content, 'answer')
  await run('openai/gpt-future')
  await assert.rejects(run('openai/interrupt'), /interrupted/)
  await assert.rejects(run('openai/reject'), /rejected/)
  await run('local-model')
  const snapshot = costs.snapshot()
  assert.equal(snapshot.entries.length, 3)
  assert.equal(snapshot.entries[1]!.unpricedRequests, 1)
  assert.equal(snapshot.entries[2]!.missingUsageRequests, 1)
  near(snapshot.entries[0]!.usd, 0.00252)
})

// load both SDKs only inside withFetch so even a captured fetch stays offline
async function hostedClients()
{
  const { OpenAIClient } = await import('../../src/providers/openai/client.js')
  const { AnthropicClient } =
    await import('../../src/providers/anthropic/client.js')
  const settings = {
    apiKey: 'test-key',
    apiKeySource: 'TEST_API_KEY',
    effort: 'high' as const,
    maxContextTokens: 200_000,
  }
  return {
    openai: new OpenAIClient(settings),
    anthropic: new AnthropicClient(settings),
  }
}

function eventStream(events: readonly { type: string }[]): Response
{
  const text = events
    .map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
    .join('')
  return new Response(text, {
    headers: { 'content-type': 'text/event-stream' },
  })
}

test('hosted adapters emit text deltas before completion and recover missing OpenAI text once', async () =>
{
  const completed = {
    type: 'response.completed',
    response: {
      ...openAIResponse,
      output: [
        {
          type: 'message',
          id: 'msg_1',
          role: 'assistant',
          status: 'completed',
          content: [{ type: 'output_text', text: 'hello', annotations: [] }],
        },
      ],
    },
  }
  const deltas = ['he', 'llo']
  const openai = deltas.map((delta) => ({
    type: 'response.output_text.delta',
    output_index: 0,
    content_index: 0,
    item_id: 'msg_1',
    delta,
  }))
  const anthropic = [
    {
      type: 'message_start',
      message: { ...anthropicMessage, stop_reason: null },
    },
    {
      type: 'content_block_start',
      index: 0,
      content_block: { type: 'text', text: '' },
    },
    ...deltas.map((text) => ({
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'text_delta', text },
    })),
    { type: 'content_block_stop', index: 0 },
    {
      type: 'message_delta',
      delta: { stop_reason: 'end_turn', stop_sequence: null },
      usage: { output_tokens: 50 },
    },
    { type: 'message_stop' },
  ]
  for (const [provider, model, events, expected] of [
    ['openai', openAIResponse.model, [...openai, completed], deltas],
    ['anthropic', anthropicMessage.model, anthropic, deltas],
    ['openai', openAIResponse.model, [completed], ['hello']],
  ] as const)
  {
    await withFetch(
      () => eventStream(events),
      async () =>
      {
        const client = (await hostedClients())[provider]
        const chunks: ChatResponse[] = []
        for await (const chunk of client.chatStream({ model, messages: [] }))
          chunks.push(chunk)
        assert.equal(chunks.at(-1)?.done, true)
        assert.equal(chunks.at(-1)?.message.content, '')
        const beforeDone = chunks.slice(0, -1)
        assert.ok(beforeDone.every((chunk) => !chunk.done))
        assert.deepEqual(
          beforeDone.map((chunk) => chunk.message.content).filter(Boolean),
          expected,
          provider
        )
      }
    )
  }
})

test('real SDK adapters account for a paid refusal before reporting semantic errors', async () =>
{
  const openai = {
    ...openAIResponse,
    output: [
      {
        type: 'message',
        id: 'msg_refusal',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'refusal', refusal: 'fixture refusal' }],
      },
    ],
  }
  const anthropic = { ...anthropicMessage, stop_reason: 'refusal' }
  await withFetch(
    (input) =>
    {
      const isOpenAI = String(input).includes('api.openai.com')
      const events = isOpenAI
        ? [
            {
              type: 'response.created',
              response: { ...openai, output: [], status: 'in_progress' },
            },
            { type: 'response.completed', response: openai },
          ]
        : [
            {
              type: 'message_start',
              message: { ...anthropic, stop_reason: null },
            },
            {
              type: 'message_delta',
              delta: { stop_reason: 'refusal', stop_sequence: null },
              usage: { output_tokens: 50 },
            },
            { type: 'message_stop' },
          ]
      return eventStream(events)
    },
    async () =>
    {
      const clients = await hostedClients()
      for (const [model, raw, expected] of [
        ['openai/gpt-6.1-sol', clients.openai, 0.00252],
        ['anthropic/claude-opus-5-5', clients.anthropic, 0.00484],
      ] as const)
      {
        const costs = new SessionCostTracker()
        const routed = new SessionInferenceClient(
          transport(async function* (request, signal)
          {
            yield* raw.chatStream(
              { ...request, model: request.model.split('/')[1]! },
              signal
            )
          }),
          costs
        )
        await assert.rejects(async () =>
        {
          for await (const chunk of routed.chatStream({ model, messages: [] }))
            void chunk
        }, /refus|declined/)
        near(costs.snapshot().entries[0]!.usd, expected)
        assert.equal(costs.snapshot().entries[0]!.missingUsageRequests, 0)
      }
    }
  )
})

test('main rounds, borrowed subagents, compaction, and titles charge the primary exactly once', async () =>
{
  const cwd = await tempDir('coral-cost-accounting-')
  let requests = 0
  const usage = anthropicUsage(anthropicMessage)
  const client = transport(async function* ()
  {
    requests++
    yield billed(usage)
    if (requests === 1)
    {
      yield {
        message: {
          role: 'assistant',
          content: '',
          tool_calls: [
            {
              function: {
                name: 'task',
                arguments: { prompt: 'inspect fixture' },
              },
            },
          ],
        },
        done: true,
      }
    }
    else
      yield {
        message: { role: 'assistant', content: 'Fixture summary' },
        done: true,
      }
  })
  const agent = new Agent('anthropic/claude-opus-5-5', undefined, cwd, {
    inferenceClient: client,
    tools: [taskTool],
    mcpMode: 'off',
    permissions: { task: 'always_allow' },
    verifyEdits: false,
  })
  try
  {
    await agent.run('research fixture', makeAgentEvents())
    assert.equal(requests, 3)
    near(agent.getSessionCost().entries[0]!.usd, 3 * 0.00484)
    agent.restoreMessages(
      Array.from({ length: 6 }, (_, index) => [
        { role: 'user' as const, content: `question ${index}` },
        { role: 'assistant' as const, content: `answer ${index}` },
      ]).flat()
    )
    assert.equal((await agent.forceCompact())?.type, 'summarized')
    assert.equal(
      await requestSessionTitle(
        agent.getSessionInferenceClient(),
        agent.getModel(),
        { user: 'question', assistant: 'answer' }
      ),
      'Fixture summary'
    )
    assert.equal(requests, 5)
    assert.equal(agent.getSessionCost().entries[0]!.requests, 5)
    near(agent.getSessionCost().entries[0]!.usd, 5 * 0.00484)
  }
  finally
  {
    await agent.dispose()
  }
})
