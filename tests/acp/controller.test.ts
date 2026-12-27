// tests/acp/controller.test.ts
// prove Coral's first-party ACP lifecycle through the official SDK

import { strict as assert } from 'node:assert'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import * as acp from '@agentclientprotocol/sdk/unstable'
import type {
  AcceptedTurn,
  AgentEvents,
  AgentRunOutcome,
} from '../../src/agent/contracts.js'
import { Agent } from '../../src/agent/agent.js'
import { createRequestBudgetBreakdown } from '../../src/agent/request/budget.js'
import { CoralAcpController } from '../../src/acp/controller.js'
import { OllamaClient } from '../../src/ollama/client.js'
import { SessionPersistenceError } from '../../src/session/errors.js'
import {
  createSession,
  loadSession,
  retryProviderSessionSave,
  saveProviderSession,
  saveProviderSessionMetadata,
} from '../../src/session/store.js'
import type { SessionData } from '../../src/session/types.js'
import type {
  OllamaMessage,
  ReliabilityStats,
} from '../../src/types/inference.js'
import { withDeadline } from '../helpers/deadline.js'
import { isolateFixtureEnv } from '../helpers/fixture-env.js'
import { makeFakeAgent } from '../helpers/agent-harness.js'

type FakeRunMode =
  | 'cancel_after_done'
  | 'complete'
  | 'doom_loop'
  | 'failed'
  | 'iteration_limited'
  | 'missing_anchor'
  | 'wait_for_cancel'
  | 'wait_for_permission_cancel'
  | 'wait_for_tool_cancel'

interface FakeAgentHooks
{
  onCompact?: import('../../src/agent/agent.js').Agent['forceCompactOutcome']
  onBlocked?: () => void
  onDispose?: () => Promise<void>
  onStart?: () => void
  onSwitch?: (model: string) => Promise<void>
}

function waitForAbort(signal?: AbortSignal): Promise<void>
{
  if (signal?.aborted) return Promise.resolve()
  return new Promise((resolve) =>
    signal?.addEventListener('abort', () => resolve(), { once: true })
  )
}

class FakeAcpAgent
{
  private messages: OllamaMessage[]
  private model: string
  private nextTurn = 0
  private readonly turnStarts = new Map<string, number>()
  private produced = false
  turnCount = 0

  constructor(
    model: string,
    private readonly cwd: string,
    restored: SessionData | undefined,
    private readonly mode: FakeRunMode,
    private readonly hooks: FakeAgentHooks
  )
  {
    const tail =
      restored?.messages[0]?.role === 'system'
        ? restored.messages.slice(1)
        : (restored?.messages ?? [])
    this.model = model
    this.messages = [
      { role: 'system', content: `System for ${model}` },
      ...structuredClone(tail),
    ]
  }

  forceCompactOutcome(signal?: AbortSignal)
  {
    return (
      this.hooks.onCompact?.(signal) ??
      Promise.resolve({ status: 'unchanged' } as const)
    )
  }

  acceptTurn(input: string): AcceptedTurn
  {
    const turnId = randomUUID()
    this.nextTurn++
    this.turnStarts.set(turnId, this.messages.length)
    this.messages.push({ role: 'user', content: input })
    this.turnCount++
    return {
      id: Symbol(turnId),
      input: { content: input },
    }
  }

  // every fake turn starts running at once, so there is never one to release
  releaseAcceptedTurn(): boolean
  {
    return false
  }

  // the fake makes no model requests, so there is no effort to apply
  setEffort(): void
  {}

  async runAcceptedTurn(
    _accepted: AcceptedTurn,
    events: AgentEvents,
    signal?: AbortSignal
  ): Promise<AgentRunOutcome>
  {
    this.hooks.onStart?.()
    if (this.mode === 'wait_for_cancel')
    {
      this.hooks.onBlocked?.()
      await waitForAbort(signal)
      events.onDone()
      return { status: 'cancelled' }
    }

    if (
      this.mode === 'wait_for_tool_cancel' ||
      this.mode === 'wait_for_permission_cancel'
    )
    {
      const args = { command: 'wait' }
      events.onToolCall('bash', args, 0)
      this.hooks.onBlocked?.()
      if (this.mode === 'wait_for_permission_cancel')
      {
        try
        {
          await events.onToolApproval('bash', args, undefined, 0)
        }
        catch
        {
          // cancellation is the expected permission settlement in this mode
        }
      }
      else await waitForAbort(signal)
      events.onToolResult(
        'bash',
        '',
        signal?.aborted ? 'Tool call interrupted' : 'permission rejected',
        0
      )
      this.messages.push({
        role: 'assistant',
        content: '',
        tool_calls: [
          {
            type: 'function',
            function: { index: 0, name: 'bash', arguments: args },
          },
        ],
      })
      this.messages.push({
        role: 'tool',
        tool_name: 'bash',
        content: 'Error: Tool call interrupted',
      })
      events.onDone()
      return { status: signal?.aborted ? 'cancelled' : 'completed' }
    }

    if (this.mode === 'iteration_limited')
    {
      events.onIterationLimit?.()
      events.onDone()
      return { status: 'iteration_limit' }
    }

    if (this.mode === 'doom_loop')
    {
      const proceed = await events.onDoomLoop?.(
        'Coral called read_file with identical arguments 3 times.'
      )
      events.onDone()
      return { status: proceed ? 'completed' : 'doom_loop_stopped' }
    }

    // the Agent settles, then a cancel lands before the controller responds
    if (this.mode === 'cancel_after_done')
    {
      events.onToken('finished')
      this.messages.push({ role: 'assistant', content: 'finished' })
      this.produced = true
      events.onDone()
      this.hooks.onBlocked?.()
      await waitForAbort(signal)
      return { status: 'completed' }
    }

    if (this.mode === 'failed')
    {
      const error = new Error('fake inference failed')
      events.onError(error)
      return { status: 'failed', error }
    }

    const response = `reply-${this.turnCount}`
    events.onToken(response)
    events.onUsage?.({
      promptTokens: 10,
      completionTokens: 4,
      firstContentMs: 125,
      evalDurationNs: 100_000_000,
      totalPromptTokens: this.turnCount * 10,
      totalCompletionTokens: this.turnCount * 4,
      totalCachedPromptTokens: 0,
      contextTokens: 14,
      totalPromptEvalDurationNs: 0,
      totalEvalDurationNs: 0,
    })
    events.onAnswer?.()
    this.messages.push({ role: 'assistant', content: response })
    this.produced = true
    events.onDone()
    return { status: 'completed' }
  }

  async switchModel(model: string): Promise<void>
  {
    await this.hooks.onSwitch?.(model)
    this.model = model
    this.messages[0] = { role: 'system', content: `System for ${model}` }
  }

  restoreMessages(messages: OllamaMessage[]): void
  {
    this.messages = structuredClone(messages)
  }

  restoreUndoStack(): void
  {}

  getMessages(): OllamaMessage[]
  {
    if (this.mode === 'missing_anchor')
      throw new Error('cannot capture native snapshot')
    return structuredClone(this.messages)
  }

  getSettledTurnStartIndex(turnId: string): number | undefined
  {
    if (this.mode === 'missing_anchor') return undefined
    return this.turnStarts.get(turnId)
  }

