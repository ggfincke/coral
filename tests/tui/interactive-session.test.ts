// tests/tui/interactive-session.test.ts
// major interactive lifecycle generation, prompt, persistence, & cleanup tests

import { strict as assert } from 'node:assert'
import { after, beforeEach, test } from 'node:test'
import { makeReliabilityStats } from '../../src/types/inference.js'
import {
  InteractiveSessionRuntime,
  sessionToolGrantFingerprint,
  type ActivePrompt,
  type InteractiveLifetimeAgent,
  type PromptSettlement,
  type ToolGrantPersistence,
} from '../../src/tui/session/interactive-runtime.js'
import { AgentTodoState } from '../../src/agent/state/todos.js'
import type { AgentInferenceClient } from '../../src/agent/inference-client.js'
import { makeFakeAgent } from '../helpers/agent-harness.js'
import { loadSession } from '../../src/session/store.js'
import { writeFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  buildPrimaryAgent,
  forkAgentSession,
  persistAgentSession,
  resolveStartupSession,
} from '../../src/tui/session/agent-session.js'
import { runAdmittedCommand } from '../../src/tui/commands/command-operation.js'
import type { SessionMeta } from '../../src/session/types.js'
import { workspaceToolGrants } from '../../src/config/tool-grants.js'
import { captureCoralHome } from '../helpers/coral-home.js'
import { makeSessionMeta } from '../helpers/session.js'
import { makeTempDirPool } from '../helpers/temp.js'

const { tempDir, cleanup } = makeTempDirPool({ autoCleanup: false })
const restoreCoralHome = captureCoralHome()

beforeEach(async () =>
{
  process.env.CORAL_HOME = await tempDir('coral-interactive-session-')
})

after(async () =>
{
  restoreCoralHome()
  await cleanup()
})

interface Deferred
{
  promise: Promise<void>
  resolve: () => void
}

function deferred(): Deferred
{
  let resolve = () =>
  {}
  const promise = new Promise<void>((done) =>
  {
    resolve = done
  })
  return { promise, resolve }
}

class FakeAgent implements InteractiveLifetimeAgent
{
  disposeCalls = 0
  produced = true
  reliability = 0

  constructor(
    readonly name: string,
    private readonly disposal: Promise<void> = Promise.resolve()
  )
  {}

  async dispose(): Promise<void>
  {
    this.disposeCalls++
    await this.disposal
  }

  hasProducedTurn(): boolean
  {
    return this.produced
  }

  getReliabilityTelemetry()
  {
    return [
      {
        model: this.name,
        stats: makeReliabilityStats({ doomLoopTrips: this.reliability }),
      },
    ]
  }
}

function makeRuntime(
  agent: FakeAgent,
  initialSession: SessionMeta | null,
  overrides: {
    persist?: (
      agent: FakeAgent,
      target: SessionMeta | null
    ) => SessionMeta | null
    recordTelemetry?: (model: string, trips: number) => void
    onPromptChange?: (prompt: ActivePrompt | null) => void
    toolGrants?: (agent: FakeAgent) => ToolGrantPersistence
  } = {}
): InteractiveSessionRuntime<FakeAgent>
{
  return new InteractiveSessionRuntime(
    {
      persist:
        overrides.persist ??
        ((_agent, target) => target ?? makeSessionMeta({ id: 'feedface' })),
      recordTelemetry: (model, stats) =>
        overrides.recordTelemetry?.(model, stats.doomLoopTrips),
      onPromptChange: overrides.onPromptChange ?? (() => undefined),
      onSessionChange: () => undefined,
      onTransitionChange: () => undefined,
      toolGrants: overrides.toolGrants,
    },
    agent,
    initialSession
  )
}

