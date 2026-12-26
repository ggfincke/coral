// tests/agent/loop/compaction-lifecycle.test.ts
// every started compaction operation reports exactly one truthful ending

import { strict as assert } from 'node:assert'
import { describe, test } from 'node:test'
import type { AgentInferenceClient } from '../../../src/agent/inference-client.js'
import {
  CompactionCoordinator,
  type CompactionCallbacks,
} from '../../../src/agent/loop/compactor.js'
import type { RequestBudgetBreakdown } from '../../../src/agent/request/budget.js'
import type { CompactionConfig } from '../../../src/agent/state/compaction.js'
import { ConversationState } from '../../../src/agent/state/conversation.js'
import type {
  ChatRequest,
  OllamaMessage,
} from '../../../src/types/inference.js'

const RUNTIME = {
  model: 'test-model',
  contextWindow: 8_192,
  numCtx: 8_192,
  toolDefinitionTokens: 0,
}
const SMALL: CompactionConfig = {
  contextWindow: 100,
  minRecentMessages: 2,
  minMessagesForCompaction: 4,
}

type SummaryReply = string | { content: string; done_reason?: string }

// what each summary request does, in order; the last one repeats
type SummaryStep = (run: Run) => SummaryReply

interface Run
{
  state: ConversationState
  coordinator: CompactionCoordinator
  controller: AbortController
  log: string[]
  requests: ChatRequest[]
  callbacks: CompactionCallbacks
}

const summarize: SummaryStep = () => 'summary'
const fail: SummaryStep = () =>
{
  throw new Error('bad reply: "text from the conversation"')
}
const abort: SummaryStep = ({ controller }) =>
{
  controller.abort()
  return 'partial'
}
const cutAtLimit: SummaryStep = () => ({
  content: 'partial summary',
  done_reason: 'length',
})

// hosted clients end the stream w/o an error once cancelled
const abortAfterText: SummaryStep = () => 'partial'

function setUp(steps: SummaryStep[], config?: CompactionConfig): Run
{
  const state = new ConversationState('system')
  const log: string[] = []
  const requests: ChatRequest[] = []
  const client = {
    async *chatStream(request: ChatRequest)
    {
      const step = steps[Math.min(requests.length, steps.length - 1)]!
      requests.push(request)
      const reply = step(run)
      const content = typeof reply === 'string' ? reply : reply.content
      const done_reason =
        typeof reply === 'string' ? undefined : reply.done_reason
      yield {
        message: { role: 'assistant', content },
        done: true,
        ...(done_reason !== undefined ? { done_reason } : {}),
      }
      if (step === abortAfterText) run.controller.abort()
    },
  } as unknown as AgentInferenceClient
  const run: Run = {
    state,
    coordinator: new CompactionCoordinator(state, client, config),
    controller: new AbortController(),
    log,
    requests,
    callbacks: {
      onStart: () => log.push('start'),
      onResult: (result) => log.push(result.type),
      onStop: (stop) =>
        log.push(
          stop.status === 'failed' ? `failed: ${stop.error}` : stop.status
        ),
    },
  }
  return run
}

function turns(count: number, chars: number): OllamaMessage[]
{
  return Array.from({ length: count }, (_unused, index) => ({
    role: index % 2 === 0 ? ('user' as const) : ('assistant' as const),
    content: `message ${index} ${'x'.repeat(chars)}`,
  }))
}

function toolRounds(count: number, chars: number): OllamaMessage[]
{
  return Array.from({ length: count }, (_unused, index): OllamaMessage[] => [
    {
      role: 'assistant',
      content: 'y'.repeat(chars),
      tool_calls: [
        { function: { name: 'read_file', arguments: { path: `${index}` } } },
      ],
    },
    { role: 'tool', tool_name: 'read_file', content: 'z'.repeat(chars) },
  ]).flat()
}