  getTodos(): []
  {
    return []
  }

  exportUndoStateForPersistence(): { undo: []; redo: [] }
  {
    return { undo: [], redo: [] }
  }

  getModel(): string
  {
    return this.model
  }

  getCwd(): string
  {
    return this.cwd
  }

  getCompactionCount(): number
  {
    return 0
  }

  getLastCompactedAt(): null
  {
    return null
  }

  getIdleBudget()
  {
    return createRequestBudgetBreakdown(
      32_768,
      {
        storedHistory: this.messages.length * 10,
        activeTurnBase: 7,
        toolDefinitions: 500,
        systemBase: 100,
      },
      undefined,
      12_000,
      true,
      1.2
    )
  }

  getFrozenPrefix(): { contextWindow: number }
  {
    return { contextWindow: 32_768 }
  }

  hasProducedTurn(): boolean
  {
    return this.produced
  }

  getReliabilityTelemetry(): Array<{
    model: string
    stats: ReliabilityStats
  }>
  {
    return []
  }

  async dispose(): Promise<void>
  {
    await this.hooks.onDispose?.()
  }
}

async function withCoralHome<T>(run: (cwd: string) => Promise<T>): Promise<T>
{
  const root = await mkdtemp(join(tmpdir(), 'coral-acp-test-'))
  const cwd = await mkdtemp(join(root, 'workspace-'))
  const restore = isolateFixtureEnv(root)
  process.env.CORAL_HOME = join(root, 'home')
  try
  {
    return await run(cwd)
  }
  finally
  {
    restore()
    await rm(root, { recursive: true, force: true })
  }
}

function controller(
  mode: FakeRunMode,
  overrides: {
    listModels?: (
      signal?: AbortSignal
    ) => Promise<import('../../src/types/inference.js').Model[]>
    saveTurn?: typeof saveProviderSession
    saveMetadata?: typeof saveProviderSessionMetadata
    retryTurn?: typeof retryProviderSessionSave
  } = {},
  hooks: FakeAgentHooks = {}
): {
  controller: CoralAcpController
  agents: FakeAcpAgent[]
}
{
  const agents: FakeAcpAgent[] = []
  const instance = new CoralAcpController(
    { host: 'http://ollama.test', model: 'model-a' },
    {
      createAgent: (model, cwd, restored) =>
      {
        const agent = new FakeAcpAgent(model, cwd, restored, mode, hooks)
        agents.push(agent)
        return agent
      },
      listModels: async () => [
        {
          name: 'model-a',
          size: 1,
          modified_at: '2026-01-01T00:00:00.000Z',
        },
        {
          name: 'model-b',
          size: 1,
          modified_at: '2026-01-02T00:00:00.000Z',
        },
      ],
      ...overrides,
    }
  )
  return { controller: instance, agents }
}

function client(
  updates: acp.SessionNotification[],
  permission: 'allow' | 'reject' | 'wait' = 'allow',
  onPermission?: (request: acp.RequestPermissionRequest) => void
): acp.ClientApp
{
  return acp
    .client({ name: 'coral-test-client' })
    .onNotification(acp.methods.client.session.update, (context) =>
    {
      updates.push(context.params)
    })
    .onRequest(acp.methods.client.session.requestPermission, (context) =>
    {
      onPermission?.(context.params)
      const kind = permission === 'allow' ? 'allow_once' : 'reject_once'
      if (permission === 'wait')
      {
        return new Promise((resolve) =>
        {
          const reject = () =>
            resolve({
              outcome: {
                outcome: 'selected',
                optionId: context.params.options.find(
                  (option) => option.kind === 'reject_once'
                )!.optionId,
              },
            })
          if (context.signal.aborted) reject()
          else context.signal.addEventListener('abort', reject, { once: true })
        })
      }
      return {
        outcome: {
          outcome: 'selected',
          optionId: context.params.options.find(
            (option) => option.kind === kind
          )!.optionId,
        },
      }
    })
}

async function initialize(
  context: acp.ClientContext,
  clientCapabilities: acp.ClientCapabilities = {}
): Promise<void>
{
  const response = await context.request(acp.methods.agent.initialize, {
    protocolVersion: acp.PROTOCOL_VERSION,
    clientCapabilities,
  })
  assert.deepEqual(response.agentCapabilities, {
    ...(clientCapabilities._meta?.['coral.dev/session'] === 1
      ? { _meta: clientCapabilities._meta }
      : {}),
    loadSession: false,
    promptCapabilities: {},
    mcpCapabilities: {},
    sessionCapabilities: { resume: {}, close: {} },
  })
  assert.equal(response.authMethods, undefined)
}

test('shutdown cancels pending session setup without acquiring a session', async () =>
{
  await withCoralHome(async (cwd) =>
  {
    const started = Promise.withResolvers<void>()
    const run = controller('complete', {
      listModels: async (signal) =>
      {
        started.resolve()
        await waitForAbort(signal)
        signal?.throwIfAborted()
        return []
      },
    })
    await client([]).connectWith(run.controller.createApp(), async (cx) =>
    {
      await initialize(cx)
      const pending = assert.rejects(
        cx.request(acp.methods.agent.session.new, {
          cwd,
          mcpServers: [],
        })
      )
      await started.promise
      await assert.rejects(
        cx.request(acp.methods.agent.session.new, {
          cwd,
          mcpServers: [],
        }),
        /being prepared/
      )
      await run.controller.shutdown()
      await pending
      assert.equal(run.agents.length, 0)
      const { existsSync } = await import('node:fs')
      assert.equal(existsSync(join(process.env.CORAL_HOME!, 'sessions')), false)
    })
  })
})

test('negotiated snapshots survive settlement and resume without replaying counters', async () =>
{
  await withCoralHome(async (cwd) =>
  {
    let sessionId = ''
    const generations = new Set<unknown>()
    for (const resume of [false, true])
    {
      const run = controller('complete')
      const updates: acp.SessionNotification[] = []
      await client(updates).connectWith(
        run.controller.createApp(),
        async (cx) =>
        {
          const capabilities = { _meta: { 'coral.dev/session': 1 } }
          await initialize(cx, capabilities)
          if (resume)
            await cx.request(acp.methods.agent.session.resume, {
              cwd,
              sessionId,
              mcpServers: [],
            })
          else
          {
            const created = await cx.request(acp.methods.agent.session.new, {
              cwd,
              mcpServers: [],
            })
            sessionId = created.sessionId
            await cx.request(acp.methods.agent.session.prompt, {
              sessionId,
              prompt: [{ type: 'text', text: 'private draft' }],
            })
          }
          const samples = updates.flatMap(({ update }) =>
            update.sessionUpdate === 'usage_update'
              ? [update._meta?.['coral.dev/session'] as Record<string, unknown>]
              : []
          )
          assert.deepEqual(
            samples.map((s) => s.revision),
            resume ? [1] : [1, 2, 3]
          )
          assert.equal(JSON.stringify(samples).includes('private draft'), false)
          generations.add(samples[0]!.generation)
          const idle = samples.at(-1)!
          assert.equal(idle.turn, undefined)
          assert.equal(
            (idle.budget as { promptLimit: number }).promptLimit,
            10_000
          )
          if (!resume)
          {
            assert.equal(
              (samples[1]!.turn as { inputTokens: number }).inputTokens,
              10
            )
            assert.equal((idle.lastReply as { evalMs: number }).evalMs, 100)
          }
        }
      )
      await run.controller.shutdown()
    }
    assert.equal(generations.size, 2)
  })
})