test('a history failure is reported while the command still runs and releases its operation', async () =>
{
  const runtime = makeRuntime(new FakeAgent('command'), null)
  const operation = runtime.beginOperation('command')
  assert.ok(operation)
  const events: string[] = []
  let draft = '/help'
  let finishes = 0
  const failure = new Error('ENOSPC: history is full')
  const result = await runAdmittedCommand<{
    admitted: boolean
    handled: boolean
  }>(
    {
      run: (work) =>
      {
        events.push('registered')
        return runtime.runOperation(operation, work)
      },
      recordHistory: () =>
      {
        events.push('history')
        throw failure
      },
      onHistoryError: (error) =>
      {
        assert.equal(error, failure)
        events.push('reported')
      },
      setRunning: (running) => events.push(`running:${running}`),
      finish: () =>
      {
        finishes++
        assert.equal(runtime.finishCommand(operation), true)
      },
      onError: (error) => assert.fail(String(error)),
    },
    () =>
    {
      draft = ''
      events.push('dispatched')
      return { admitted: true, handled: true }
    }
  )
  assert.deepEqual(result, { admitted: true, handled: true })
  assert.equal(draft, '')
  assert.equal(finishes, 1)
  assert.equal(runtime.hasActiveOperation(), false)
  assert.deepEqual(events, [
    'registered',
    'running:true',
    'history',
    'reported',
    'dispatched',
    'running:false',
  ])

  const resume = runtime.beginOperation('command')
  assert.ok(resume)
  const picker = deferred()
  const resumeTask = runAdmittedCommand(
    {
      run: (work) => runtime.runOperation(resume, work),
      recordHistory: () => events.push('resume history'),
      setRunning: () => undefined,
      finish: () =>
      {
        finishes++
        assert.equal(runtime.finishCommand(resume), true)
      },
      onError: (error) => assert.fail(String(error)),
    },
    async () =>
    {
      assert.equal(runtime.hasActiveOperation(), true)
      draft = ''
      await picker.promise
      return { admitted: true, handled: true }
    }
  )
  await Promise.resolve()
  assert.equal(runtime.beginOperation('turn'), null)
  picker.resolve()
  assert.deepEqual(await resumeTask, { admitted: true, handled: true })
  assert.equal(finishes, 2)
  assert.equal(draft, '')
  const nextTurn = runtime.beginOperation('turn')
  assert.ok(nextTurn)
  runtime.completeTurn(nextTurn)
  await runtime.shutdown()
})

test('blocking prompts settle once across answer, abort, & replacement', async () =>
{
  const prompts: Array<ActivePrompt | null> = []
  const first = new FakeAgent('first')
  const runtime = makeRuntime(first, null, {
    onPromptChange: (prompt) => prompts.push(prompt),
  })

  const toolRun = runtime.beginOperation('turn')
  assert.ok(toolRun)
  const toolAnswer = runtime.requestPrompt(toolRun, {
    kind: 'tool',
    toolName: 'bash',
    args: { command: 'npm test' },
  })
  const toolPrompt = prompts.at(-1)
  assert.equal(toolPrompt?.kind, 'tool')
  assert.equal(runtime.settlePrompt(toolPrompt!.id, true), true)
  assert.equal(runtime.settlePrompt(toolPrompt!.id, false), false)
  assert.equal(await toolAnswer, true)
  assert.equal(runtime.completeTurn(toolRun).accepted, true)

  const mcpRun = runtime.beginOperation('turn')
  assert.ok(mcpRun)
  const mcpAnswer = runtime.requestPrompt(mcpRun, {
    kind: 'mcp',
    request: {
      alias: 'fixture',
      command: 'node',
      executable: '/usr/bin/node',
      args: [],
      launchCwd: '/tmp',
      passEnv: [],
      enabledTools: ['echo'],
      yoloTools: ['echo'],
      fingerprint: 'f'.repeat(64),
    },
  })
  assert.equal(runtime.abortActive(), true)
  assert.equal(runtime.abortActive(), false)
  assert.equal(await mcpAnswer, false)
  assert.equal(runtime.completeTurn(mcpRun).aborted, true)

  const doomRun = runtime.beginOperation('turn')
  assert.ok(doomRun)
  const doomAnswer = runtime.requestPrompt(doomRun, {
    kind: 'doom',
    message: 'Repeated failure',
  })
  const second = new FakeAgent('second')
  await runtime.replaceAgent(second, makeSessionMeta({ id: 'beadbead' }))
  assert.equal(await doomAnswer, false)
  assert.equal(runtime.completeTurn(doomRun).accepted, false)
  assert.equal(
    await runtime.requestPrompt(doomRun, {
      kind: 'tool',
      toolName: 'write_file',
      args: {},
    }),
    false
  )
  assert.equal(prompts.at(-1), null)

  const shutdownRun = runtime.beginOperation('turn')
  assert.ok(shutdownRun)
  const shutdownAnswer = runtime.requestPrompt(shutdownRun, {
    kind: 'doom',
    message: 'Shutting down',
  })
  const shutdownPrompt = prompts.at(-1)
  assert.equal(shutdownPrompt?.kind, 'doom')
  await runtime.shutdown()
  assert.equal(await shutdownAnswer, false)
  assert.equal(runtime.settlePrompt(shutdownPrompt!.id, true), false)
  assert.equal(runtime.completeTurn(shutdownRun).accepted, false)
  assert.equal(prompts.at(-1), null)
})

