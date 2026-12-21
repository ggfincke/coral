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
import type { OllamaMessage } from '../../../src/types/inference.js'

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

// what each summary request does, in order; the last one repeats
type SummaryStep = (run: Run) => string

interface Run
{
  state: ConversationState
  coordinator: CompactionCoordinator
  controller: AbortController
  log: string[]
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

// hosted clients end the stream w/o an error once cancelled
const abortAfterText: SummaryStep = () => 'partial'

function setUp(steps: SummaryStep[], config?: CompactionConfig): Run
{
  const state = new ConversationState('system')
  const log: string[] = []
  let requests = 0
  const client = {
    async *chatStream()
    {
      const step = steps[Math.min(requests, steps.length - 1)]!
      requests++
      const content = step(run)
      yield { message: { role: 'assistant', content }, done: true }
      if (step === abortAfterText) run.controller.abort()
    },
  } as unknown as AgentInferenceClient
  const run: Run = {
    state,
    coordinator: new CompactionCoordinator(state, client, config),
    controller: new AbortController(),
    log,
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
  const automatic: Array<[string, SummaryStep, string[]]> = [
    ['success', summarize, ['start', 'summarized', 'completed']],
    ['failure', fail, ['start', 'failed: The summary request failed']],
    ['abort', abort, ['start', 'cancelled']],
    ['abort after partial text', abortAfterText, ['start', 'cancelled']],
    [
      'history changed meanwhile',
      ({ state }) =>
      {
        state.appendMessage({ role: 'user', content: 'late message' })
        return 'summary'
      },
      ['start', 'failed: The conversation changed during compaction'],
    ],
  ]
  for (const [name, step, expected] of automatic)
  {
    test(`automatic: ${name}`, async () =>
    {
      const run = setUp([step], SMALL)
      run.state.restoreMessages(turns(4, 1_000))
      await run.coordinator.compactIfNeeded({
        runtime: RUNTIME,
        signal: run.controller.signal,
        callbacks: run.callbacks,
      })
      assert.deepEqual(run.log, expected)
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
      assert.deepEqual((await hardFit(steps)).log, expected)
    })
  }
})