test('manual compaction only acknowledges a persisted replacement', async () =>
{
  await withCoralHome(async (cwd) =>
  {
    let saves = 0
    let rolledBack = false
    let result: 'unchanged' | 'cancelled' | 'stale' | 'replaced' = 'unchanged'
    const run = controller(
      'complete',
      {
        saveTurn: (input) =>
        {
          if (++saves === 1) throw new Error('disk full')
          return saveProviderSession(input)
        },
        retryTurn: () => assert.fail('a rolled-back summary cannot be retried'),
      },
      {
        onCompact: async () =>
        {
          if (result === 'stale') return { status: result, error: 'changed' }
          if (result !== 'replaced') return { status: result }
          return {
            status: result,
            rollback: () =>
            {
              rolledBack = true
              return true
            },
            result: {
              type: 'summarized',
              beforeTokens: 4000,
              afterTokens: 400,
              beforeMessages: 7,
              afterMessages: 2,
            },
          }
        },
      }
    )
    const updates: acp.SessionNotification[] = []
    await client(updates).connectWith(
      run.controller.createApp(),
      async (cx) =>
      {
        await initialize(cx, {
          _meta: { 'coral.dev/session': 1, 'coral.dev/compact': 1 },
          session: { compaction: {} },
        })
        const { sessionId } = await cx.request(acp.methods.agent.session.new, {
          cwd,
          mcpServers: [],
        })
        const compact = () => cx.request('_coral/compact', { sessionId })
        await assert.rejects(
          cx.request('_coral/compact', { sessionId, extra: 'no' })
        )
        for (const status of ['unchanged', 'cancelled', 'stale'] as const)
        {
          result = status
          assert.deepEqual(await compact(), { status })
        }
        assert.equal(saves, 0)
        result = 'replaced'
        await assert.rejects(compact(), /Saving failed/)
        assert.equal(rolledBack, true)
        assert.deepEqual(await compact(), { status: 'saved' })
        assert.equal(saves, 2)
        assert.deepEqual(
          updates.flatMap(({ update }) =>
            update.sessionUpdate === 'compaction_update' ? [update.status] : []
          ),
          ['failed', 'completed']
        )
      }
    )
    await run.controller.shutdown()
  })
})

test('official SDK lifecycle persists turns, model changes, and resume without replay', async () =>
{
  await withCoralHome(async (cwd) =>
  {
    const updates: acp.SessionNotification[] = []
    const first = controller('complete')
    let sessionId = ''
    await client(updates).connectWith(
      first.controller.createApp(),
      async (cx) =>
      {
        await initialize(cx)
        const created = await cx.request(acp.methods.agent.session.new, {
          cwd,
          mcpServers: [],
        })
        sessionId = created.sessionId
        assert.equal(first.agents.length, 1)

        const prompt = await cx.request(acp.methods.agent.session.prompt, {
          sessionId,
          prompt: [{ type: 'text', text: 'first turn' }],
        })
        assert.equal(prompt.stopReason, 'end_turn')
        assert.deepEqual(prompt.usage, {
          totalTokens: 14,
          inputTokens: 10,
          outputTokens: 4,
        })

        const model = await cx.request(
          acp.methods.agent.session.setConfigOption,
          { sessionId, configId: 'model', value: 'model-b' }
        )
        assert.equal(model.configOptions[0]!.currentValue, 'model-b')
        await cx.request(acp.methods.agent.session.close, { sessionId })
      }
    )
    await first.controller.shutdown()

    const persisted = loadSessionForTest(sessionId)
    assert.equal(persisted.meta.model, 'model-b')
    assert.equal(persisted.meta.title, 'first turn')
    assert.equal(
      persisted.messages.filter((message) => message.role !== 'system').length,
      2
    )

    updates.length = 0
    const resumed = controller('complete')
    await client(updates).connectWith(
      resumed.controller.createApp(),
      async (cx) =>
      {
        await initialize(cx)
        await cx.request(acp.methods.agent.session.resume, {
          sessionId,
          cwd,
          mcpServers: [],
        })
        assert.equal(updates.length, 0)
        const prompt = await cx.request(acp.methods.agent.session.prompt, {
          sessionId,
          prompt: [{ type: 'text', text: 'second turn' }],
        })
        assert.equal(prompt.stopReason, 'end_turn')
        assert.deepEqual(prompt.usage, {
          totalTokens: 14,
          inputTokens: 10,
          outputTokens: 4,
        })
        await cx.request(acp.methods.agent.session.close, { sessionId })
      }
    )
    await resumed.controller.shutdown()
    const afterResume = loadSessionForTest(sessionId)
    assert.equal(afterResume.meta.messageCount, 4)
    assert.equal(afterResume.meta.title, 'first turn')
  })
})

test('default ACP Agent preserves restored compaction metrics during metadata saves', async (t) =>
{
  t.mock.method(OllamaClient.prototype, 'startKeepAlive', () => undefined)
  t.mock.method(OllamaClient.prototype, 'listModels', async () => [
    { name: 'model-a', size: 1, modified_at: '' },
    { name: 'model-b', size: 1, modified_at: '' },
  ])
  t.mock.method(OllamaClient.prototype, 'showModel', async () =>
  {
    throw new Error('unexpected model request')
  })
  t.mock.method(OllamaClient.prototype, 'chatStream', () =>
  {
    assert.fail('unexpected inference')
  })
  await withCoralHome(async (cwd) =>
  {
    const meta = createSession(
      'model-a',
      cwd,
      [
        { role: 'system', content: 'Stored system' },
        { role: 'user', content: 'Historical conversation' },
      ],
      [],
      [],
      [],
      'Named historical session',
      { compactionCount: 7, lastCompactedAt: 'legacy opaque timestamp' }
    )
    const instance = new CoralAcpController({
      host: 'http://ollama.test',
      model: 'model-a',
    })
    try
    {
      await client([]).connectWith(instance.createApp(), async (cx) =>
      {
        await initialize(cx)
        await cx.request(acp.methods.agent.session.resume, {
          sessionId: meta.id,
          cwd,
          mcpServers: [],
        })
        await cx.request(acp.methods.agent.session.setConfigOption, {
          sessionId: meta.id,
          configId: 'model',
          value: 'model-b',
        })
        await cx.request(acp.methods.agent.session.close, {
          sessionId: meta.id,
        })
      })
      const saved = loadSessionForTest(meta.id)
      assert.equal(saved.meta.model, 'model-b')
      assert.equal(saved.meta.compactionCount, 7)
      assert.equal(saved.meta.lastCompactedAt, 'legacy opaque timestamp')
      assert.equal(saved.meta.createdAt, meta.createdAt)
      assert.equal(saved.meta.title, 'Named historical session')
    }
    finally
    {
      await instance.shutdown()
    }
  })
})