test('operation admission and captured session binding reject retired terminals', async () =>
{
  const sessionA = makeSessionMeta({ id: 'aaaaaaaa' })
  const sessionB = makeSessionMeta({ id: 'bbbbbbbb' })
  const writes: Array<{ agent: string; target: string | null }> = []
  const first = new FakeAgent('first')
  const runtime = makeRuntime(first, sessionA, {
    persist(agent, target)
    {
      writes.push({ agent: agent.name, target: target?.id ?? null })
      return target ?? makeSessionMeta({ id: 'cccccccc' })
    },
  })

  const runA = runtime.beginOperation('turn')
  assert.ok(runA)
  assert.equal(runtime.beginOperation('turn'), null)
  assert.equal(runtime.beginTransition('model'), null)

  // even a same-Agent binding change cannot redirect the initiating turn
  runtime.replaceSession(sessionB)
  const completion = runtime.completeTurn(runA)
  assert.equal(completion.accepted, true)
  assert.deepEqual(writes, [{ agent: 'first', target: 'aaaaaaaa' }])
  assert.equal(runtime.getSessionId(), 'bbbbbbbb')
  assert.equal(runtime.completeTurn(runA).accepted, false)

  const retired = runtime.beginOperation('turn')
  assert.ok(retired)
  const second = new FakeAgent('second')
  void runtime.replaceAgent(second, sessionB)
  assert.equal(runtime.completeTurn(retired).accepted, false)
  assert.deepEqual(writes, [{ agent: 'first', target: 'aaaaaaaa' }])

  const active = runtime.beginOperation('turn')
  assert.ok(active)
  assert.equal(runtime.completeTurn(active).accepted, true)
  assert.deepEqual(writes.at(-1), { agent: 'second', target: 'bbbbbbbb' })

  const transition = runtime.beginTransition('model')
  assert.ok(transition)
  assert.equal(runtime.beginTransition('session'), null)
  assert.equal(runtime.beginOperation('turn'), null)
  assert.equal(runtime.finishTransition(transition), true)
  assert.equal(runtime.finishTransition(transition), false)

  const admittedAfterTransition = runtime.beginOperation('command')
  assert.ok(admittedAfterTransition)
  const commandTransition = runtime.beginTransition('model')
  assert.equal(commandTransition, null)
  const ownedCommandTransition = runtime.beginTransition(
    'model',
    admittedAfterTransition
  )
  assert.ok(ownedCommandTransition)
  assert.equal(runtime.finishTransition(ownedCommandTransition), true)
  assert.equal(runtime.finishCommand(admittedAfterTransition), true)

  const abortedCommand = runtime.beginOperation('command')
  assert.ok(abortedCommand)
  assert.equal(runtime.abortActive(), true)
  assert.equal(runtime.beginTransition('permission', abortedCommand), null)
  assert.equal(runtime.finishCommand(abortedCommand), true)

  const resumeCommand = runtime.beginOperation('command')
  assert.ok(resumeCommand)
  const third = new FakeAgent('third')
  const closeSecond = runtime.replaceAgent(third, sessionA, {
    preserveCommand: true,
  })
  assert.equal(resumeCommand.signal.aborted, false)
  assert.equal(runtime.acceptsCommandEvent(resumeCommand), true)
  assert.equal(runtime.beginOperation('turn'), null)
  assert.equal(runtime.finishCommand(resumeCommand), true)
  assert.equal(runtime.acceptsCommandEvent(resumeCommand), false)

  const admittedAfterResume = runtime.beginOperation('turn')
  assert.ok(admittedAfterResume)
  assert.equal(runtime.completeTurn(admittedAfterResume).accepted, true)
  await closeSecond
})

test('rapid replacement joins disposal before folding telemetry exactly once', async () =>
{
  const disposeA = deferred()
  const disposeB = deferred()
  const disposeC = deferred()
  const transitionWork = deferred()
  const first = new FakeAgent('first', disposeA.promise)
  const second = new FakeAgent('second', disposeB.promise)
  const third = new FakeAgent('third', disposeC.promise)
  const folded: Array<{ model: string; trips: number }> = []
  const runtime = makeRuntime(first, null, {
    recordTelemetry: (model, trips) => folded.push({ model, trips }),
  })

  const closeA = runtime.replaceAgent(second, null)
  const closeB = runtime.replaceAgent(third, null)
  const transition = runtime.beginTransition('session')
  assert.ok(transition)
  const trackedTransition = runtime.trackTransition(
    transition,
    transitionWork.promise
  )
  const shutdownA = runtime.shutdown()
  const shutdownB = runtime.shutdown()

  first.reliability = 1
  second.reliability = 2
  third.reliability = 3
  await Promise.resolve()
  assert.equal(folded.length, 0)

  disposeA.resolve()
  disposeB.resolve()
  await Promise.all([closeA, closeB])
  assert.equal(third.disposeCalls, 0)

  transitionWork.resolve()
  await trackedTransition
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.equal(third.disposeCalls, 1)
  disposeC.resolve()
  await Promise.all([shutdownA, shutdownB])

  assert.equal(first.disposeCalls, 1)
  assert.equal(second.disposeCalls, 1)
  assert.equal(third.disposeCalls, 1)
  assert.deepEqual(
    folded.sort((left, right) => left.model.localeCompare(right.model)),
    [
      { model: 'first', trips: 1 },
      { model: 'second', trips: 2 },
      { model: 'third', trips: 3 },
    ]
  )
})