// a rejected request that needs both the old turns & older rounds to give way
async function hardFit(steps: SummaryStep[]): Promise<Run>
{
  const run = setUp(steps)
  run.state.restoreMessages(turns(6, 4_000))
  const anchor = run.state.acceptUserMessage('active request')
  run.state.appendMessages(toolRounds(8, 4_000))
  const storedHistory = run.state.getEstimatedTokens()
  await run.coordinator
    .compactHistoryForHardFit({
      runtime: RUNTIME,
      anchor,
      budget: {
        promptTokens: storedHistory + 200,
        promptLimit: 4_000,
        categories: { storedHistory },
      } as unknown as RequestBudgetBreakdown,
      keepNewestRound: true,
      signal: run.controller.signal,
      callbacks: run.callbacks,
    })
    .catch((error: unknown) =>
    {
      if (!run.controller.signal.aborted) throw error
    })
  return run
}

describe('compaction lifecycle', () =>
{
  const automatic: Array<{
    name: string
    step: SummaryStep
    expected: string[]
    keepHistory?: boolean
  }> = [
    {
      name: 'success',
      step: summarize,
      expected: ['start', 'summarized', 'completed'],
    },
    {
      name: 'failure',
      step: fail,
      expected: ['start', 'failed: The summary request failed'],
      keepHistory: true,
    },
    {
      name: 'abort',
      step: abort,
      expected: ['start', 'cancelled'],
      keepHistory: true,
    },
    {
      name: 'abort after partial text',
      step: abortAfterText,
      expected: ['start', 'cancelled'],
      keepHistory: true,
    },
    {
      name: 'cut at the output limit',
      step: cutAtLimit,
      expected: [
        'start',
        'failed: The summary response reached its output token limit and was truncated',
      ],
      keepHistory: true,
    },
    {
      name: 'history changed meanwhile',
      step: ({ state }) =>
      {
        state.appendMessage({ role: 'user', content: 'late message' })
        return 'summary'
      },
      expected: ['start', 'failed: The conversation changed during compaction'],
    },
  ]
  for (const { name, step, expected, keepHistory } of automatic)
  {
    test(`automatic: ${name}`, async () =>
    {
      const run = setUp([step], SMALL)
      run.state.restoreMessages(turns(4, 1_000))
      const before = structuredClone(run.state.getMessages())
      await run.coordinator.compactIfNeeded({
        runtime: RUNTIME,
        signal: run.controller.signal,
        callbacks: run.callbacks,
      })
      assert.deepEqual(run.log, expected)
      assert.ok(run.requests.length > 0)
      for (const request of run.requests)
      {
        assert.equal(request.strictContext, true)
      }
      if (keepHistory) assert.deepEqual(run.state.getMessages(), before)
    })
  }

  test('pruning alone has no start and no ending', async () =>
  {
    const run = setUp([summarize], { ...SMALL, contextWindow: 20_000 })
    run.state.restoreMessages([
      { role: 'user', content: 'read the files' },
      ...toolRounds(10, 4_000),
    ])
    await run.coordinator.compactIfNeeded({
      runtime: RUNTIME,
      callbacks: run.callbacks,
    })
    assert.deepEqual(run.log, ['pruned'])
  })

  const fits: Array<[string, SummaryStep[], string[]]> = [
    [
      'several summaries',
      [summarize],
      ['pruned', 'start', 'summarized', 'summarized', 'completed'],
    ],
    [
      'rounds dropped after a failed summary',
      [fail],
      ['pruned', 'start', 'trimmed', 'trimmed', 'completed'],
    ],
    ['abort before any change', [abort], ['pruned', 'start', 'cancelled']],
    [
      'abort after a summary was stored',
      [summarize, abort],
      ['pruned', 'start', 'summarized', 'completed'],
    ],
  ]
  for (const [name, steps, expected] of fits)
  {
    test(`hard fit: ${name}`, async () =>
    {
      const run = await hardFit(steps)
      assert.deepEqual(run.log, expected)
      assert.ok(run.requests.length > 0)
      for (const request of run.requests)
      {
        assert.equal(request.strictContext, true)
      }
    })
  }
})