test('ACP refuses client MCP and unsupported modes before running an Agent', async () =>
{
  await withCoralHome(async (cwd) =>
  {
    const first = controller('complete')
    await client([]).connectWith(first.controller.createApp(), async (cx) =>
    {
      await initialize(cx)
      await assert.rejects(
        cx.request(acp.methods.agent.session.new, {
          cwd,
          mcpServers: [
            {
              type: 'http',
              name: 'test',
              url: 'http://localhost:4560/mcp',
              headers: [],
            },
          ],
        }),
        /Client-supplied MCP/
      )
      assert.equal(first.agents.length, 0)
      const { sessionId } = await cx.request(acp.methods.agent.session.new, {
        cwd,
        mcpServers: [],
      })
      await assert.rejects(
        cx.request(acp.methods.agent.session.setConfigOption, {
          sessionId,
          configId: 'coral.runtime-mode',
          value: 'auto',
        }),
        /Unsupported Coral runtime mode/
      )
      await assert.rejects(
        cx.request(acp.methods.agent.session.setMode, {
          sessionId,
          modeId: 'plan',
        }),
        /Unsupported/
      )
      await cx.request(acp.methods.agent.session.close, { sessionId })
    })
    await first.controller.shutdown()
  })
})

// one real Agent turn that writes `path`, w/ the client answering its approval
async function approvalTurn(
  cwd: string,
  path: string,
  answer: 'allow' | 'reject'
): Promise<{
  permissions: acp.RequestPermissionRequest[]
  updates: acp.SessionNotification[]
  saved: SessionData
}>
{
  const permissions: acp.RequestPermissionRequest[] = []
  const updates: acp.SessionNotification[] = []
  const instance = new CoralAcpController(
    { host: 'http://ollama.test', model: 'model-a' },
    {
      listModels: async () => [{ name: 'model-a', size: 1, modified_at: '' }],
      createAgent: (_model, agentCwd) =>
        makeFakeAgent(
          agentCwd,
          async function* (request)
          {
            const settled = request.messages.at(-1)?.role === 'tool'
            yield {
              message: settled
                ? { role: 'assistant', content: 'done' }
                : {
                    role: 'assistant',
                    content: '',
                    tool_calls: [
                      {
                        function: {
                          name: 'write_file',
                          arguments: { path, content: 'ok\n' },
                        },
                      },
                    ],
                  },
              done: true,
            }
          },
          { mcpMode: 'off', verifyEdits: false }
        ).agent,
    }
  )
  try
  {
    const sessionId = await client(updates, answer, (request) =>
      permissions.push(request)
    ).connectWith(instance.createApp(), async (cx) =>
    {
      await initialize(cx)
      const created = await cx.request(acp.methods.agent.session.new, {
        cwd,
        mcpServers: [],
      })
      const result = await cx.request(acp.methods.agent.session.prompt, {
        sessionId: created.sessionId,
        prompt: [{ type: 'text', text: 'write the file' }],
      })
      assert.equal(result.stopReason, 'end_turn')
      await cx.request(acp.methods.agent.session.close, {
        sessionId: created.sessionId,
      })
      return created.sessionId
    })
    return { permissions, updates, saved: loadSessionForTest(sessionId) }
  }
  finally
  {
    await instance.shutdown()
  }
}

test('permission options match the write scope and each call is saved with its result', async () =>
{
  await withCoralHome(async (cwd) =>
  {
    const cases = [
      {
        path: 'result.txt',
        answer: 'allow',
        kinds: ['allow_once', 'allow_always', 'reject_once'],
        protectedPath: false,
        status: 'completed',
        result: /result\.txt/,
      },
      {
        path: '.git/hooks/pre-commit',
        answer: 'reject',
        kinds: ['allow_once', 'reject_once'],
        protectedPath: true,
        status: 'failed',
        result: /rejected by user/,
      },
    ] as const
    for (const expected of cases)
    {
      const { path, answer } = expected
      const run = await approvalTurn(cwd, path, answer)

      assert.equal(run.permissions.length, 1, path)
      const { options, toolCall } = run.permissions[0]!
      assert.deepEqual(
        options.map((option) => option.kind),
        expected.kinds
      )
      assert.equal(
        toolCall.title?.startsWith('Protected path: '),
        expected.protectedPath
      )
      const target = join(cwd, path)
      if (answer === 'allow')
        assert.equal(await readFile(target, 'utf8'), 'ok\n')
      else assert.equal(existsSync(target), false)

      const call = run.updates.find(
        ({ update }) => update.sessionUpdate === 'tool_call'
      )?.update
      assert.ok(call?.sessionUpdate === 'tool_call')
      assert.equal(call.kind, 'edit')
      const last = run.updates.findLast(
        ({ update }) =>
          update.sessionUpdate === 'tool_call_update' &&
          update.toolCallId === call.toolCallId
      )?.update
      assert.ok(last?.sessionUpdate === 'tool_call_update')
      assert.equal(last.status, expected.status)

      const saved = run.saved.messages.filter(({ role }) => role !== 'system')
      assert.deepEqual(
        saved.map(({ role }) => role),
        ['user', 'assistant', 'tool', 'assistant']
      )
      assert.deepEqual(
        saved[1]!.tool_calls?.map((entry) => [
          entry.function.name,
          entry.function.arguments,
        ]),
        [['write_file', { path, content: 'ok\n' }]]
      )
      assert.equal(saved[2]!.tool_name, 'write_file')
      assert.match(saved[2]!.content, expected.result)
    }
  })
})