test('shutdown joins command settlement and permits exact terminal persistence', async () =>
{
  const work = deferred()
  const writes: string[] = []
  const agent = new FakeAgent('command-agent')
  const runtime = makeRuntime(agent, makeSessionMeta({ id: 'aaaaaaaa' }), {
    persist(savedAgent, target)
    {
      writes.push(`${savedAgent.name}:${target?.id ?? 'new'}`)
      return target
    },
  })
  const command = runtime.beginOperation('command')
  assert.ok(command)

  let shutdownPromise!: Promise<void>
  const commandTask = runtime.runOperation(command, async () =>
  {
    shutdownPromise = runtime.shutdown()
    await work.promise
    assert.equal(command.signal.aborted, true)
    assert.equal(runtime.acceptsCommandEvent(command), false)
    assert.equal(runtime.acceptsCommandTerminal(command), true)
    assert.equal(runtime.saveOperation(command)?.id, 'aaaaaaaa')
    runtime.finishCommand(command)
  })

  await Promise.resolve()
  let shutdownSettled = false
  void shutdownPromise.then(() =>
  {
    shutdownSettled = true
  })
  await Promise.resolve()
  assert.equal(shutdownSettled, false)
  assert.equal(agent.disposeCalls, 0)

  work.resolve()
  await commandTask
  await shutdownPromise
  assert.equal(shutdownSettled, true)
  assert.equal(agent.disposeCalls, 1)
  assert.deepEqual(writes, ['command-agent:aaaaaaaa'])
})

test('a missing startup resume ID produces no saved session binding', () =>
{
  assert.equal(resolveStartupSession('deadbeef').session, null)
})

test('session grants fingerprint tool identity w/ a server qualifier for MCP', () =>
{
  assert.equal(sessionToolGrantFingerprint('bash'), 'bash')
  assert.notEqual(
    sessionToolGrantFingerprint('bash'),
    sessionToolGrantFingerprint('write_file')
  )
  // dynamic MCP names embed their stable server qualifier
  assert.equal(
    sessionToolGrantFingerprint('mcp__fixture__echo', {
      label: 'echo',
      mcp: true,
    }),
    'mcp:mcp__fixture__echo'
  )
  assert.equal(
    sessionToolGrantFingerprint('mcp__fixture__echo'),
    'mcp:mcp__fixture__echo'
  )
  assert.notEqual(
    sessionToolGrantFingerprint('mcp__fixture__echo'),
    sessionToolGrantFingerprint('mcp__other__echo')
  )
})

