// tests/agent/prompt-overflow.test.ts
// requests that outgrow the window are refused, remeasured, and retried

import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { OllamaClient } from '../../src/ollama/client.js'
import { PromptOverflowError } from '../../src/types/inference.js'
import {
  makeAgentEvents,
  makeFakeAgent,
  type FakeChunk,
} from '../helpers/agent-harness.js'
import { parseFetchJsonBody, withFetch } from '../helpers/fetch.js'
import { makeTempDirPool } from '../helpers/temp.js'

const { tempDir } = makeTempDirPool()

const CONTEXT_WINDOW = 8_192
const REQUEST = 'Follow the handout closely. '.repeat(40)

function toolRound(round: number): FakeChunk
{
  return {
    message: {
      role: 'assistant',
      content: '',
      tool_calls: [
        {
          function: {
            name: 'bash',
            arguments: { command: `echo "${'step '.repeat(60)}${round}"` },
          },
        },
      ],
    },
    done: true,
  }
}

test('a refused prompt is compacted to its true size and retried', async () =>
{
  const dir = await tempDir('coral-prompt-overflow-')
  // dense enough that a request the estimate accepts is over the window
  const ratio = 1.7
  let rounds = 0
  let refused = 0
  let oversized = 0
  let normalCalls = 0
  let summaryCalls = 0
  const { agent } = makeFakeAgent(
    dir,
    async function* (request)
    {
      assert.equal(request.strictContext, true)
      if (!request.tools)
      {
        summaryCalls++
        yield {
          message: { role: 'assistant', content: 'Summary.' },
          done: true,
        }
        return
      }
      normalCalls++
      const { promptTokens } = agent.getLastRequestBudget()!
      const real = Math.ceil(promptTokens * ratio)
      if (real > CONTEXT_WINDOW)
      {
        refused++
        oversized = real
        throw new PromptOverflowError(real, CONTEXT_WINDOW)
      }
      rounds++
      // withhold counts so only the refusal can teach the true size
      yield rounds > 60
        ? { message: { role: 'assistant', content: 'done' }, done: true }
        : toolRound(rounds)
    },
    { numCtx: CONTEXT_WINDOW }
  )
  const outcome = await agent.run(REQUEST, makeAgentEvents({ onError()
  {} }))

  assert.equal(outcome.status, 'completed')
  assert.ok(oversized > CONTEXT_WINDOW)
  assert.equal(refused, 1)
  assert.ok(normalCalls > 0)
  assert.ok(summaryCalls > 0)
  await agent.dispose()
})

test('a reply cut by the window is replanned instead of failing the turn', async () =>
{
  const dir = await tempDir('coral-window-cut-')
  let rounds = 0
  let cuts = 0
  const { agent } = makeFakeAgent(
    dir,
    async function* ({ tools })
    {
      const { promptTokens } = agent.getLastRequestBudget()!
      if (!tools)
      {
        yield {
          message: { role: 'assistant', content: 'Summary.' },
          done: true,
        }
        return
      }
      // the first nearly full prompt leaves the reply no room
      if (cuts === 0 && promptTokens > 4_800)
      {
        cuts++
        yield {
          message: { role: 'assistant', content: '' },
          done: true,
          done_reason: 'length',
          prompt_eval_count: CONTEXT_WINDOW - 148,
          eval_count: 147,
        }
        return
      }
      rounds++
      yield rounds > 60
        ? { message: { role: 'assistant', content: 'done' }, done: true }
        : toolRound(rounds)
    },
    { numCtx: CONTEXT_WINDOW }
  )
  const outcome = await agent.run(REQUEST, makeAgentEvents({ onError()
  {} }))

  assert.equal(cuts, 1)
  assert.equal(outcome.status, 'completed')
  await agent.dispose()
})

// replanning rebuilds the same request when the prompt was the size expected
test('a reply that fills the window after a small prompt is not replanned', async () =>
{
  const dir = await tempDir('coral-window-full-')
  let requests = 0
  const { agent } = makeFakeAgent(
    dir,
    async function* (request)
    {
      requests++
      assert.equal(request.strictContext, true)
      yield {
        message: { role: 'assistant', content: '' },
        done: true,
        done_reason: 'length',
        prompt_eval_count: 3_000,
        eval_count: CONTEXT_WINDOW - 3_001,
      }
    },
    { numCtx: CONTEXT_WINDOW }
  )
  const outcome = await agent.run('hi', makeAgentEvents({ onError()
  {} }))

  assert.equal(requests, 1)
  assert.equal(outcome.status, 'failed')
  assert.match(
    outcome.status === 'failed' ? outcome.error.message : '',
    /context window filled up/
  )
  await agent.dispose()
})

test('the Ollama client asks for a refusal and reports the counts it carries', async () =>
{
  let body: Record<string, unknown> = {}
  const send = async (strictContext: boolean) =>
  {
    for await (const chunk of new OllamaClient().chatStream({
      model: 'fake',
      messages: [],
      ...(strictContext ? { strictContext } : {}),
    }))
    {
      void chunk
    }
  }
  await withFetch(
    async (_input, init) =>
    {
      body = parseFetchJsonBody(init)
      return new Response(
        JSON.stringify({
          error:
            'request (10605 tokens) exceeds the available context size (8192 tokens), try increasing it',
        }),
        { status: 400 }
      )
    },
    async () =>
    {
      await assert.rejects(send(true), (error: unknown) =>
      {
        assert.ok(error instanceof PromptOverflowError)
        assert.equal(error.promptTokens, 10_605)
        assert.equal(error.contextTokens, 8_192)
        return true
      })
      assert.equal(body.truncate, false)
      assert.equal(body.shift, false)
      // omitting strictContext keeps Ollama's server defaults
      await assert.rejects(send(false))
      assert.equal('truncate' in body, false)
      assert.equal('shift' in body, false)
    }
  )
})