test('a chosen effort reaches the next request mid-turn and survives model and provider switches', async () =>
{
  await withCoralHome(async (cwd) =>
  {
    const models = ['openai/test-a', 'openai/test-b', 'anthropic/test-c']
    const listed = models.map((name) => ({ name, size: 0, modified_at: '' }))
    const requests: Array<[string, string | undefined]> = []
    const parked = Promise.withResolvers<void>()
    const proceed = Promise.withResolvers<void>()
    const instance = new CoralAcpController(
      { host: 'http://ollama.test', model: models[0] },
      {
        listModels: async () => listed,
        createAgent: (model, agentCwd) =>
          new Agent(model, 'http://ollama.test', agentCwd, {
            mcpMode: 'off',
            inferenceClient: {
              startKeepAlive()
              {},
              listModels: async () => listed,
              showModel: async () => ({
                contextLength: 100_000,
                hosted: { maxOutputTokens: 16_384 },
              }),
              async *chatStream(request)
              {
                requests.push([request.model, request.effort])
                if (requests.length > 1)
                {
                  yield {
                    message: { role: 'assistant', content: 'done' },
                    done: true,
                  }
                  return
                }
                // hold the first request open so effort changes inside its turn
                parked.resolve()
                await proceed.promise
                yield {
                  message: {
                    role: 'assistant',
                    content: '',
                    tool_calls: [
                      { function: { name: 'list_files', arguments: {} } },
                    ],
                  },
                  done: true,
                }
              },
            },
          }),
      }
    )
    try
    {
      await client([]).connectWith(instance.createApp(), async (cx) =>
      {
        await initialize(cx, { _meta: { 'coral.dev/session': 1 } })
        const { sessionId } = await cx.request(acp.methods.agent.session.new, {
          cwd,
          mcpServers: [],
        })
        const prompt = () =>
          cx.request(acp.methods.agent.session.prompt, {
            sessionId,
            prompt: [{ type: 'text', text: 'continue' }],
          })
        // set one option & return the effort the client is then shown
        const setOption = async (configId: string, value: string) =>
        {
          const { configOptions } = await cx.request(
            acp.methods.agent.session.setConfigOption,
            { sessionId, configId, value }
          )
          return configOptions.find((option) => option.id === 'coral.effort')
            ?.currentValue
        }

        assert.equal(await setOption('coral.effort', 'low'), 'low')
        const active = prompt()
        // a turn that ends early must fail the test, not hang it
        await withDeadline(
          Promise.race([parked.promise, active]),
          'the first ACP request'
        )
        try
        {
          assert.equal(
            await withDeadline(
              setOption('coral.effort', 'medium'),
              'the in-turn effort change'
            ),
            'medium'
          )
        }
        finally
        {
          proceed.resolve()
        }
        assert.equal(
          (await withDeadline(active, 'the resumed ACP response')).stopReason,
          'end_turn'
        )

        for (const model of models.slice(1))
        {
          assert.equal(await setOption('model', model), 'medium')
          assert.equal((await prompt()).stopReason, 'end_turn')
        }
        assert.deepEqual(requests, [
          ['openai/test-a', 'low'],
          ['openai/test-a', 'medium'],
          ['openai/test-b', 'medium'],
          ['anthropic/test-c', 'medium'],
        ])
        await cx.request(acp.methods.agent.session.close, { sessionId })
      })
    }
    finally
    {
      proceed.resolve()
      await instance.shutdown()
    }
  })
})

test('cancel aborts the active inference and settles the prompt as cancelled', async () =>
{
  await withCoralHome(async (cwd) =>
  {
    const started = Promise.withResolvers<void>()
    const run = controller(
      'wait_for_cancel',
      {},
      {
        onBlocked: () => started.resolve(),
      }
    )
    await client([]).connectWith(run.controller.createApp(), async (cx) =>
    {
      await initialize(cx)
      const { sessionId } = await cx.request(acp.methods.agent.session.new, {
        cwd,
        mcpServers: [],
      })
      const prompt = cx.request(acp.methods.agent.session.prompt, {
        sessionId,
        prompt: [{ type: 'text', text: 'wait' }],
      })
      await started.promise
      await cx.notify(acp.methods.agent.session.cancel, { sessionId })
      assert.equal((await prompt).stopReason, 'cancelled')
      await cx.request(acp.methods.agent.session.close, { sessionId })
    })
    await run.controller.shutdown()
  })
})

test('cancel also settles blocked tool execution and permission requests', async () =>
{
  await withCoralHome(async (cwd) =>
  {
    for (const mode of [
      'wait_for_tool_cancel',
      'wait_for_permission_cancel',
    ] as const)
    {
      const blocked = Promise.withResolvers<void>()
      const permission = Promise.withResolvers<void>()
      const run = controller(
        mode,
        {},
        {
          onBlocked: () => blocked.resolve(),
        }
      )
      const permissionMode =
        mode === 'wait_for_permission_cancel' ? 'wait' : 'allow'
      const updates: acp.SessionNotification[] = []
      await client(updates, permissionMode, () =>
        permission.resolve()
      ).connectWith(run.controller.createApp(), async (cx) =>
      {
        await initialize(cx)
        const { sessionId } = await cx.request(acp.methods.agent.session.new, {
          cwd,
          mcpServers: [],
        })
        const prompt = cx.request(acp.methods.agent.session.prompt, {
          sessionId,
          prompt: [{ type: 'text', text: `cancel ${mode}` }],
        })
        await blocked.promise
        if (mode === 'wait_for_permission_cancel') await permission.promise
        await cx.notify(acp.methods.agent.session.cancel, { sessionId })
        assert.equal((await prompt).stopReason, 'cancelled')
        // the interrupted call's terminal update flushes before the response
        const call = updates.find(
          (entry) => entry.update.sessionUpdate === 'tool_call'
        )?.update as { toolCallId: string } | undefined
        assert.ok(call)
        assert.ok(
          updates.some(
            (entry) =>
              entry.update.sessionUpdate === 'tool_call_update' &&
              entry.update.toolCallId === call.toolCallId &&
              entry.update.status === 'failed'
          )
        )
        await cx.request(acp.methods.agent.session.close, { sessionId })
      })
      await run.controller.shutdown()
    }
  })
})

// resume a session big enough that its next prompt compacts first, & return
// the compaction updates & reply that arrived before the prompt response
async function compactionUpdates(
  capabilities: acp.ClientCapabilities,
  cancelDuringSummary: boolean
): Promise<{ updates: unknown[]; stopReason: string }>
{
  return withCoralHome(async (cwd) =>
  {
    const history: OllamaMessage[] = Array.from({ length: 90 }, (_, index) => ({
      role: index % 2 === 0 ? 'user' : 'assistant',
      content: `message ${index} ${'x'.repeat(200)}`,
    }))
    const meta = createSession('model-a', cwd, history)
    const summarizing = Promise.withResolvers<void>()
    const instance = new CoralAcpController(
      { host: 'http://ollama.test', model: 'model-a' },
      {
        listModels: async () => [{ name: 'model-a', size: 1, modified_at: '' }],
        createAgent: (_model, agentCwd, restored) =>
        {
          const { agent } = makeFakeAgent(
            agentCwd,
            async function* (request, signal)
            {
              if (!request.tools)
              {
                summarizing.resolve()
                if (cancelDuringSummary) await waitForAbort(signal)
              }
              const content = request.tools ? 'done' : 'private summary'
              yield { message: { role: 'assistant', content }, done: true }
            },
            { numCtx: 8_192, mcpMode: 'off' }
          )
          agent.restoreMessages(restored!.messages)
          return agent
        },
      }
    )
    const received: acp.SessionNotification[] = []
    try
    {
      return await client(received).connectWith(
        instance.createApp(),
        async (cx) =>
        {
          await initialize(cx, capabilities)
          await cx.request(acp.methods.agent.session.resume, {
            sessionId: meta.id,
            cwd,
            mcpServers: [],
          })
          const prompt = cx.request(acp.methods.agent.session.prompt, {
            sessionId: meta.id,
            prompt: [{ type: 'text', text: 'continue' }],
          })
          await summarizing.promise
          if (cancelDuringSummary)
          {
            await cx.notify(acp.methods.agent.session.cancel, {
              sessionId: meta.id,
            })
          }
          const { stopReason } = await prompt
          const updates = received
            .map(({ update }) =>
              update.sessionUpdate === 'agent_message_chunk'
                ? 'reply'
                : structuredClone(update)
            )
            .filter(
              (update) =>
                update === 'reply' ||
                update.sessionUpdate === 'compaction_update'
            )
          return { updates, stopReason }
        }
      )
    }
    finally
    {
      await instance.shutdown()
    }
  })
}