test('always-approvals grant identical tool calls without prompting until reset', async () =>
{
  const prompts: Array<ActivePrompt | null> = []
  const agent = new FakeAgent('grants')
  const runtime = makeRuntime(agent, makeSessionMeta({ id: 'aaaaaa11' }), {
    onPromptChange: (prompt) => prompts.push(prompt),
  })
  const published = () => prompts.filter(Boolean).length
  const settle = (settlement: PromptSettlement) =>
  {
    const prompt = prompts.at(-1)
    assert.ok(prompt && prompt.kind === 'tool')
    assert.equal(runtime.settlePrompt(prompt.id, settlement), true)
    return prompt
  }

  const run = runtime.beginOperation('turn')
  assert.ok(run)

  // the first bash call publishes a prompt; 'a' settles allow-always & records
  const first = runtime.requestToolApproval(run, {
    toolName: 'bash',
    args: { command: 'npm test' },
  })
  assert.equal(published(), 1)
  settle({ approved: true, always: true })
  assert.equal(await first, true)

  // a grant hit auto-approves w/o publishing any prompt; args are irrelevant
  // because grants fingerprint tool identity only
  assert.equal(
    await runtime.requestToolApproval(run, {
      toolName: 'bash',
      args: { command: 'rm -rf /tmp/x' },
    }),
    true
  )
  assert.equal(published(), 1)

  // a different tool does not match the grant; plain reject records nothing,
  // so it prompts again and a plain y settles w/o recording an always-grant
  const second = runtime.requestToolApproval(run, {
    toolName: 'write_file',
    args: {},
  })
  assert.equal(published(), 2)
  settle(false)
  assert.equal(await second, false)

  const third = runtime.requestToolApproval(run, {
    toolName: 'write_file',
    args: {},
  })
  assert.equal(published(), 3)
  settle(true)
  assert.equal(await third, true)

  // an MCP grant stays scoped to its server qualifier
  const mcp = runtime.requestToolApproval(run, {
    toolName: 'mcp__fixture__echo',
    args: {},
    presentation: { label: 'echo', mcp: true },
  })
  assert.equal(published(), 4)
  const mcpPrompt = prompts.at(-1)!
  settle({ approved: true, always: true })
  assert.equal(await mcp, true)
  assert.equal(
    await runtime.requestToolApproval(run, {
      toolName: 'mcp__fixture__echo',
      args: { text: 'again' },
      presentation: { label: 'echo', mcp: true },
    }),
    true
  )
  assert.equal(published(), 4)

  const otherServer = runtime.requestToolApproval(run, {
    toolName: 'mcp__other__echo',
    args: {},
    presentation: { label: 'echo', mcp: true },
  })
  assert.equal(prompts.at(-1)!.id > mcpPrompt.id, true)
  settle(false)
  assert.equal(await otherServer, false)

  // the widened channel resolves an always-settlement object verbatim
  const raw = runtime.requestPrompt(run, {
    kind: 'tool',
    toolName: 'grep',
    args: {},
  })
  assert.equal(published(), 6)
  const rawSettlement = settle({ approved: true, always: true })
  assert.deepEqual(await raw, { approved: true, always: true })
  assert.equal(rawSettlement.id > mcpPrompt.id, true)

  // a session reset clears every recorded grant
  runtime.replaceSession(makeSessionMeta({ id: 'bbbbbb22' }))
  const afterReset = runtime.requestToolApproval(run, {
    toolName: 'bash',
    args: { command: 'npm test' },
  })
  assert.equal(prompts.at(-1)?.kind, 'tool')
  settle(true)
  assert.equal(await afterReset, true)

  await runtime.shutdown()
})

test('persistent workspace grants approve eligible built-ins and never MCP or promoted calls', async () =>
{
  const prompts: Array<ActivePrompt | null> = []
  const persisted = new Set<string>(['bash'])
  const trusted: string[] = []
  const runtime = makeRuntime(new FakeAgent('grants'), null, {
    onPromptChange: (prompt) => prompts.push(prompt),
    toolGrants: () => ({
      isTrusted: (toolName) => persisted.has(toolName),
      trust: (toolName) =>
      {
        trusted.push(toolName)
        persisted.add(toolName)
      },
    }),
  })
  const published = () => prompts.filter(Boolean).length
  const settle = (settlement: PromptSettlement) =>
  {
    const prompt = prompts.at(-1)
    assert.ok(prompt && prompt.kind === 'tool')
    assert.equal(runtime.settlePrompt(prompt.id, settlement), true)
  }
  const run = runtime.beginOperation('turn')
  assert.ok(run)

  // a persisted grant approves without a prompt
  assert.equal(
    await runtime.requestToolApproval(run, {
      toolName: 'bash',
      args: { command: 'npm test' },
    }),
    true
  )
  assert.equal(published(), 0)

  // a promoted outside-workspace call of the same tool still prompts, and a
  // persist answer on it degrades to a session grant without touching the store
  const promoted = runtime.requestToolApproval(run, {
    toolName: 'read_file',
    args: { path: '../secret' },
    promoted: true,
  })
  assert.equal(published(), 1)
  settle({ approved: true, always: true, persist: true })
  assert.equal(await promoted, true)
  assert.deepEqual(trusted, [])

  // persisting an eligible tool writes the store and seeds the session set
  const write = runtime.requestToolApproval(run, {
    toolName: 'write_file',
    args: { path: 'a.txt' },
  })
  assert.equal(published(), 2)
  settle({ approved: true, always: true, persist: true })
  assert.equal(await write, true)
  assert.deepEqual(trusted, ['write_file'])
  assert.equal(
    await runtime.requestToolApproval(run, {
      toolName: 'write_file',
      args: { path: 'b.txt' },
    }),
    true
  )
  assert.equal(published(), 2)

  // MCP tools ignore the store entirely, even when a name is planted in it
  persisted.add('mcp__fixture__echo')
  const mcp = runtime.requestToolApproval(run, {
    toolName: 'mcp__fixture__echo',
    args: {},
    presentation: { label: 'echo', mcp: true },
  })
  assert.equal(published(), 3)
  settle({ approved: true, always: true, persist: true })
  assert.equal(await mcp, true)
  assert.deepEqual(trusted, ['write_file'])

  // forgetting a session grant makes the tool prompt again once the store
  // no longer vouches for it
  persisted.delete('write_file')
  runtime.forgetSessionToolGrant('write_file')
  const again = runtime.requestToolApproval(run, {
    toolName: 'write_file',
    args: { path: 'c.txt' },
  })
  assert.equal(published(), 4)
  settle(true)
  assert.equal(await again, true)

  await runtime.shutdown()
})

