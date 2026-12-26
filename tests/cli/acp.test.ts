// tests/cli/acp.test.ts
// verify ACP CLI options and real stdio session persistence

import { strict as assert } from 'node:assert'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer, type Server } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { Writable } from 'node:stream'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import * as acp from '@agentclientprotocol/sdk/unstable'
import { runAcpCli } from '../../src/cli/acp.js'
import { loadSession } from '../../src/session/store.js'
import type { SessionData } from '../../src/session/types.js'
import type { ChatRequest } from '../../src/types/inference.js'
import { withDeadline } from '../helpers/deadline.js'
import { isolateFixtureEnv } from '../helpers/fixture-env.js'
import { captureCoralHome } from '../helpers/coral-home.js'

const REPOSITORY_ROOT = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '../..'
)

test('ACP CLI canonicalizes runtime options before serving stdio', async () =>
{
  let seen: { host: string; model?: string } | undefined
  const exitCode = await runAcpCli(
    ['--host', 'HTTP://OLLAMA.TEST:80/proxy///', '--model', ' model-a '],
    {
      serve: async (options) =>
      {
        seen = options
      },
    }
  )

  assert.equal(exitCode, 0)
  assert.deepEqual(seen, {
    host: 'http://ollama.test/proxy',
    model: 'model-a',
  })
})

test('ACP CLI reports startup errors on stderr', async () =>
{
  const errors: string[] = []
  const exitCode = await runAcpCli(['--host', 'file:///tmp/ollama'], {
    serve: async () => assert.fail('invalid options must not start ACP'),
    writeStderr: (text) => errors.push(text),
  })

  assert.equal(exitCode, 1)
  assert.deepEqual(errors, [
    'Cannot start Coral ACP: Invalid Ollama host protocol file:; use http or https\n',
  ])
})

test('ACP CLI reports a failure after serving as an exit failure', async () =>
{
  const errors: string[] = []
  const exitCode = await runAcpCli([], {
    serve: async (_options, onStarted) =>
    {
      onStarted()
      throw new Error('session save failed')
    },
    writeStderr: (text) => errors.push(text),
  })

  assert.equal(exitCode, 1)
  assert.deepEqual(errors, ['Coral ACP failed at exit: session save failed\n'])
})

interface SubprocessResult<T>
{
  result: T
  stderr: string
  stdout: string
}

async function runAcpSubprocess<T>(
  host: string,
  coralHome: string,
  run: (context: acp.ClientContext) => Promise<T>
): Promise<SubprocessResult<T>>
{
  const env = { ...process.env }
  isolateFixtureEnv(coralHome, env)
  const child = spawn(
    process.execPath,
    [
      '--import',
      'tsx',
      'src/cli/main.tsx',
      'acp',
      '--host',
      host,
      '--model',
      'model-a',
    ],
    {
      cwd: REPOSITORY_ROOT,
      env: {
        ...env,
        CORAL_HOME: coralHome,
        AGENTS_HOME: join(coralHome, 'agents'),
        CORAL_NUM_CTX: '8192',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    }
  )
  const exited = once(child, 'exit')
  let stdout = ''
  let stderr = ''
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk: string) =>
  {
    stderr += chunk
  })
  const copiedOutput = new TransformStream<Uint8Array, Uint8Array>()
  const copiedWriter = copiedOutput.writable.getWriter()
  const outputCapture = new TextDecoder()
  child.stdout.on('data', (chunk: Buffer) =>
  {
    stdout += outputCapture.decode(chunk, { stream: true })
    void copiedWriter.write(chunk)
  })
  child.stdout.on('end', () =>
  {
    stdout += outputCapture.decode()
    void copiedWriter.close()
  })
  const stream = acp.ndJsonStream(
    Writable.toWeb(child.stdin) as unknown as WritableStream<Uint8Array>,
    copiedOutput.readable
  )
  let result: T
  try
  {
    const connection = acp
      .client({ name: 'coral-subprocess-test' })
      .onNotification(acp.methods.client.session.update, () =>
      {})
      .connect(stream)
    try
    {
      result = await withDeadline(run(connection.agent), 'ACP requests')
    }
    finally
    {
      child.stdin.end()
      await withDeadline(
        connection.closed.catch(() => undefined),
        'ACP shutdown',
        5000
      )
    }
    const [exitCode, exitSignal] = await withDeadline(exited, 'ACP exit', 5000)
    assert.equal(exitSignal, null)
    assert.equal(exitCode, 0, stderr)
    return { result, stderr, stdout }
  }
  finally
  {
    if (!child.stdin.destroyed) child.stdin.end()
    if (child.exitCode === null && child.signalCode === null)
    {
      child.kill('SIGKILL')
      await withDeadline(exited, 'ACP cleanup', 5000)
    }
  }
}

const SAVED_TODOS = [{ content: 'keep this task', status: 'in_progress' }]

