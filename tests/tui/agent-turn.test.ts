// tests/tui/agent-turn.test.ts
// run the real useAgentTurn hook over a real Agent loop, tool, and runtime

import { strict as assert } from 'node:assert'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { test, type TestContext } from 'node:test'
import { act, createElement, useEffect } from 'react'
import { render, Text } from 'ink'
import type { Agent } from '../../src/agent/agent.js'
import {
  InteractiveSessionRuntime,
  type ActivePrompt,
  type PromptSettlement,
} from '../../src/runtime/interactive-session.js'
import {
  useAgentTurn,
  type AgentTurnController,
} from '../../src/tui/run/use-agent-turn.js'
import type { InteractiveSession } from '../../src/tui/session/use-interactive-session.js'
import type { OutputBlock } from '../../src/tui/transcript/types.js'
import {
  makeFakeAgent,
  type FakeChunk,
  type FakeStream,
} from '../helpers/agent-harness.js'
import { makeSessionMeta } from '../helpers/session.js'
import { makeTempDirPool } from '../helpers/temp.js'

const { tempDir } = makeTempDirPool()

interface TurnHarness
{
  agent: Agent
  dir: string
  runtime: InteractiveSessionRuntime<Agent>
  controller: () => AgentTurnController
  streams: () => number
}

interface TurnOptions
{
  addHistoryEntry?: (text: string) => void
  answer?: (prompt: ActivePrompt) => PromptSettlement
  saveError?: () => 'refused' | 'failed'
}

// only the members useAgentTurn reads, each backed by the real runtime
function sessionFor(
  runtime: InteractiveSessionRuntime<Agent>,
  agent: Agent,
  saveError: TurnOptions['saveError']
): InteractiveSession
{
  const session: Partial<InteractiveSession> = {
    agent,
    activePrompt: null,
    acceptsEvent: (handle) => runtime.acceptsEvent(handle),
    beginOperation: (kind) => runtime.beginOperation(kind),
    checkpointTurn: (handle) => runtime.checkpointTurn(handle),
    completeTurn: (handle) => ({
      ...runtime.completeTurn(handle),
      saveRefused: saveError?.() === 'refused',
      saveFailure: saveError?.() === 'failed' ? 'disk full' : undefined,
    }),
    getSessionId: () => runtime.getSessionId(),
    isCurrentOperation: (handle) => runtime.isCurrentOperation(handle),
    isYolo: () => false,
    requestPrompt: (handle, prompt) => runtime.requestPrompt(handle, prompt),
    requestToolApproval: (handle, request) =>
      runtime.requestToolApproval(handle, request),
    runOperation: (handle, work) => runtime.runOperation(handle, work),
  }
  return session as InteractiveSession
}

async function mountTurn(
  t: TestContext,
  script: FakeStream | FakeChunk[][],
  { addHistoryEntry = () => undefined, answer, saveError }: TurnOptions = {}
): Promise<TurnHarness>
{
  const reactEnvironment = globalThis as typeof globalThis & {
    IS_REACT_ACT_ENVIRONMENT?: boolean
  }
  const previousActEnvironment = reactEnvironment.IS_REACT_ACT_ENVIRONMENT
  reactEnvironment.IS_REACT_ACT_ENVIRONMENT = true

  const dir = await tempDir()
  await writeFile(join(dir, 'notes.txt'), 'alpha\n')
  const { agent, streams } = makeFakeAgent(dir, script)
  const runtime = new InteractiveSessionRuntime<Agent>(
    {
      persist: (_agent, target) =>
        saveError ? null : (target ?? makeSessionMeta()),
      recordTelemetry: () => undefined,
      onPromptChange: (prompt) =>
      {
        if (prompt) runtime.settlePrompt(prompt.id, answer?.(prompt) ?? false)
      },
      onSessionChange: () => undefined,
      onTransitionChange: () => undefined,
    },
    agent,
    null
  )
  const session = sessionFor(runtime, agent, saveError)
  let latest: AgentTurnController | undefined

  function Harness()
  {
    const controller = useAgentTurn({
      initialSession: null,
      session,
      addHistoryEntry,
      clearInput: () => undefined,
      scrollToLatest: () => undefined,
      onInterrupted: () => undefined,
    })
    useEffect(() =>
    {
      latest = controller
    })
    return createElement(Text, null, String(controller.output.length))
  }

  const stdout = Object.assign(new PassThrough(), { columns: 80, rows: 24 })
  stdout.resume()
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode()
    {},
  })
  let view: ReturnType<typeof render>
  await act(async () =>
  {
    view = render(createElement(Harness), {
      stdout: stdout as unknown as NodeJS.WriteStream,
      stderr: stdout as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      debug: true,
      patchConsole: false,
      exitOnCtrlC: false,
    })
  })
  t.after(async () =>
  {
    await act(async () =>
    {
      view.cleanup()
    })
    await runtime.shutdown()
    reactEnvironment.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment
  })
  return { agent, dir, runtime, controller: () => latest!, streams }
}