test('compaction reports one shared ID, only to clients that support it, and ends before the response', async () =>
{
  const supported = { session: { compaction: {} } }
  const cases = [
    {
      cancel: false,
      stopReason: 'end_turn',
      ending: 'completed',
      after: ['reply'],
    },
    { cancel: true, stopReason: 'cancelled', ending: 'cancelled', after: [] },
  ]
  for (const { cancel, stopReason, ending, after } of cases)
  {
    const result = await compactionUpdates(supported, cancel)
    const { compactionId } = result.updates[0] as { compactionId: string }
    assert.equal(result.stopReason, stopReason)
    assert.deepEqual(result.updates, [
      {
        sessionUpdate: 'compaction_update',
        compactionId,
        status: 'in_progress',
      },
      { sessionUpdate: 'compaction_update', compactionId, status: ending },
      ...after,
    ])
  }

  const unsupported = await compactionUpdates({}, false)
  assert.deepEqual(unsupported, { updates: ['reply'], stopReason: 'end_turn' })
})

test('a cancel after the Agent settles still answers cancelled, as ACP requires', async () =>
{
  await withCoralHome(async (cwd) =>
  {
    const settled = Promise.withResolvers<void>()
    const run = controller(
      'cancel_after_done',
      {},
      { onBlocked: () => settled.resolve() }
    )
    const updates: acp.SessionNotification[] = []
    await client(updates).connectWith(
      run.controller.createApp(),
      async (cx) =>
      {
        await initialize(cx)
        const { sessionId } = await cx.request(acp.methods.agent.session.new, {
          cwd,
          mcpServers: [],
        })
        const prompt = cx.request(acp.methods.agent.session.prompt, {
          sessionId,
          prompt: [{ type: 'text', text: 'finish' }],
        })
        await settled.promise
        await cx.notify(acp.methods.agent.session.cancel, { sessionId })
        assert.equal((await prompt).stopReason, 'cancelled')
        assert.ok(
          updates.some(
            (entry) => entry.update.sessionUpdate === 'agent_message_chunk'
          )
        )
        await cx.request(acp.methods.agent.session.close, { sessionId })
      }
    )
    await run.controller.shutdown()
  })
})

test('a doom-loop stop says why before ending with max_turn_requests', async () =>
{
  await withCoralHome(async (cwd) =>
  {
    const run = controller('doom_loop')
    const updates: acp.SessionNotification[] = []
    await client(updates).connectWith(
      run.controller.createApp(),
      async (cx) =>
      {
        await initialize(cx)
        const { sessionId } = await cx.request(acp.methods.agent.session.new, {
          cwd,
          mcpServers: [],
        })
        const result = await cx.request(acp.methods.agent.session.prompt, {
          sessionId,
          prompt: [{ type: 'text', text: 'loop' }],
        })
        assert.equal(result.stopReason, 'max_turn_requests')
        const notice = updates.find(
          (entry) => entry.update.sessionUpdate === 'agent_message_chunk'
        )?.update as { content: { type: string; text: string } } | undefined
        assert.match(notice?.content.text ?? '', /Coral stopped this turn/)
        await cx.request(acp.methods.agent.session.close, { sessionId })
      }
    )
    await run.controller.shutdown()
  })
})

test('shutdown joins a session/close that is still releasing its binding', async () =>
{
  await withCoralHome(async (cwd) =>
  {
    const disposing = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const run = controller(
      'complete',
      {},
      {
        onDispose: async () =>
        {
          disposing.resolve()
          await release.promise
        },
      }
    )
    await client([]).connectWith(run.controller.createApp(), async (cx) =>
    {
      await initialize(cx)
      const { sessionId } = await cx.request(acp.methods.agent.session.new, {
        cwd,
        mcpServers: [],
      })
      const closing = cx.request(acp.methods.agent.session.close, {
        sessionId,
      })
      await disposing.promise
      let shutdownSettled = false
      const shutdown = run.controller.shutdown().then(() =>
      {
        shutdownSettled = true
      })
      await new Promise((resolve) => setImmediate(resolve))
      assert.equal(shutdownSettled, false)
      release.resolve()
      await closing
      await shutdown
    })
  })
})

test('session/new leaves no session file when the Agent cannot be built', async () =>
{
  await withCoralHome(async (cwd) =>
  {
    const instance = new CoralAcpController(
      { host: 'http://ollama.test', model: 'model-a' },
      {
        createAgent: () =>
        {
          throw new Error('agent construction failed')
        },
        listModels: async () => [
          {
            name: 'model-a',
            size: 1,
            modified_at: '2026-01-01T00:00:00.000Z',
          },
        ],
      }
    )
    await client([]).connectWith(instance.createApp(), async (cx) =>
    {
      await initialize(cx)
      await assert.rejects(
        cx.request(acp.methods.agent.session.new, { cwd, mcpServers: [] }),
        /agent construction failed/
      )
    })
    await instance.shutdown()
    const { existsSync, readdirSync } = await import('node:fs')
    const sessions = join(process.env.CORAL_HOME!, 'sessions')
    assert.deepEqual(
      existsSync(sessions)
        ? readdirSync(sessions).filter((name) => name.endsWith('.json'))
        : [],
      []
    )
  })
})

test('iteration limits and failures map after the accepted turn is persisted', async () =>
{
  await withCoralHome(async (cwd) =>
  {
    const limited = controller('iteration_limited')
    let limitedSession = ''
    await client([]).connectWith(limited.controller.createApp(), async (cx) =>
    {
      await initialize(cx)
      const created = await cx.request(acp.methods.agent.session.new, {
        cwd,
        mcpServers: [],
      })
      limitedSession = created.sessionId
      const result = await cx.request(acp.methods.agent.session.prompt, {
        sessionId: limitedSession,
        prompt: [{ type: 'text', text: 'keep going' }],
      })
      assert.equal(result.stopReason, 'max_turn_requests')
      await cx.request(acp.methods.agent.session.close, {
        sessionId: limitedSession,
      })
    })
    await limited.controller.shutdown()
    assert.equal(loadSessionForTest(limitedSession).meta.messageCount, 1)

    const failed = controller('failed')
    let failedSession = ''
    await client([]).connectWith(failed.controller.createApp(), async (cx) =>
    {
      await initialize(cx)
      const created = await cx.request(acp.methods.agent.session.new, {
        cwd,
        mcpServers: [],
      })
      failedSession = created.sessionId
      await assert.rejects(
        cx.request(acp.methods.agent.session.prompt, {
          sessionId: failedSession,
          prompt: [{ type: 'text', text: 'fail now' }],
        }),
        /fake inference failed/
      )
      await cx.request(acp.methods.agent.session.close, {
        sessionId: failedSession,
      })
    })
    await failed.controller.shutdown()
    assert.equal(loadSessionForTest(failedSession).meta.messageCount, 1)
  })
})