// the first chat writes one todo, so a saved session has todo & undo state
async function startFakeOllama(): Promise<{
  chats: Array<Pick<ChatRequest, 'messages'>>
  host: string
  server: Server
}>
{
  const chats: Array<Pick<ChatRequest, 'messages'>> = []
  const server = createServer((request, response) =>
  {
    if (request.url === '/api/tags')
    {
      response.setHeader('Content-Type', 'application/json')
      response.end(
        JSON.stringify({
          models: [
            {
              name: 'model-a',
              size: 1,
              modified_at: '2026-01-01T00:00:00.000Z',
            },
          ],
        })
      )
      return
    }
    if (request.url === '/api/show')
    {
      response.setHeader('Content-Type', 'application/json')
      response.end(
        JSON.stringify({
          model_info: {
            'general.architecture': 'gemma4',
            'gemma4.context_length': 32_768,
          },
        })
      )
      return
    }
    if (request.url === '/api/chat')
    {
      const chunks: Buffer[] = []
      request.on('data', (chunk: Buffer) => chunks.push(chunk))
      request.on('end', () =>
      {
        const body = JSON.parse(
          Buffer.concat(chunks).toString('utf8')
        ) as Partial<ChatRequest> & { stream?: boolean }
        if (body.stream === false || !body.messages?.length)
        {
          response.setHeader('Content-Type', 'application/json')
          response.end(JSON.stringify({ done: true }))
          return
        }
        chats.push({ messages: body.messages })
        response.setHeader('Content-Type', 'application/x-ndjson')
        response.end(
          `${JSON.stringify({
            model: 'model-a',
            created_at: '2026-08-13T12:00:00.000Z',
            message:
              chats.length === 1
                ? {
                    role: 'assistant',
                    content: '',
                    tool_calls: [
                      {
                        function: {
                          name: 'todo_write',
                          arguments: { todos: SAVED_TODOS },
                        },
                      },
                    ],
                  }
                : {
                    role: 'assistant',
                    content: `subprocess reply ${chats.length}`,
                  },
            done: true,
            prompt_eval_count: 10,
            eval_count: 4,
          })}\n`
        )
      })
      return
    }

    response.statusCode = 404
    response.end('not found')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  return { chats, host: `http://127.0.0.1:${address.port}`, server }
}

function savedSession(coralHome: string, sessionId: string): SessionData
{
  const restore = captureCoralHome()
  process.env.CORAL_HOME = coralHome
  try
  {
    const session = loadSession(sessionId)
    assert.ok(session)
    return session
  }
  finally
  {
    restore()
  }
}

test('actual coral acp subprocess keeps stdout pure and resumes history, undo and todos', async () =>
{
  const root = await mkdtemp(join(tmpdir(), 'coral-acp-subprocess-'))
  const workspace = await mkdtemp(join(root, 'workspace-'))
  const coralHome = join(root, 'home')
  const { chats, host, server } = await startFakeOllama()
  try
  {
    const fresh = await runAcpSubprocess(host, coralHome, async (context) =>
    {
      await context.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: {},
      })
      const created = await context.request(acp.methods.agent.session.new, {
        cwd: workspace,
        mcpServers: [],
      })
      const prompted = await context.request(acp.methods.agent.session.prompt, {
        sessionId: created.sessionId,
        prompt: [{ type: 'text', text: 'fresh turn' }],
      })
      assert.equal(prompted.stopReason, 'end_turn')
      await context.request(acp.methods.agent.session.close, {
        sessionId: created.sessionId,
      })
      return created.sessionId
    })
    assert.equal(fresh.stderr, '')
    const before = savedSession(coralHome, fresh.result)
    assert.deepEqual(before.todos, SAVED_TODOS)
    assert.equal(before.undo?.length, 1)
    assert.deepEqual(before.undo[0]!.todoChange, {
      before: [],
      after: SAVED_TODOS,
    })
    const freshChats = chats.length

    const resumed = await runAcpSubprocess(host, coralHome, async (context) =>
    {
      await context.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: {},
      })
      await context.request(acp.methods.agent.session.resume, {
        sessionId: fresh.result,
        cwd: workspace,
        mcpServers: [],
      })
      const prompted = await context.request(acp.methods.agent.session.prompt, {
        sessionId: fresh.result,
        prompt: [{ type: 'text', text: 'resumed turn' }],
      })
      assert.equal(prompted.stopReason, 'end_turn')
      await context.request(acp.methods.agent.session.close, {
        sessionId: fresh.result,
      })
    })
    assert.equal(resumed.stderr, '')

    // the model must see the whole first turn, tool round included
    const turns = (messages: SessionData['messages']) =>
      messages
        .filter(({ role }) => role !== 'system')
        .map(({ role, content }) => [role, content])
    assert.equal(chats.length, freshChats + 1)
    const history = turns(before.messages)
    assert.deepEqual(
      history.map(([role]) => role),
      ['user', 'assistant', 'tool', 'assistant']
    )
    const sent = turns(chats.at(-1)!.messages)
    assert.deepEqual(sent.slice(0, history.length), history)
    assert.match(sent.at(-1)![1]!, /resumed turn/)

    const after = savedSession(coralHome, fresh.result)
    assert.deepEqual(turns(after.messages), [
      ...history,
      ['user', 'resumed turn'],
      ['assistant', `subprocess reply ${chats.length}`],
    ])
    assert.deepEqual(after.todos, SAVED_TODOS)
    assert.deepEqual(after.undo?.slice(0, -1), before.undo)
    assert.equal(after.undo?.at(-1)?.userMessage, 'resumed turn')

    for (const output of [fresh.stdout, resumed.stdout])
    {
      const lines = output.trim().split('\n')
      assert.ok(lines.length > 0)
      for (const line of lines)
      {
        const message = JSON.parse(line) as { jsonrpc?: string }
        assert.equal(message.jsonrpc, '2.0')
      }
    }
  }
  finally
  {
    server.close()
    await once(server, 'close')
    await rm(root, { recursive: true, force: true })
  }
})