function toolCall(name: string, args: Record<string, unknown>): FakeChunk
{
  return {
    message: {
      role: 'assistant',
      content: '',
      tool_calls: [{ function: { name, arguments: args } }],
    },
    done: true,
  }
}

const DONE: FakeChunk = {
  message: { role: 'assistant', content: 'Done' },
  done: true,
}

async function submit(harness: TurnHarness, text: string): Promise<void>
{
  await act(async () =>
  {
    await harness
      .controller()
      .run(text, { historyRecorded: false, attachmentPaths: [] })
  })
}

function summarize(blocks: OutputBlock[]): string[]
{
  return blocks.map((block) =>
  {
    if (block.type === 'tool_call')
      return `tool_call:${block.status ?? 'pending'}:${block.callId}`
    if (block.type === 'assistant' || block.type === 'system')
      return `${block.type}:${block.content}`
    return block.type
  })
}

test('a tool turn projects text, its call, its result, and the answer in order', async (t) =>
{
  const harness = await mountTurn(t, [
    [
      { message: { role: 'assistant', content: 'Looking' }, done: false },
      toolCall('read_file', { path: 'notes.txt' }),
    ],
    [DONE],
  ])

  await submit(harness, 'read the notes')

  const output = harness.controller().output
  assert.deepEqual(
    output.map((block) => block.type),
    ['user', 'assistant', 'tool_call', 'tool_result', 'assistant']
  )
  const call = output[2]
  assert.ok(call?.type === 'tool_call')
  assert.equal(call.status, 'success')
  assert.equal(typeof call.callId, 'number')
  assert.equal(harness.runtime.hasActiveOperation(), false)
})

test('outside writes show the real diff and protected writes keep their own approval', async (t) =>
{
  const outside = join(await tempDir(), 'outside.txt')
  await writeFile(outside, 'before\n')
  const prompts: ActivePrompt[] = []
  const harness = await mountTurn(
    t,
    [
      [toolCall('write_file', { path: outside, content: 'after\n' })],
      [toolCall('write_file', { path: '.git/config', content: 'replaced\n' })],
      [DONE],
    ],
    {
      answer(prompt)
      {
        prompts.push(prompt)
        return prompt.kind === 'tool' && prompt.args.path === outside
          ? true
          : { approved: false, reason: 'leave git alone' }
      },
    }
  )
  await mkdir(join(harness.dir, '.git'))
  const config = join(harness.dir, '.git/config')
  await writeFile(config, '[core]\n')
  await submit(harness, 'update both files')

  assert.equal(prompts.length, 2)
  const [promoted, protectedWrite] = prompts
  assert.ok(promoted?.kind === 'tool' && protectedWrite?.kind === 'tool')
  assert.equal(promoted.promoted, true)
  assert.equal(promoted.protectedPath, false)
  assert.match(promoted.diff ?? '', /-before\n\+after/)
  assert.equal(protectedWrite.protectedPath, true)
  assert.equal(protectedWrite.promoted, false)
  assert.equal(await readFile(outside, 'utf8'), 'after\n')
  assert.equal(await readFile(config, 'utf8'), '[core]\n')
  assert.equal(harness.runtime.hasActiveOperation(), false)
})

test('an acceptTurn conflict releases the runtime and preserves the other turn', async (t) =>
{
  const harness = await mountTurn(t, [[DONE]])
  const held = harness.agent.acceptTurn('held')
  await submit(harness, 'conflicting turn')

  const error = harness.controller().output.at(-1)
  assert.ok(error?.type === 'error')
  assert.match(error.content, /already has an accepted turn/)
  assert.equal(harness.streams(), 0)
  assert.equal(harness.runtime.hasActiveOperation(), false)
  assert.equal(harness.agent.releaseAcceptedTurn(held), true)
  await submit(harness, 'retry')
  assert.equal(harness.controller().lastOutcome, 'complete')
  assert.equal(harness.runtime.hasActiveOperation(), false)
})

