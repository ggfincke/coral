// tests/mcp/manager.test.ts
// test major Agent-mediated stdio bridge & lifecycle paths

import { strict as assert } from 'node:assert'
import { existsSync } from 'node:fs'
import { readFile, realpath, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { after, test } from 'node:test'
import { parseMcpConfig } from '../../src/config/mcp.js'
import { defaultToolPermissions } from '../../src/config/permissions.js'
import { McpManager } from '../../src/mcp/manager.js'
import { trustMcpLaunch } from '../../src/mcp/trust.js'
import { allTools } from '../../src/tools/registry.js'
import type { ChatRequest, OllamaMessage } from '../../src/types/inference.js'
import { captureCoralHome } from '../helpers/coral-home.js'
import { makeAgentEvents, makeFakeAgent } from '../helpers/agent-harness.js'
import { makeTempDirPool } from '../helpers/temp.js'

const { tempDir, cleanup } = makeTempDirPool({ autoCleanup: false })
const restoreCoralHome = captureCoralHome()
const originalToken = process.env.CORAL_MCP_TEST_TOKEN
const fixture = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  'fixtures',
  'mcp-stdio-server.js'
)

after(async () =>
{
  restoreCoralHome()
  if (originalToken === undefined)
  {
    delete process.env.CORAL_MCP_TEST_TOKEN
  }
  else
  {
    process.env.CORAL_MCP_TEST_TOKEN = originalToken
  }
  await cleanup()
})

function processExists(pid: number): boolean
{
  try
  {
    process.kill(pid, 0)
    return true
  }
  catch
  {
    return false
  }
}