test('session grants stay in their scope and never cover protected or promoted-after-persisted calls', async () =>
{
  const prompts: Array<ActivePrompt | null> = []
  const persisted = new Set<string>(['write_file'])
  const runtime = makeRuntime(new FakeAgent('scopes'), null, {
    onPromptChange: (prompt) => prompts.push(prompt),
    toolGrants: () => ({
      isTrusted: (toolName) => persisted.has(toolName),
      trust: (toolName) => void persisted.add(toolName),
    }),
  })
  const published = () => prompts.filter(Boolean).length
  const settle = (settlement: PromptSettlement) =>
  {
    const prompt = prompts.at(-1)
    assert.ok(prompt && prompt.kind === 'tool')
    assert.equal(runtime.settlePrompt(prompt.id, settlement), true)
  }
  const run = runtime.beginOperation('turn')
  assert.ok(run)

  // a persisted grant used once in the workspace never covers a promoted call
  assert.equal(
    await runtime.requestToolApproval(run, {
      toolName: 'write_file',
      args: { path: 'src/x.ts' },
    }),
    true
  )
  assert.equal(published(), 0)
  const outside = runtime.requestToolApproval(run, {
    toolName: 'write_file',
    args: { path: '../../.bashrc' },
    promoted: true,
  })
  assert.equal(published(), 1)
  settle({ approved: true, always: true })
  assert.equal(await outside, true)

  // (a) on the promoted prompt covers later promoted calls only
  assert.equal(
    await runtime.requestToolApproval(run, {
      toolName: 'write_file',
      args: { path: '../other' },
      promoted: true,
    }),
    true
  )
  assert.equal(published(), 1)
  const readOutside = runtime.requestToolApproval(run, {
    toolName: 'read_file',
    args: { path: '../secret' },
    promoted: true,
  })
  assert.equal(published(), 2)
  settle({ approved: true, always: true })
  assert.equal(await readOutside, true)
  const readInside = runtime.requestToolApproval(run, {
    toolName: 'read_file',
    args: { path: 'a.txt' },
  })
  assert.equal(published(), 3)
  settle(true)
  assert.equal(await readInside, true)

  // a protected write prompts despite both grants, and (a) on it records nothing
  for (const promoted of [false, true])
  {
    const protectedWrite = runtime.requestToolApproval(run, {
      toolName: 'write_file',
      args: { path: '.git/config' },
      promoted,
      protectedPath: true,
    })
    const before = published()
    settle({ approved: true, always: true, persist: true })
    assert.equal(await protectedWrite, true)
    const again = runtime.requestToolApproval(run, {
      toolName: 'write_file',
      args: { path: '.git/config' },
      promoted,
      protectedPath: true,
    })
    assert.equal(published(), before + 1)
    settle(false)
    assert.equal(await again, false)
  }

  await runtime.shutdown()
})

test('persisted grants follow the active Agent workspace across a resume', async () =>
{
  class WorkspaceAgent extends FakeAgent
  {
    constructor(readonly cwd: string)
    {
      super(cwd)
    }
  }
  const workspaceA = await tempDir('coral-grants-a-')
  const workspaceB = await tempDir('coral-grants-b-')
  workspaceToolGrants(workspaceA).trust('bash')

  const prompts: Array<ActivePrompt | null> = []
  const runtime = new InteractiveSessionRuntime<WorkspaceAgent>(
    {
      persist: (_agent, target) => target,
      recordTelemetry: () => undefined,
      onPromptChange: (prompt) => prompts.push(prompt),
      onSessionChange: () => undefined,
      onTransitionChange: () => undefined,
      toolGrants: (agent) => workspaceToolGrants(agent.cwd),
    },
    new WorkspaceAgent(workspaceA),
    null
  )
  const published = () => prompts.filter(Boolean).length

  // workspace A's persisted grant approves in A
  const inA = runtime.beginOperation('turn')
  assert.ok(inA)
  assert.equal(
    await runtime.requestToolApproval(inA, {
      toolName: 'bash',
      args: { command: 'ls' },
    }),
    true
  )
  assert.equal(published(), 0)
  runtime.completeTurn(inA)

  // after resuming a session rooted in B, bash prompts and (p) persists to B
  await runtime.replaceAgent(new WorkspaceAgent(workspaceB), null)
  const inB = runtime.beginOperation('turn')
  assert.ok(inB)
  const approval = runtime.requestToolApproval(inB, {
    toolName: 'bash',
    args: { command: 'ls' },
  })
  assert.equal(published(), 1)
  const prompt = prompts.at(-1)
  assert.ok(prompt && prompt.kind === 'tool')
  runtime.settlePrompt(prompt.id, {
    approved: true,
    always: true,
    persist: true,
  })
  assert.equal(await approval, true)
  assert.deepEqual(
    workspaceToolGrants(workspaceB)
      .list()
      .map((record) => record.toolName),
    ['bash']
  )
  assert.deepEqual(
    workspaceToolGrants(workspaceA)
      .list()
      .map((record) => record.toolName),
    ['bash']
  )
  runtime.completeTurn(inB)

  await runtime.shutdown()
})