test('refused snapshots and failed saves warn after the answer and release the turn', async (t) =>
{
  let refused = true
  const harness = await mountTurn(t, [[DONE]], {
    saveError: () => (refused ? 'refused' : 'failed'),
  })
  await submit(harness, 'first')
  const first = harness.controller().output.at(-1)
  assert.ok(first?.type === 'error')
  assert.match(first.content, /^Session save refused: .*last good save is kept/)
  assert.equal(harness.runtime.hasActiveOperation(), false)

  refused = false
  await submit(harness, 'second')
  const output = harness.controller().output
  assert.deepEqual(summarize(output), [
    'user',
    'assistant:Done',
    'error',
    'user',
    'assistant:Done',
    'error',
  ])
  const last = output.at(-1)
  assert.ok(last?.type === 'error')
  assert.match(
    last.content,
    /^Session save failed: disk full\. This turn may not be available after exit/
  )
  assert.equal(harness.runtime.hasActiveOperation(), false)
})

async function interruptPendingTool(
  t: TestContext,
  harness: TurnHarness,
  started: () => unknown
): Promise<void>
{
  let turn!: Promise<void>
  await act(async () =>
  {
    turn = harness
      .controller()
      .run('start', { historyRecorded: false, attachmentPaths: [] })
    await t.waitFor(started, { timeout: 5000 })
  })
  assert.deepEqual(summarize(harness.controller().output), [
    'user',
    'tool_call:pending:0',
  ])
  await act(async () =>
  {
    assert.equal(harness.runtime.abortActive(), true)
    await turn
  })
  assert.equal(harness.runtime.hasActiveOperation(), false)
}

test('aborting a running shell keeps its partial output before the interruption notice', async (t) =>
{
  const command = 'echo partial output; : > started; exec sleep 10'
  const harness = await mountTurn(
    t,
    [[toolCall('bash', { command })], [DONE]],
    {
      answer: (prompt) => prompt.kind === 'tool' && prompt.toolName === 'bash',
    }
  )
  await interruptPendingTool(t, harness, () =>
    readFile(join(harness.dir, 'started'))
  )
  const output = harness.controller().output
  assert.deepEqual(summarize(output), [
    'user',
    'tool_call:error:0',
    'tool_result',
    'system:Generation interrupted',
  ])
  const result = output[2]
  assert.ok(result?.type === 'tool_result' && result.isError)
  assert.equal(result.callId, 0)
  assert.match(result.content, /cancelled.*\npartial output/)
})

test('onDone settles a started call missing its result before showing the interrupted answer', async (t) =>
{
  let called = false
  let tokenSeen = false
  const harness = await mountTurn(t, async function* (_request, signal)
  {
    if (!called)
    {
      called = true
      yield toolCall('read_file', { path: 'notes.txt' })
      return
    }
    yield { message: { role: 'assistant', content: 'partial' }, done: false }
    tokenSeen = true
    await new Promise<void>((resolve) =>
    {
      if (signal?.aborted) resolve()
      signal?.addEventListener('abort', () => resolve(), { once: true })
    })
    signal?.throwIfAborted()
  })

  // the real tool normally settles even on cancellation. drop only its result
  // event to exercise the terminal fallback after onToolCall & onToolStart
  const run = harness.agent.runAcceptedTurn.bind(harness.agent)
  const missingResult: Agent['runAcceptedTurn'] = (turn, events, signal) =>
    run(turn, { ...events, onToolResult: () => undefined }, signal)
  t.mock.method(harness.agent, 'runAcceptedTurn', missingResult)

  await interruptPendingTool(t, harness, () => assert.ok(tokenSeen))
  const summary = summarize(harness.controller().output)
  assert.deepEqual(summary, [
    'user',
    'tool_call:error:0',
    'assistant:partial',
    'system:Generation interrupted',
  ])
})

test('a failed prompt-history write still runs the turn and admits the next one', async (t) =>
{
  let failures = 1
  const harness = await mountTurn(
    t,
    async function* ()
    {
      yield { message: { role: 'assistant', content: 'ok' }, done: true }
    },
    {
      addHistoryEntry: () =>
      {
        if (failures-- > 0) throw new Error('EACCES: history.jsonl')
      },
    }
  )

  await submit(harness, 'first')
  assert.equal(harness.streams(), 1)
  assert.equal(harness.runtime.hasActiveOperation(), false)
  assert.ok(
    summarize(harness.controller().output).includes(
      'system:Prompt history not saved: EACCES: history.jsonl'
    )
  )

  await submit(harness, 'second')
  assert.equal(harness.streams(), 2)
  assert.equal(harness.runtime.hasActiveOperation(), false)
})