async function waitForProcessExit(pid: number): Promise<void>
{
  const deadline = Date.now() + 6_000
  while (Date.now() < deadline)
  {
    if (!processExists(pid)) return
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  assert.fail(`MCP fixture process ${pid} did not exit`)
}

async function fixturePid(path: string): Promise<number>
{
  const deadline = Date.now() + 2_000
  while (Date.now() < deadline)
  {
    if (existsSync(path))
    {
      const pid = Number((await readFile(path, 'utf8')).trim())
      if (Number.isInteger(pid) && pid > 0) return pid
    }
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  assert.fail('MCP fixture did not record its pid')
}

function managerFor(
  alias: string,
  tool: string,
  pidPath: string,
  toolTimeoutMs = 5_000
): McpManager
{
  const config = parseMcpConfig({
    servers: {
      [alias]: {
        command: process.execPath,
        args: [fixture, pidPath],
        enabledTools: [tool],
        passEnv: ['CORAL_MCP_TEST_TOKEN'],
        startupTimeoutMs: 5_000,
        toolTimeoutMs,
      },
    },
  })
  assert.deepEqual(config.issues, [])
  return new McpManager({
    config,
    mode: 'ask',
    permissions: defaultToolPermissions(),
    baseTools: allTools,
    maxDynamicToolTokens: 8_192,
  })
}

test('MCP stdio bridge exposes only strict allowlisted namespaced tools', async (t) =>
{
  // the child reports the physical cwd even when macOS gives us a linked home
  const physicalHome = await realpath(homedir())
  const coralHome = await tempDir('coral-mcp-bridge-home-')
  const workspace = await tempDir('coral-mcp-bridge-ws-')
  const pidPath = join(coralHome, 'bridge.pid')
  process.env.CORAL_HOME = coralHome
  process.env.CORAL_MCP_TEST_TOKEN = 'bridge-\x1b[31m-value'

  const mcpConfig = parseMcpConfig({
    servers: {
      fixture: {
        command: process.execPath,
        args: [fixture, pidPath],
        enabledTools: ['echo', 'wide', 'large', 'disconnect'],
        yoloTools: ['echo'],
        passEnv: ['CORAL_MCP_TEST_TOKEN'],
        startupTimeoutMs: 5_000,
        toolTimeoutMs: 5_000,
      },
    },
  })
  assert.deepEqual(mcpConfig.issues, [])

  // inspect each request at the model boundary across discovery, validation,
  // disable, & re-enable
  const mcpToolNames = (request?: ChatRequest) =>
    (request?.tools ?? [])
      .map((tool) => tool.function.name)
      .filter((name) => name.startsWith('mcp__'))
  const lastMessage = (request?: ChatRequest): OllamaMessage | undefined =>
    request?.messages[request.messages.length - 1]
  const toolCalls = (
    calls: Array<{ name: string; arguments: Record<string, unknown> }>
  ) => ({
    message: {
      role: 'assistant' as const,
      content: '',
      tool_calls: calls.map((call) => ({ function: call })),
    },
    done: false,
  })
  const doneChunk = {
    message: { role: 'assistant' as const, content: 'ok' },
    done: true,
  }

  let turn = 0
  const { agent } = makeFakeAgent(
    workspace,
    async function* (request)
    {
      turn += 1
      if (turn === 1)
      {
        // discovery exposes the sanitized namespaced tool & system prompt
        assert.deepEqual(mcpToolNames(request), [
          'mcp__fixture__echo',
          'mcp__fixture__large',
          'mcp__fixture__disconnect',
        ])
        assert.equal(
          (request?.tools ?? []).some((tool) =>
            tool.function.name.includes('hidden')
          ),
          false
        )
        const echo = request?.tools?.find(
          (tool) => tool.function.name === 'mcp__fixture__echo'
        )
        assert.match(echo?.function.description ?? '', /\[redacted\]/)
        // wide is left out for the context budget, not for a schema problem
        assert.match(
          agent.getMcpStatus().servers[0]?.message ?? '',
          /context budget: wide/
        )
        assert.doesNotMatch(
          JSON.stringify(echo?.function.parameters ?? {}),
          /bridge|\\u001b|\[31m/
        )
        // valid 2020-12 tuple: a draft-07 validator falsely rejects prefixItems;
        // test strict argument validation before disconnecting the server
        yield toolCalls([
          {
            name: 'mcp__fixture__echo',
            arguments: {
              payload: { message: 'hi', count: 2 },
              pair: ['a', 1],
            },
          },
          { name: 'mcp__fixture__large', arguments: {} },
          {
            name: 'mcp__fixture__echo',
            arguments: {
              payload: { message: 'x', count: '2' },
              pair: ['a', 1],
            },
          },
        ])
        return
      }
      if (turn === 2)
      {
        const recentResults = request?.messages.slice(-3) ?? []
        const echoResult = recentResults[0]
        const largeResult = recentResults[1]
        const invalidEchoResult = recentResults[2]
        assert.equal(echoResult?.tool_name, 'mcp__fixture__echo')
        assert.equal(largeResult?.tool_name, 'mcp__fixture__large')
        assert.equal(invalidEchoResult?.tool_name, 'mcp__fixture__echo')
        assert.equal(echoResult?.role, 'tool')
        assert.match(echoResult?.content ?? '', /echo:hihi/)
        assert.match(
          echoResult?.content ?? '',
          /unsupported MCP image content: image\/png/
        )
        assert.match(echoResult?.content ?? '', /embedded resource text/)
        assert.ok(
          echoResult?.content?.includes(
            `"cwd": ${JSON.stringify(physicalHome)}`
          )
        )
        assert.match(echoResult?.content ?? '', /"envForwarded": true/)
        // structured output carries the tuple through output validation
        assert.match(echoResult?.content ?? '', /"pair"/)
        assert.doesNotMatch(echoResult?.content ?? '', /bridge|\\u001b|\[31m/)
        assert.match(
          echoResult?.content ?? '',
          /"forwardedValue": "\[redacted\]"/
        )
        assert.equal(largeResult?.role, 'tool')
        assert.match(largeResult?.content ?? '', /\[redacted\]/)
        assert.match(largeResult?.content ?? '', /\[output truncated:/)
        assert.doesNotMatch(
          largeResult?.content ?? '',
          /bridge|value|\\u001b|\[31m/
        )
        assert.ok((largeResult?.content?.length ?? Infinity) < 101_000)
        assert.equal(invalidEchoResult?.role, 'tool')
        // the strict AJV error reached the model & the fixture never ran
        assert.match(
          invalidEchoResult?.content ?? '',
          /Invalid arguments for mcp__fixture__echo/
        )
        assert.doesNotMatch(invalidEchoResult?.content ?? '', /echo:x/)
        yield toolCalls([{ name: 'mcp__fixture__disconnect', arguments: {} }])
        return
      }
      if (turn === 3)
      {
        const disconnectResult = lastMessage(request)
        assert.equal(disconnectResult?.role, 'tool')
        assert.equal(disconnectResult?.tool_name, 'mcp__fixture__disconnect')
        assert.match(
          disconnectResult?.content ?? '',
          /MCP server connection closed/
        )
        assert.doesNotMatch(disconnectResult?.content ?? '', /context budget/)
        yield doneChunk
        return
      }
      if (turn === 4)
      {
        // yolo advertises only the exact pre-trusted subset
        assert.deepEqual(mcpToolNames(request), ['mcp__fixture__echo'])
        yield doneChunk
        return
      }
      // ask restores the full permitted catalog on the next chat turn
      assert.deepEqual(mcpToolNames(request), [
        'mcp__fixture__echo',
        'mcp__fixture__large',
        'mcp__fixture__disconnect',
      ])
      yield doneChunk
    },
    { mcpMode: 'ask', mcpConfig, numCtx: 8_192 }
  )
  // a failed assertion before the disconnect must also close the stdio child
  t.after(() => agent.dispose())
  let launchApprovals = 0
  let approvalCheckedBeforeSpawn = false
  const approvalLabels: string[] = []
  const callLabels: string[] = []
  const events = makeAgentEvents({
    onMcpLaunchApproval: async (request) =>
    {
      launchApprovals += 1
      approvalCheckedBeforeSpawn = !existsSync(pidPath)
      assert.equal(request.alias, 'fixture')
      assert.equal(request.launchCwd, homedir())
      assert.deepEqual(request.passEnv, ['CORAL_MCP_TEST_TOKEN'])
      assert.deepEqual(request.yoloTools, ['echo'])
      assert.equal(request.fingerprint.length, 64)
      return true
    },
    onToolApproval: (_name, _args, presentation) =>
    {
      if (presentation?.mcp) approvalLabels.push(presentation.label)
      return Promise.resolve(true)
    },
    onToolCall: (_name, _args, _callId, presentation) =>
    {
      if (presentation?.mcp) callLabels.push(presentation.label)
    },
  })

  await agent.run('use the echo tool', events, undefined)
  assert.equal(turn, 3)
  assert.equal(launchApprovals, 1)
  assert.equal(approvalCheckedBeforeSpawn, true)
  // the dynamic display snapshot reaches call & approval events
  assert.deepEqual(callLabels, [
    'MCP · fixture · echo',
    'MCP · fixture · large',
    'MCP · fixture · echo',
    'MCP · fixture · disconnect',
  ])
  assert.deepEqual(approvalLabels, callLabels)
  const stderr = agent.getMcpStatus().servers[0]?.stderr ?? ''
  // the disconnect replaces the install-time budget advisory
  assert.equal(
    agent.getMcpStatus().servers[0]?.message,
    'MCP server connection closed'
  )
  assert.match(stderr, /\[redacted\]/)
  assert.doesNotMatch(stderr, /bridge|31m|value/)

  // ask -> yolo exits the child & installs only the trusted yolo subset
  const pid = await fixturePid(pidPath)
  await agent.setMcpMode('yolo')
  await waitForProcessExit(pid)
  await agent.run('and now?', events, undefined)
  assert.equal(turn, 4)
  const yoloPid = await fixturePid(pidPath)
  assert.notEqual(yoloPid, pid)
  assert.equal(agent.getMcpStatus().mode, 'yolo')
  assert.equal(launchApprovals, 1)

  // yolo -> ask restores all permitted tools through another fresh process
  await agent.setMcpMode('ask')
  await waitForProcessExit(yoloPid)
  await agent.run('back again', events, undefined)
  assert.equal(turn, 5)
  const newPid = await fixturePid(pidPath)
  assert.notEqual(newPid, yoloPid)
  assert.equal(launchApprovals, 1)

  await agent.dispose()
  await waitForProcessExit(newPid)
})

test('MCP preflight and abort failures preserve status and retire processes', async () =>
{
  const coralHome = await tempDir('coral-mcp-lifecycle-home-')
  const readyPidPath = join(coralHome, 'startup-ready.pid')
  const pendingPidPath = join(coralHome, 'startup-pending.pid')
  const pidPath = join(coralHome, 'lifecycle.pid')
  process.env.CORAL_HOME = coralHome
  process.env.CORAL_MCP_TEST_TOKEN = 'bridge-\x1b[31m-value'

  const missingEnvironmentNames = Array.from({ length: 32 }, (_, index) =>
  {
    const prefix = `CORAL_MCP_MISSING_${String(index).padStart(2, '0')}_`
    return prefix + 'X'.repeat(128 - prefix.length)
  })
  const previousMissingEnvironment = missingEnvironmentNames.map(
    (name) => [name, process.env[name]] as const
  )
  for (const name of missingEnvironmentNames) delete process.env[name]
  const missingEnvironmentConfig = parseMcpConfig({
    servers: {
      missing_environment: {
        command: process.execPath,
        enabledTools: ['echo'],
        passEnv: missingEnvironmentNames,
      },
    },
  })
  assert.deepEqual(missingEnvironmentConfig.issues, [])
  const missingEnvironmentManager = new McpManager({
    config: missingEnvironmentConfig,
    mode: 'ask',
    permissions: defaultToolPermissions(),
    baseTools: allTools,
    maxDynamicToolTokens: 8_192,
  })
  try
  {
    assert.deepEqual(await missingEnvironmentManager.initialize(), [])
    const missingEnvironmentMessage = `missing required environment variable(s): ${missingEnvironmentNames.join(', ')}`
    assert.ok(missingEnvironmentMessage.length > 4_000)
    assert.equal(
      missingEnvironmentManager.getStatus().servers[0]?.message,
      missingEnvironmentMessage
    )
  }
  finally
  {
    await missingEnvironmentManager.dispose()
    for (const [name, value] of previousMissingEnvironment)
    {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }

  const startupConfig = parseMcpConfig({
    servers: {
      startup_ready: {
        command: process.execPath,
        args: [fixture, readyPidPath],
        enabledTools: ['echo'],
        passEnv: ['CORAL_MCP_TEST_TOKEN'],
      },
      startup_pending: {
        command: process.execPath,
        args: [fixture, pendingPidPath],
        enabledTools: ['slow'],
        passEnv: ['CORAL_MCP_TEST_TOKEN'],
      },
    },
  })
  const startupManager = new McpManager({
    config: startupConfig,
    mode: 'ask',
    permissions: defaultToolPermissions(),
    baseTools: allTools,
    maxDynamicToolTokens: 8_192,
  })
  const startupController = new AbortController()
  const startupTools = await startupManager.initialize({
    signal: startupController.signal,
    async onLaunchApproval(request)
    {
      if (request.alias === 'startup_ready') return true
      queueMicrotask(() => startupController.abort())
      return new Promise<boolean>(() =>
      {})
    },
  })
  assert.deepEqual(startupTools, [])
  assert.equal(existsSync(readyPidPath), false)
  assert.equal(existsSync(pendingPidPath), false)
  assert.equal(startupManager.getStatus().servers[0]?.state, 'stopped')
  await startupManager.dispose()

  // trust stays ordered while two approved servers connect concurrently
  const startupGatePath = join(coralHome, 'startup.gate')
  const concurrentPidPaths = ['a', 'b', 'c'].map((alias) =>
    join(coralHome, `concurrent-${alias}.pid`)
  )
  const concurrentConfig = parseMcpConfig({
    servers: Object.fromEntries(
      ['a', 'b', 'c'].map((alias, index) => [
        `concurrent_${alias}`,
        {
          command: process.execPath,
          args: [fixture, concurrentPidPaths[index], startupGatePath],
          enabledTools: ['echo'],
          passEnv: ['CORAL_MCP_TEST_TOKEN'],
        },
      ])
    ),
  })
  const concurrentManager = new McpManager({
    config: concurrentConfig,
    mode: 'ask',
    permissions: defaultToolPermissions(),
    baseTools: allTools,
    maxDynamicToolTokens: 8_192,
  })
  const approvalOrder: string[] = []
  const concurrentStartup = concurrentManager.initialize({
    async onLaunchApproval(request)
    {
      approvalOrder.push(request.alias)
      return true
    },
  })
  const firstConcurrentPid = await fixturePid(concurrentPidPaths[0]!)
  const secondConcurrentPid = await fixturePid(concurrentPidPaths[1]!)
  assert.deepEqual(approvalOrder, [
    'concurrent_a',
    'concurrent_b',
    'concurrent_c',
  ])
  assert.equal(existsSync(concurrentPidPaths[2]!), false)
  await writeFile(startupGatePath, 'open', 'utf8')
  const concurrentTools = await concurrentStartup
  assert.deepEqual(
    concurrentTools.map((tool) => tool.name),
    [
      'mcp__concurrent_a__echo',
      'mcp__concurrent_b__echo',
      'mcp__concurrent_c__echo',
    ]
  )
  const thirdConcurrentPid = await fixturePid(concurrentPidPaths[2]!)
  await concurrentManager.dispose()
  await Promise.all(
    [firstConcurrentPid, secondConcurrentPid, thirdConcurrentPid].map(
      waitForProcessExit
    )
  )

  // yolo starts current-trust servers while skipping stale identities without prompting
  const partialTrustedPidPath = join(coralHome, 'partial-trusted.pid')
  const partialStalePidPath = join(coralHome, 'partial-stale.pid')
  const partialConfig = parseMcpConfig({
    servers: {
      partial_trusted: {
        command: process.execPath,
        args: [fixture, partialTrustedPidPath],
        enabledTools: ['echo'],
        yoloTools: ['echo'],
        passEnv: ['CORAL_MCP_TEST_TOKEN'],
      },
      partial_stale: {
        command: process.execPath,
        args: [fixture, partialStalePidPath],
        enabledTools: ['echo'],
        yoloTools: ['echo'],
        passEnv: ['CORAL_MCP_TEST_TOKEN'],
      },
    },
  })
  assert.deepEqual(partialConfig.issues, [])
  const trustedServer = partialConfig.servers[0]!
  trustMcpLaunch({
    alias: trustedServer.alias,
    command: trustedServer.command,
    executable: process.execPath,
    args: trustedServer.args,
    launchCwd: trustedServer.launchCwd,
    passEnv: trustedServer.passEnv,
    enabledTools: trustedServer.enabledTools,
    yoloTools: trustedServer.yoloTools,
  })
  const partialManager = new McpManager({
    config: partialConfig,
    mode: 'yolo',
    permissions: defaultToolPermissions(),
    baseTools: allTools,
    maxDynamicToolTokens: 8_192,
  })
  let yoloLaunchApprovals = 0
  const partialTools = await partialManager.initialize({
    onLaunchApproval: async () =>
    {
      yoloLaunchApprovals += 1
      return true
    },
  })
  assert.deepEqual(
    partialTools.map((tool) => tool.name),
    ['mcp__partial_trusted__echo']
  )
  assert.equal(yoloLaunchApprovals, 0)
  assert.equal(partialManager.getStatus().servers[0]?.state, 'ready')
  assert.equal(partialManager.getStatus().servers[1]?.state, 'needs_trust')
  assert.equal(existsSync(partialStalePidPath), false)
  const partialTrustedPid = await fixturePid(partialTrustedPidPath)
  await partialManager.dispose()
  await waitForProcessExit(partialTrustedPid)

  // abort joins & closes connected clients that have not been installed yet
  const abortGatePath = join(coralHome, 'abort.gate')
  const abortPidPaths = ['a', 'b'].map((alias) =>
    join(coralHome, `abort-${alias}.pid`)
  )
  const concurrentAbortConfig = parseMcpConfig({
    servers: Object.fromEntries(
      ['a', 'b'].map((alias, index) => [
        `abort_${alias}`,
        {
          command: process.execPath,
          args: [fixture, abortPidPaths[index], abortGatePath],
          enabledTools: ['echo'],
          passEnv: ['CORAL_MCP_TEST_TOKEN'],
        },
      ])
    ),
  })
  const concurrentAbortManager = new McpManager({
    config: concurrentAbortConfig,
    mode: 'ask',
    permissions: defaultToolPermissions(),
    baseTools: allTools,
    maxDynamicToolTokens: 8_192,
  })
  const concurrentAbortController = new AbortController()
  const concurrentAbortStartup = concurrentAbortManager.initialize({
    signal: concurrentAbortController.signal,
    onLaunchApproval: async () => true,
  })
  const abortPids = await Promise.all(abortPidPaths.map(fixturePid))
  concurrentAbortController.abort()
  assert.deepEqual(await concurrentAbortStartup, [])
  assert.ok(
    concurrentAbortManager
      .getStatus()
      .servers.every((status) => status.state === 'stopped')
  )
  await Promise.all(abortPids.map(waitForProcessExit))
  await concurrentAbortManager.dispose()

  // disposal wins a race w/ the lazy manager import before any child starts
  const lazyPidPath = join(coralHome, 'lazy-dispose.pid')
  const lazyConfig = parseMcpConfig({
    servers: {
      lazy_dispose: {
        command: process.execPath,
        args: [fixture, lazyPidPath],
        enabledTools: ['echo'],
        passEnv: ['CORAL_MCP_TEST_TOKEN'],
      },
    },
  })
  let lazyApprovals = 0
  const { agent: lazyAgent, streams: lazyStreams } = makeFakeAgent(
    await tempDir('coral-mcp-lazy-dispose-ws-'),
    [[{ message: { role: 'assistant', content: 'done' }, done: true }]],
    { mcpMode: 'ask', mcpConfig: lazyConfig, numCtx: 8_192 }
  )
  const lazyRun = lazyAgent.run(
    'start MCP',
    makeAgentEvents({
      onMcpLaunchApproval: async () =>
      {
        lazyApprovals += 1
        return true
      },
    })
  )
  const lazyDispose = lazyAgent.dispose()
  assert.equal(lazyAgent.dispose(), lazyDispose)
  await Promise.all([lazyRun, lazyDispose])
  assert.equal(lazyApprovals, 0)
  assert.equal(lazyStreams(), 0)
  assert.equal(existsSync(lazyPidPath), false)

  const manager = managerFor('lifecycle', 'slow', pidPath, 10_000)
  const tools = await manager.initialize({
    onLaunchApproval: async () => true,
  })
  const pid = await fixturePid(pidPath)
  const controller = new AbortController()
  const call = tools[0]!.execute(
    { delayMs: 30_000 },
    {
      cwd: process.cwd(),
      ollamaHost: 'http://localhost:11434',
      signal: controller.signal,
    }
  )
  setTimeout(() => controller.abort(), 50)

  await assert.rejects(call)
  const status = manager.getStatus().servers[0]
  assert.equal(status?.state, 'stopped')
  assert.match(status?.message ?? '', /interrupted/)
  await waitForProcessExit(pid)
  await manager.dispose()
  await manager.dispose()
})

test('MCP close replaces a ready server advisory with the close reason', async () =>
{
  const coralHome = await tempDir('coral-mcp-close-home-')
  const pidPath = join(coralHome, 'close.pid')
  process.env.CORAL_HOME = coralHome
  const config = parseMcpConfig({
    servers: {
      closing: {
        command: process.execPath,
        args: [fixture, pidPath],
        enabledTools: ['echo', 'not_exposed'],
        startupTimeoutMs: 5_000,
      },
    },
  })
  const manager = new McpManager({
    config,
    mode: 'ask',
    permissions: defaultToolPermissions(),
    baseTools: allTools,
    maxDynamicToolTokens: 8_192,
  })
  try
  {
    await manager.initialize({ onLaunchApproval: async () => true })
    const ready = manager.getStatus().servers[0]
    assert.equal(ready?.state, 'ready')
    assert.match(ready?.message ?? '', /not exposed by server: not_exposed/)

    const pid = await fixturePid(pidPath)
    process.kill(pid, 'SIGKILL')
    await waitForProcessExit(pid)
    const deadline = Date.now() + 2_000
    while (
      manager.getStatus().servers[0]?.state === 'ready' &&
      Date.now() < deadline
    )
    {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    const closed = manager.getStatus().servers[0]
    assert.equal(closed?.state, 'failed')
    assert.equal(closed?.message, 'MCP server connection closed')
  }
  finally
  {
    await manager.dispose()
  }
})