test('TUI first-save and resume-save preserve durable compaction metrics', async () =>
{
  const inferenceClient: AgentInferenceClient = {
    startKeepAlive()
    {},
    async showModel()
    {
      throw new Error('unexpected model request')
    },
    async listModels()
    {
      return []
    },
    chatStream()
    {
      assert.fail('unexpected inference')
    },
  }
  const options = {
    model: 'test-model',
    host: 'http://ollama.test',
    cwd: process.cwd(),
    think: false,
    mcpMode: 'off' as const,
    mcpConfig: { servers: [], issues: [] },
    inferenceClient,
  }
  const original = buildPrimaryAgent(options)
  const agents = [original]
  try
  {
    original.restoreMessages([{ role: 'user', content: 'Keep this title' }])
    original.restoreSuccessfulCompactionMetrics({
      successfulCount: 5,
      lastCompactedAt: 'legacy opaque timestamp',
    })
    const first = persistAgentSession(original, null)
    assert.ok(first)
    const stored = loadSession(first.id)
    assert.ok(stored)
    assert.equal(stored.meta.compactionCount, 5)
    assert.equal(stored.meta.lastCompactedAt, 'legacy opaque timestamp')

    const resumed = buildPrimaryAgent({ ...options, restored: stored })
    agents.push(resumed)
    assert.equal(resumed.getCompactionCount(), 5)
    assert.equal(resumed.getLastCompactedAt(), 'legacy opaque timestamp')
    resumed.restoreMessages([
      ...resumed.getMessages(),
      { role: 'user', content: 'An unrelated later turn' },
    ])
    assert.ok(persistAgentSession(resumed, stored.meta))
    const saved = loadSession(first.id)
    assert.ok(saved)
    assert.equal(saved.meta.compactionCount, 5)
    assert.equal(saved.meta.lastCompactedAt, 'legacy opaque timestamp')
    assert.equal(saved.meta.createdAt, first.createdAt)
    assert.equal(saved.meta.title, 'Keep this title')

    const legacy = structuredClone(stored)
    delete legacy.meta.compactionCount
    delete legacy.meta.lastCompactedAt
    const legacyAgent = buildPrimaryAgent({ ...options, restored: legacy })
    agents.push(legacyAgent)
    assert.equal(legacyAgent.getCompactionCount(), 0)
    assert.equal(legacyAgent.getLastCompactedAt(), null)

    resumed.clearHistory()
    resumed.resetSessionMetrics()
    assert.ok(persistAgentSession(resumed, saved.meta))
    const cleared = loadSession(first.id)
    assert.equal(cleared?.meta.compactionCount, 0)
    assert.equal(cleared?.meta.lastCompactedAt, undefined)
  }
  finally
  {
    await Promise.all(agents.map((agent) => agent.dispose()))
  }
})

