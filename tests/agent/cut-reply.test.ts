// tests/agent/cut-reply.test.ts
// a reply cut by the output limit continues as one stored message

import { strict as assert } from 'node:assert'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { runCoralExec } from '../../src/cli/exec.js'
import { createSession, loadSession } from '../../src/session/store.js'
import { readTool } from '../../src/tools/read.js'
import {
  PromptOverflowError,
  type ChatRequest,
} from '../../src/types/inference.js'
import {
  makeAgentEvents,
  makeFakeAgent,
  type FakeChunk,
} from '../helpers/agent-harness.js'
import { makeTempDirPool } from '../helpers/temp.js'

const { tempDir } = makeTempDirPool()

function reply(content: string, cut: boolean): FakeChunk
{
  return {
    message: { role: 'assistant', content },
    done: true,
    done_reason: cut ? 'length' : 'stop',
  }
}

const READ_CALL: FakeChunk = {
  message: {
    role: 'assistant',
    content: '',
    tool_calls: [
      { function: { name: 'read_file', arguments: { path: 'a.txt' } } },
    ],
  },
  done: true,
  done_reason: 'stop',
}

function assistantTexts(
  messages: readonly { role: string; content: string }[]
)
{
  return messages
    .filter((message) => message.role === 'assistant')
    .map((message) => message.content)
}

// qwen4 leaves the held text open & repeats its trailing whitespace; the
// default path asks for the rest w/ an instruction
for (const renderer of ['qwen4', undefined])
{
  test(`stream, exec, session & undo hold one joined reply (${renderer ?? 'instruction'})`, async () =>
  {
    const joined = 'one\n\ntwo'
    const script = [
      [reply('one\n\n', true)],
      renderer
        ? [{ ...reply('\n', false), done: false }, reply('\ntwo', false)]
        : [reply('two', false)],
    ]
    const showModel = async () => ({
      contextLength: 8_192,
      architecture: 'gemma',
      renderer,
    })
    const requests: ChatRequest[] = []
    const dir = await tempDir('coral-cut-reply-')
    const { agent } = makeFakeAgent(
      dir,
      async function* (request)
      {
        requests.push(structuredClone(request))
        yield* script[requests.length - 1]!
      },
      { inferenceClient: { showModel } }
    )
    let streamed = ''
    const outcome = await agent.run(
      'count',
      makeAgentEvents({
        onToken: (token) =>
        {
          streamed += token
        },
      })
    )
    assert.equal(outcome.status, 'completed')
    assert.equal(streamed, joined)

    // earlier messages stay byte-identical; only the tail is new
    const [first, second] = requests
    const sent = first!.messages.length
    assert.deepEqual(second!.messages.slice(0, sent), first!.messages)
    const tail = second!.messages.slice(sent)
    assert.deepEqual(
      tail.map((message) => message.role),
      renderer ? ['assistant'] : ['assistant', 'user']
    )
    assert.equal(tail[0]!.content, 'one\n\n')
    assert.equal(second!.think, false)

    const session = createSession('fake-model', dir, agent.getMessages())
    const saved = loadSession(session.id)!.messages
    assert.deepEqual(
      saved.map((message) => message.role),
      ['system', 'user', 'assistant']
    )
    assert.deepEqual(assistantTexts(saved), [joined])
    assert.deepEqual(assistantTexts(agent.getUndoStack().at(-1)!.messages), [
      joined,
    ])
    await agent.dispose()

    let calls = 0
    const result = await runCoralExec(
      {
        prompt: 'count',
        cwd: dir,
        model: 'fake-model',
        host: 'http://ollama.test',
        permissionProfile: 'none',
        outputFormat: 'json',
        mcp: false,
      },
      {
        inferenceClient: {
          startKeepAlive()
          {},
          showModel,
          listModels: async () => [],
          async *chatStream()
          {
            yield* script[calls++]!
          },
        },
        writeStdout()
        {},
      }
    )
    assert.equal(result.status, 'completed')
    assert.equal(result.response, joined)
  })
}