test('model and session mode changes are idle-only, runtime mode is live, and close joins cancellation and disposal', async () =>
{
  await withCoralHome(async (cwd) =>
  {
    const blocked = Promise.withResolvers<void>()
    const disposalStarted = Promise.withResolvers<void>()
    const releaseDisposal = Promise.withResolvers<void>()
    const run = controller(
      'wait_for_cancel',
      {},
      {
        onBlocked: () => blocked.resolve(),
        onDispose: async () =>
        {
          disposalStarted.resolve()
          await releaseDisposal.promise
        },
      }
    )
    await client([]).connectWith(run.controller.createApp(), async (cx) =>
    {
      await initialize(cx)
      const { sessionId } = await cx.request(acp.methods.agent.session.new, {
        cwd,
        mcpServers: [],
      })
      const prompt = cx.request(acp.methods.agent.session.prompt, {
        sessionId,
        prompt: [{ type: 'text', text: 'stay active' }],
      })
      await blocked.promise
      await assert.rejects(
        cx.request(acp.methods.agent.session.setConfigOption, {
          sessionId,
          configId: 'model',
          value: 'model-b',
        }),
        /only while Coral is idle/
      )
      const modeChange = await cx.request(
        acp.methods.agent.session.setConfigOption,
        {
          sessionId,
          configId: 'coral.runtime-mode',
          value: 'full-access',
        }
      )
      assert.equal(
        modeChange.configOptions.find(
          (option) => option.id === 'coral.runtime-mode'
        )?.currentValue,
        'full-access'
      )
      await assert.rejects(
        cx.request(acp.methods.agent.session.setMode, {
          sessionId,
          modeId: 'plan',
        }),
        /only while Coral is idle/
      )

      let closeSettled = false
      const close = cx
        .request(acp.methods.agent.session.close, { sessionId })
        .finally(() =>
        {
          closeSettled = true
        })
      assert.equal((await prompt).stopReason, 'cancelled')
      await disposalStarted.promise
      assert.equal(closeSettled, false)
      await assert.rejects(
        cx.request(acp.methods.agent.session.setConfigOption, {
          sessionId,
          configId: 'model',
          value: 'model-b',
        }),
        /closing/
      )
      releaseDisposal.resolve()
      await close
      assert.equal(closeSettled, true)
    })
    await run.controller.shutdown()
  })
})

test('close joins a model switch and retries its exact failed metadata write', async () =>
{
  await withCoralHome(async (cwd) =>
  {
    const switchStarted = Promise.withResolvers<void>()
    const releaseSwitch = Promise.withResolvers<void>()
    let firstInput:
      Parameters<typeof saveProviderSessionMetadata>[0] | undefined
    let metadataCalls = 0
    const run = controller(
      'complete',
      {
        saveMetadata: (input) =>
        {
          metadataCalls++
          if (!firstInput)
          {
            firstInput = input
            throw new SessionPersistenceError(
              'save_failed',
              'metadata save failed'
            )
          }
          assert.equal(input, firstInput)
          return saveProviderSessionMetadata(input)
        },
      },
      {
        onSwitch: async () =>
        {
          switchStarted.resolve()
          await releaseSwitch.promise
        },
      }
    )
    let sessionId = ''
    await client([]).connectWith(run.controller.createApp(), async (cx) =>
    {
      await initialize(cx)
      const created = await cx.request(acp.methods.agent.session.new, {
        cwd,
        mcpServers: [],
      })
      sessionId = created.sessionId
      const changing = cx.request(acp.methods.agent.session.setConfigOption, {
        sessionId,
        configId: 'model',
        value: 'model-b',
      })
      await switchStarted.promise
      const closing = cx.request(acp.methods.agent.session.close, { sessionId })
      releaseSwitch.resolve()
      await assert.rejects(changing, /metadata save failed/)
      await closing
      assert.equal(metadataCalls, 2)
      assert.equal(loadSessionForTest(sessionId).meta.model, 'model-b')
    })
    await run.controller.shutdown()

    const resumed = controller('complete')
    await client([]).connectWith(resumed.controller.createApp(), async (cx) =>
    {
      await initialize(cx)
      await cx.request(acp.methods.agent.session.resume, {
        sessionId,
        cwd,
        mcpServers: [],
      })
      await cx.request(acp.methods.agent.session.close, { sessionId })
    })
    await resumed.controller.shutdown()
  })
})

test('resume rejects missing, corrupt, mismatched, and actively leased sessions', async () =>
{
  await withCoralHome(async (cwd) =>
  {
    const otherCwd = await mkdtemp(join(dirname(cwd), 'other-workspace-'))
    const corruptId = 'feedface'
    const sessions = join(process.env.CORAL_HOME!, 'sessions')
    await mkdir(sessions, { recursive: true })
    await writeFile(join(sessions, `${corruptId}.json`), '{not json')

    const owner = controller('complete')
    let sessionId = ''
    await client([]).connectWith(
      owner.controller.createApp(),
      async (ownerCx) =>
      {
        await initialize(ownerCx)
        const created = await ownerCx.request(acp.methods.agent.session.new, {
          cwd,
          mcpServers: [],
        })
        sessionId = created.sessionId
        const beforeResume = loadSessionForTest(sessionId)

        const contender = controller('complete')
        await client([]).connectWith(
          contender.controller.createApp(),
          async (contenderCx) =>
          {
            await initialize(contenderCx)
            await assert.rejects(
              contenderCx.request(acp.methods.agent.session.resume, {
                sessionId: 'deadbeef',
                cwd,
                mcpServers: [],
              }),
              /was not found/
            )
            await assert.rejects(
              contenderCx.request(acp.methods.agent.session.resume, {
                sessionId: corruptId,
                cwd,
                mcpServers: [],
              }),
              /exists but cannot be read/
            )
            await assert.rejects(
              contenderCx.request(acp.methods.agent.session.resume, {
                sessionId,
                cwd: otherCwd,
                mcpServers: [],
              }),
              /different working directory/
            )
            await assert.rejects(
              contenderCx.request(acp.methods.agent.session.resume, {
                sessionId,
                cwd,
                mcpServers: [],
              }),
              /already in use/
            )

            await ownerCx.request(acp.methods.agent.session.close, {
              sessionId,
            })
            const resumed = await contenderCx.request(
              acp.methods.agent.session.resume,
              { sessionId, cwd, mcpServers: [] }
            )
            assert.equal(resumed.configOptions?.[0]?.currentValue, 'model-a')
            const afterResume = loadSessionForTest(sessionId)
            assert.deepEqual(afterResume.messages, beforeResume.messages)
            await contenderCx.request(acp.methods.agent.session.close, {
              sessionId,
            })
          }
        )
        await contender.controller.shutdown()
      }
    )
    await owner.controller.shutdown()
  })
})

test('resume conservatively recovers a lease left by a dead provider process', async () =>
{
  await withCoralHome(async (cwd) =>
  {
    const child = spawn(
      process.execPath,
      [
        '--import',
        'tsx',
        '--input-type=module',
        '--eval',
        "import { createSessionRuntimeIdentity } from './src/session/lease.ts'; import { createProviderSession } from './src/session/store.ts'; const created = createProviderSession({ model: 'model-a', cwd: process.env.TEST_WORKSPACE, runtime: createSessionRuntimeIdentity() }); process.stdout.write(created.session.meta.id)",
      ],
      {
        cwd: process.cwd(),
        env: { ...process.env, TEST_WORKSPACE: cwd },
        stdio: ['ignore', 'pipe', 'pipe'],
      }
    )
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) =>
    {
      stdout += chunk
    })
    child.stderr.on('data', (chunk: string) =>
    {
      stderr += chunk
    })
    const [exitCode, signal] = (await once(child, 'exit')) as [
      number | null,
      NodeJS.Signals | null,
    ]
    assert.equal(signal, null)
    assert.equal(exitCode, 0, stderr)
    assert.match(stdout, /^[0-9a-f]{8}$/)

    const resumed = controller('complete')
    await client([]).connectWith(resumed.controller.createApp(), async (cx) =>
    {
      await initialize(cx)
      await cx.request(acp.methods.agent.session.resume, {
        sessionId: stdout,
        cwd,
        mcpServers: [],
      })
      await cx.request(acp.methods.agent.session.close, { sessionId: stdout })
    })
    await resumed.controller.shutdown()
  })
})

