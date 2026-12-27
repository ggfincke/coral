// tests/agent/long-turn-compaction.test.ts
// in-turn compaction and prompt calibration for turns that outgrow the window

import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import type { ModelRequestMessage } from '../../src/types/inference.js'
import {
  makeAgentEvents,
  makeFakeAgent,
  type FakeChunk,
} from '../helpers/agent-harness.js'
import { makeTempDirPool } from '../helpers/temp.js'

const { tempDir } = makeTempDirPool()

const CONTEXT_WINDOW = 8_192
// the turn died near round 47 when only earlier history could be compacted
const ROUNDS = 90
const REQUEST = `Implement the assignment. ${'Follow the handout closely. '.repeat(40)}`
const THINKING =
  'Let me look at the next directory in the project to see what is there.'

function reply(content: string): FakeChunk
{
  return { message: { role: 'assistant', content }, done: true }
}

function toolRound(round: number): FakeChunk
{
  return {
    message: {
      role: 'assistant',
      content: '',
      thinking: THINKING,
      tool_calls: [
        {
          function: {
            name: 'bash',
            arguments: {
              command: `echo "checking directory ${round} of the assignment" && echo round-${round}-end`,
            },
          },
        },
      ],
    },
    done: true,
  }
}

interface LongTurn
{
  status: string
  requests: ModelRequestMessage[][]
  summaryRequests: number
}

// drive one turn through ROUNDS tool rounds, then a final answer
async function runLongTurn(summary: () => FakeChunk): Promise<LongTurn>
{
  const dir = await tempDir('coral-long-turn-')
  const requests: ModelRequestMessage[][] = []
  let summaryRequests = 0
  const { agent } = makeFakeAgent(
    dir,
    async function* (request)
    {
      if (!request.tools)
      {
        summaryRequests++
        const summaryText = request.messages
          .map((message) => message.content)
          .join('\n')
        assert.match(summaryText, /real request/)
        assert.doesNotMatch(summaryText, /Implement the assignment/)
        yield summary()
        return
      }
      requests.push(structuredClone(request.messages))
      yield requests.length > ROUNDS
        ? reply('done')
        : toolRound(requests.length)
    },
    { numCtx: CONTEXT_WINDOW }
  )
  const outcome = await agent.run(
    { content: REQUEST, userGoal: 'real request' },
    makeAgentEvents({ onError()
    {} })
  )
  await agent.dispose()
  return { status: outcome.status, requests, summaryRequests }
}

// every call must be answered in place, & no result may lose its call
function assertPairedRounds(messages: readonly ModelRequestMessage[]): void
{
  let pending = 0
  for (const message of messages)
  {
    if (message.role === 'tool')
    {
      assert.ok(pending > 0, 'a tool result lost its call')
      pending--
      continue
    }
    assert.equal(pending, 0, 'a tool call lost its result')
    pending = message.tool_calls?.length ?? 0
  }
  assert.equal(pending, 0, 'the newest call lost its result')
}

test('a turn longer than the window completes on its request and newest rounds', async () =>
{
  const turn = await runLongTurn(() => reply('Read the first directories.'))

  assert.equal(turn.status, 'completed')
  assert.equal(turn.requests.length, ROUNDS + 1)
  assert.ok(turn.summaryRequests > 0)
  // rewriting mid-history every round would throw the prompt cache away
  assert.ok(turn.summaryRequests < ROUNDS / 10)

  const final = turn.requests.at(-1)!
  assert.equal(final[1]!.role, 'user')
  assert.ok(final[1]!.content.startsWith(REQUEST))
  assert.match(final[2]!.content, /Read the first directories\./)
  for (const round of [ROUNDS - 1, ROUNDS])
  {
    const index = final.findIndex((message) =>
      JSON.stringify(message.tool_calls ?? []).includes(`round-${round}-end`)
    )
    assert.ok(index > 2, `round ${round} left the final request`)
    assert.match(final[index + 1]!.content, new RegExp(`round-${round}-end`))
  }
})

test('in-turn compaction keeps every tool call with its results', async () =>
{
  const turn = await runLongTurn(() => reply('Read the first directories.'))

  assert.ok(turn.summaryRequests > 0)
  for (const request of turn.requests) assertPairedRounds(request)
})

test('a failing or empty summary drops older rounds and the turn proceeds', async (t) =>
{
  const summaries: Record<string, () => FakeChunk> = {
    failing: () =>
    {
      throw new Error('summarizer unavailable')
    },
    empty: () => reply(''),
  }
  for (const [name, summary] of Object.entries(summaries))
  {
    await t.test(name, async () =>
    {
      const turn = await runLongTurn(summary)

      assert.equal(turn.status, 'completed')
      assert.equal(turn.requests.length, ROUNDS + 1)
      const final = turn.requests.at(-1)!
      assert.ok(final[1]!.content.startsWith(REQUEST))
      assertPairedRounds(final)
    })
  }
})

test('a high prompt count tightens later budgets and lower ones ease them back', async () =>
{
  const dir = await tempDir('coral-prompt-scale-')
  let ratio = 1
  const { agent } = makeFakeAgent(
    dir,
    async function* ()
    {
      const { promptTokens } = agent.getLastRequestBudget()!
      yield {
        ...reply('Hello.'),
        prompt_eval_count: Math.ceil(promptTokens * ratio),
      }
    },
    { numCtx: CONTEXT_WINDOW }
  )
  const promptLimitAfter = async (observedRatio: number) =>
  {
    ratio = observedRatio
    await agent.run('hello', makeAgentEvents())
    // a count only reaches budgets measured after its own request
    await agent.run('hello again', makeAgentEvents())
    return agent.getLastRequestBudget()!.promptLimit
  }

  const estimated = await promptLimitAfter(1)
  const tightened = await promptLimitAfter(1.25)
  assert.ok(Math.abs(tightened - estimated / 1.25) <= 5)
  // a missing count says nothing, so the limit holds
  assert.equal(await promptLimitAfter(0), tightened)
  const eased = await promptLimitAfter(1)
  assert.ok(eased > tightened && eased <= estimated)

  await agent.dispose()
})

test('one dense prompt does not lock out requests that fit before it', async () =>
{
  const dir = await tempDir('coral-prompt-spike-')
  // long enough that a spiked scale leaves no room for its fixed cost
  const longRequest = 'Follow the handout closely. '.repeat(250)
  let request = 0
  const { agent } = makeFakeAgent(
    dir,
    async function* ({ tools })
    {
      request++
      const { promptTokens } = agent.getLastRequestBudget()!
      const ratio = request === 5 ? 2.5 : 1.2
      const round = !tools || request > 12 ? reply('done') : toolRound(request)
      yield { ...round, prompt_eval_count: Math.ceil(promptTokens * ratio) }
    },
    { numCtx: CONTEXT_WINDOW }
  )
  for (let turn = 0; turn < 2; turn++)
  {
    const outcome = await agent.run(
      longRequest,
      makeAgentEvents({ onError()
      {} })
    )
    assert.equal(outcome.status, 'completed')
  }

  await agent.dispose()
})