test('fork saves the complete parent, preserves files, and binds future saves only to the child', async () =>
{
  const cwd = await tempDir('coral-fork-')
  const file = join(cwd, 'current.txt')
  writeFileSync(file, 'current files')
  const { agent } = makeFakeAgent(cwd, [], {
    mcpMode: 'off',
    todoState: new AgentTodoState([
      { content: 'current task', status: 'in_progress' },
    ]),
  })
  agent.restoreMessages([
    { role: 'user', content: 'first' },
    { role: 'assistant', content: 'answer' },
    { role: 'user', content: 'second' },
  ])
  const boundary = agent
    .getMessages()
    .findIndex((message) => message.content === 'second')
  agent.restoreUndoStack(
    [
      {
        startIndex: 1,
        endIndex: boundary,
        userMessage: 'first',
        messages: agent.getMessages().slice(1, boundary),
        changes: [{ path: file, before: 'old files', after: 'current files' }],
      },
    ],
    []
  )
  const parent = persistAgentSession(agent, null)!
  let prompt: ActivePrompt | null = null
  const runtime = new InteractiveSessionRuntime(
    {
      persist: persistAgentSession,
      recordTelemetry()
      {},
      onPromptChange(value)
      {
        prompt = value
      },
      onSessionChange()
      {},
      onTransitionChange()
      {},
    },
    agent,
    parent
  )
  const grantTurn = runtime.beginOperation('turn')!
  const grant = runtime.requestToolApproval(grantTurn, {
    toolName: 'bash',
    args: {},
  })
  runtime.settlePrompt(prompt!.id, { approved: true, always: true })
  assert.equal(await grant, true)
  runtime.completeTurn(grantTurn)
  const command = runtime.beginOperation('command')!
  const failed = forkAgentSession(agent, boundary, {
    isCurrent: () => true,
    saveParent: () => null,
    adopt: () => assert.fail('must not adopt'),
  })
  assert.equal(failed.status, 'error')
  assert.equal(runtime.getSessionId(), parent.id)
  assert.equal(agent.getMessages().at(-1)?.content, 'second')
  let childAgent = agent
  const result = forkAgentSession(agent, boundary, {
    isCurrent: () => runtime.acceptsCommandEvent(command),
    saveParent: () => runtime.saveOperation(command),
    adopt(child)
    {
      assert.deepEqual(child.undo, [])
      assert.deepEqual(child.redo, [])
      assert.deepEqual(child.todos, agent.getTodos())
      assert.equal(child.meta.title, `${parent.title} (fork)`)
      childAgent = makeFakeAgent(cwd, [], {
        mcpMode: 'off',
        todoState: new AgentTodoState(child.todos),
      }).agent
      childAgent.restoreMessages(child.messages)
      void runtime.replaceAgent(childAgent, child.meta, {
        preserveCommand: true,
      })
      return true
    },
  })
  if (result.status !== 'forked') assert.fail(result.message)
  runtime.finishCommand(command)
  childAgent.restoreMessages([
    ...childAgent.getMessages(),
    { role: 'user', content: 'child only' },
  ])
  const turn = runtime.beginOperation('turn')!
  // widen past the null assignment; onPromptChange sets it during the request
  prompt = null as ActivePrompt | null
  const childApproval = runtime.requestToolApproval(turn, {
    toolName: 'bash',
    args: {},
  })
  assert.ok(prompt, 'fork must reset the parent approval grant')
  runtime.settlePrompt(prompt!.id, false)
  assert.equal(await childApproval, false)
  runtime.completeTurn(turn)
  assert.equal(loadSession(parent.id)?.undo?.length, 1)
  assert.equal(loadSession(parent.id)?.messages.at(-1)?.content, 'second')
  assert.equal(
    loadSession(result.childId)?.messages.at(-1)?.content,
    'child only'
  )
  assert.equal(readFileSync(file, 'utf8'), 'current files')
  const recovery = forkAgentSession(
    childAgent,
    childAgent
      .getMessages()
      .findIndex((message) => message.content === 'child only'),
    {
      isCurrent: () => true,
      saveParent: () =>
        persistAgentSession(childAgent, loadSession(result.childId)!.meta),
      adopt: () => false,
    }
  )
  assert.equal(recovery.status, 'error')
  if (recovery.status === 'error')
    assert.ok(recovery.childId && loadSession(recovery.childId))
  await runtime.shutdown()
})

test('a rejection reason reaches the approval caller while plain answers stay booleans', async () =>
{
  const prompts: Array<ActivePrompt | null> = []
  const runtime = makeRuntime(new FakeAgent('reason'), null, {
    onPromptChange: (prompt) => prompts.push(prompt),
  })
  const settle = (settlement: PromptSettlement) =>
  {
    const prompt = prompts.at(-1)
    assert.ok(prompt && prompt.kind === 'tool')
    assert.equal(runtime.settlePrompt(prompt.id, settlement), true)
  }
  const run = runtime.beginOperation('turn')
  assert.ok(run)
  const request = { toolName: 'bash', args: { command: 'ls' } }

  const withReason = runtime.requestToolApproval(run, request)
  settle({ approved: false, reason: '  use list_files  ' })
  assert.deepEqual(await withReason, {
    approved: false,
    reason: 'use list_files',
  })

  const blank = runtime.requestToolApproval(run, request)
  settle({ approved: false, reason: '   ' })
  assert.equal(await blank, false)

  const plain = runtime.requestToolApproval(run, request)
  settle(false)
  assert.equal(await plain, false)

  // a reason on an approval is ignored and the grant path is untouched
  const approved = runtime.requestToolApproval(run, request)
  settle({ approved: true, reason: 'ignored' })
  assert.equal(await approved, true)
  const again = runtime.requestToolApproval(run, request)
  assert.equal(prompts.filter(Boolean).length, 5)
  settle(true)
  assert.equal(await again, true)

  await runtime.shutdown()
})