test('failed strict save blocks another turn until the exact write retries', async () =>
{
  await withCoralHome(async (cwd) =>
  {
    let failRetry = true
    let failInitialSave = true
    let failedInput: Parameters<typeof saveProviderSession>[0] | undefined
    const run = controller('complete', {
      saveTurn: (input) =>
      {
        if (failInitialSave)
        {
          failInitialSave = false
          failedInput = input
          throw new SessionPersistenceError('save_failed', 'first save failed')
        }
        return saveProviderSession(input)
      },
      retryTurn: (input: Parameters<typeof retryProviderSessionSave>[0]) =>
      {
        assert.equal(input, failedInput)
        if (failRetry)
        {
          throw new SessionPersistenceError('save_failed', 'retry failed')
        }
        return saveProviderSession(input)
      },
    })
    await client([]).connectWith(run.controller.createApp(), async (cx) =>
    {
      await initialize(cx)
      const { sessionId } = await cx.request(acp.methods.agent.session.new, {
        cwd,
        mcpServers: [],
      })
      await assert.rejects(
        cx.request(acp.methods.agent.session.prompt, {
          sessionId,
          prompt: [{ type: 'text', text: 'first' }],
        }),
        /persist/
      )
      assert.equal(run.agents[0]!.turnCount, 1)
      await assert.rejects(
        cx.request(acp.methods.agent.session.prompt, {
          sessionId,
          prompt: [{ type: 'text', text: 'must not be admitted' }],
        }),
        /persist/
      )
      assert.equal(run.agents[0]!.turnCount, 1)

      failRetry = false
      const recovered = await cx.request(acp.methods.agent.session.prompt, {
        sessionId,
        prompt: [{ type: 'text', text: 'second' }],
      })
      assert.equal(recovered.stopReason, 'end_turn')
      assert.equal(run.agents[0]!.turnCount, 2)
      await cx.request(acp.methods.agent.session.close, { sessionId })
    })
    await run.controller.shutdown()
  })
})

test('snapshot faults are non-recoverable but close still releases the lease', async () =>
{
  await withCoralHome(async (cwd) =>
  {
    const broken = controller('missing_anchor')
    let sessionId = ''
    await client([]).connectWith(broken.controller.createApp(), async (cx) =>
    {
      await initialize(cx)
      const created = await cx.request(acp.methods.agent.session.new, {
        cwd,
        mcpServers: [],
      })
      sessionId = created.sessionId
      await assert.rejects(
        cx.request(acp.methods.agent.session.prompt, {
          sessionId,
          prompt: [{ type: 'text', text: 'cannot snapshot' }],
        }),
        /cannot capture native snapshot/
      )
      await assert.rejects(
        cx.request(acp.methods.agent.session.prompt, {
          sessionId,
          prompt: [{ type: 'text', text: 'must stay blocked' }],
        }),
        /cannot capture native snapshot/
      )
      assert.equal(broken.agents[0]!.turnCount, 1)
      await assert.rejects(
        cx.request(acp.methods.agent.session.close, { sessionId }),
        /cannot capture native snapshot/
      )
    })
    await broken.controller.shutdown()

    const recovered = controller('complete')
    await client([]).connectWith(
      recovered.controller.createApp(),
      async (cx) =>
      {
        await initialize(cx)
        await cx.request(acp.methods.agent.session.resume, {
          sessionId,
          cwd,
          mcpServers: [],
        })
        await cx.request(acp.methods.agent.session.close, { sessionId })
      }
    )
    await recovered.controller.shutdown()
  })
})

function loadSessionForTest(sessionId: string): SessionData
{
  const session = loadSession(sessionId)
  assert.ok(session)
  return session
}

test('negotiated goals title only the first turn while a launch lock survives Auto settings', async () =>
{
  await withCoralHome(async (cwd) =>
  {
    const listed = [{ name: 'local', size: 0, modified_at: '' }]
    const prompts: string[] = []
    const instance = new CoralAcpController(
      { host: 'http://ollama.test', model: 'local', think: false },
      {
        listModels: async () => listed,
        createAgent: (model, dir) =>
          new Agent(model, 'http://ollama.test', dir, {
            think: false,
            mcpMode: 'off',
            inferenceClient: {
              startKeepAlive()
              {},
              listModels: async () => listed,
              showModel: async () => ({
                contextLength: 8192,
                architecture: 'gemma',
                thinkingValues: ['true', 'false', 'xhigh'],
              }),
              async *chatStream(request)
              {
                assert.equal(request.think, false)
                prompts.push(
                  request.messages.findLast((m) => m.role === 'user')!.content
                )
                yield {
                  message: { role: 'assistant', content: 'ok' },
                  done: true,
                }
              },
            },
          }),
      }
    )
    try
    {
      await client([]).connectWith(instance.createApp(), async (cx) =>
      {
        await initialize(cx, {
          _meta: {
            'coral.dev/session': 1,
            'coral.dev/userGoal': 1,
            'coral.dev/settings': 1,
          },
        })
        const { sessionId, configOptions } = await cx.request(
          acp.methods.agent.session.new,
          { cwd, mcpServers: [] }
        )
        assert.equal(
          configOptions?.some((option) => option.id === 'coral.thinking'),
          false
        )
        const configure = (thinking: string) =>
          cx.request(acp.methods.agent.session.setConfigOption, {
            sessionId,
            configId: 'model',
            value: 'local',
            _meta: {
              'coral.dev/settings': { thinking, contextProfile: 'auto' },
            },
          })
        await configure('auto')
        await assert.rejects(configure('xhigh'), /--no-think/)
        for (const goal of ['Find 🌊 here', 'Another request'])
        {
          const text = 'history\n' + goal + '\ncontext'
          await cx.request(acp.methods.agent.session.prompt, {
            sessionId,
            prompt: [
              { type: 'text', text: 'preface' },
              { type: 'text', text },
            ],
            _meta: {
              'coral.dev/userGoal': {
                block: 1,
                start: 8,
                end: 8 + goal.length,
              },
            },
          })
          const saved = loadSessionForTest(sessionId)
          assert.equal(saved.meta.title, 'Find 🌊 here')
          assert.equal(
            saved.messages.findLast((m) => m.role === 'user')!.content,
            'preface\n\n' + text
          )
          assert.ok(prompts.at(-1)?.includes(text))
        }
      })
    }
    finally
    {
      await instance.shutdown()
    }
  })
})