// the tool round in the middle must not refill the allowance
test('a turn stops after two continuations & saves the joined text', async () =>
{
  const script = [
    reply('a', true),
    { ...READ_CALL, message: { ...READ_CALL.message, content: 'b' } },
    reply('c', true),
    reply('d', true),
    reply('never sent', false),
  ]
  const dir = await tempDir('coral-cut-limit-')
  await writeFile(join(dir, 'a.txt'), 'fixture\n')
  const { agent, streams } = makeFakeAgent(
    dir,
    script.map((chunk) => [chunk])
  )
  const outcome = await agent.run('count', makeAgentEvents({ onError()
  {} }))

  assert.equal(streams(), 4)
  assert.equal(outcome.status, 'failed')
  assert.equal(
    outcome.status === 'failed' ? outcome.reason : undefined,
    'length_limit'
  )
  assert.deepEqual(assistantTexts(agent.getMessages()), ['ab', 'cd'])
  await agent.dispose()
})

test('a tool call is never built from two pieces', async () =>
{
  const call = '{"name":"read_file","arguments":{"path":"a.txt"}}'
  const dir = await tempDir('coral-cut-call-')
  await writeFile(join(dir, 'a.txt'), 'fixture\n')
  const { agent } = makeFakeAgent(dir, [
    [reply(call.slice(0, 30), true)],
    [reply(call.slice(30), false)],
    [reply('done', false)],
  ])
  const calls: string[] = []
  await agent.run(
    'read it',
    makeAgentEvents({
      onToolCall: (name) =>
      {
        calls.push(name)
      },
    })
  )

  assert.deepEqual(calls, [])
  assert.equal(agent.getReliabilityStats().repairedToolCalls, 0)
  assert.equal(assistantTexts(agent.getMessages())[0], call)
  await agent.dispose()
})

// compaction keeps the newest tool round, so history it could give up is not
// enough to make room for this reply
test('a continuation that cannot fit leaves earlier turns & their undo alone', async () =>
{
  const dir = await tempDir('coral-cut-room-')
  await writeFile(join(dir, 'a.txt'), 'data line\n'.repeat(440))
  const script = [
    ...Array.from({ length: 4 }, () => reply('y'.repeat(900), false)),
    READ_CALL,
    reply('z'.repeat(20_000), true),
  ]
  const { agent, streams } = makeFakeAgent(
    dir,
    script.map((chunk) => [chunk]),
    { numCtx: 8_192, renderer: 'qwen4', tools: [readTool] }
  )
  for (let turn = 0; turn < 4; turn++)
  {
    await agent.run('x'.repeat(700), makeAgentEvents())
  }
  const outcome = await agent.run('read it', makeAgentEvents({ onError()
  {} }))

  assert.equal(
    outcome.status === 'failed' ? outcome.reason : undefined,
    'length_limit'
  )
  assert.equal(streams(), script.length)
  assert.equal(agent.getUndoStack().length, 5)
  await agent.dispose()
})

test('a continuation that goes wrong stores exactly what was streamed', async (t) =>
{
  const windowCut = {
    ...reply(' ', true),
    prompt_eval_count: 8_000,
    eval_count: 190,
  }
  const cases: Record<string, () => AsyncGenerator<FakeChunk>> = {
    'blank stop': async function* ()
    {
      yield reply(' ', false)
    },
    'blank window cut': async function* ()
    {
      yield windowCut
    },
    'overflow after text': async function* ()
    {
      yield { ...reply('B', false), done: false }
      throw new PromptOverflowError(9_000, 8_192)
    },
  }
  for (const [name, second] of Object.entries(cases))
  {
    await t.test(name, async () =>
    {
      const dir = await tempDir('coral-cut-wrong-')
      let requests = 0
      const { agent } = makeFakeAgent(dir, async function* ()
      {
        requests++
        if (requests === 1) yield reply('A', true)
        else yield* second()
      })
      let streamed = ''
      const outcome = await agent.run(
        'count',
        makeAgentEvents({
          onToken: (token) =>
          {
            streamed += token
          },
          onError()
          {},
        })
      )

      assert.equal(outcome.status, 'failed')
      assert.equal(requests, 2)
      assert.deepEqual(assistantTexts(agent.getMessages()), [streamed])
      await agent.dispose()
    })
  }
})
