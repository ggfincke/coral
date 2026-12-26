// tests/cli/exec.test.ts
// verify headless capability profiles and structured execution evidence

import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import type { AgentInferenceClient } from '../../src/agent/agent.js'
import { resolveHeadlessProfile, runCoralExec } from '../../src/cli/exec.js'
import { resolveMcpConfig } from '../../src/config/mcp.js'
import { resolveMcpExecutable } from '../../src/mcp/launch.js'
import { isMcpLaunchTrusted, trustMcpLaunch } from '../../src/mcp/trust.js'

import { cleanupFixture } from '../helpers/controlled-child.js'

const mcpFixture = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  'fixtures',
  'mcp-stdio-server.js'
)

test('headless profiles exclude nested and Git-mutation capabilities', () =>
{
  const readOnly = resolveHeadlessProfile('read-only')
  const readNames = readOnly.tools.map((tool) => tool.name)
  assert.ok(readNames.includes('read_file'))
  assert.ok(readNames.includes('git_status'))
  assert.equal(readNames.includes('write_file'), false)
  assert.equal(readNames.includes('bash'), false)
  assert.equal(readNames.includes('task'), false)

  const workspaceWrite = resolveHeadlessProfile('workspace-write')
  const writeNames = workspaceWrite.tools.map((tool) => tool.name)
  assert.ok(writeNames.includes('write_file'))
  assert.ok(writeNames.includes('edit_file'))
  assert.ok(writeNames.includes('bash'))
  assert.equal(writeNames.includes('task'), false)
  assert.equal(writeNames.includes('git_commit'), false)
  assert.equal(writeNames.includes('git_push'), false)
  assert.ok(
    Object.values(workspaceWrite.permissions).every(
      (policy) => policy === 'always_allow'
    )
  )
})

test('headless execution emits JSONL and atomically writes its final result', async () =>
{
  const dir = await mkdtemp(join(tmpdir(), 'coral-exec-'))
  const resultFile = join(dir, 'artifacts', 'result.json')
  const stdout: string[] = []
  const stderr: string[] = []
  const inferenceClient: AgentInferenceClient = {
    startKeepAlive()
    {},
    async showModel()
    {
      return { contextLength: 8_192, architecture: 'gemma' }
    },
    async listModels()
    {
      return []
    },
    async *chatStream(request)
    {
      assert.equal(request.think, false)
      yield {
        message: {
          role: 'assistant',
          content:
            '{"summary":"done","assumptions":[],"risks":[],"follow_ups":[]}',
        },
        done: true,
        prompt_eval_count: 12,
        eval_count: 8,
      }
    },
  }

  try
  {
    const result = await runCoralExec(
      {
        prompt: 'inspect the repository',
        think: false,
        cwd: dir,
        model: 'fake-model',
        host: 'http://localhost:11434',
        permissionProfile: 'read-only',
        outputFormat: 'stream-json',
        resultFile,
        mcp: false,
      },
      {
        inferenceClient,
        createRunId: () => 'run-fixture',
        writeStdout: (text) => stdout.push(text),
        writeStderr: (text) => stderr.push(text),
      }
    )

    assert.equal(result.status, 'completed')
    assert.equal(result.run_id, 'run-fixture')
    assert.equal(result.usage.prompt_tokens, 12)
    assert.equal(result.usage.completion_tokens, 8)
    assert.deepEqual(stderr, [])
    assert.deepEqual(JSON.parse(await readFile(resultFile, 'utf-8')), result)
    const events = stdout
      .join('')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>)
    assert.deepEqual(
      events.map((event) => event.type),
      ['init', 'assistant_delta', 'usage', 'done', 'result']
    )
    assert.equal(events.at(-1)?.status, 'completed')
  }
  finally
  {
    await rm(dir, { recursive: true, force: true })
  }
})

test('tool-free generation stays ephemeral and reports inference failure and cancellation', async () =>
{
  const dir = await mkdtemp(join(tmpdir(), 'coral-exec-none-'))
  const userHomeDir = join(dir, 'user-home')
  const coralHomeDir = join(dir, 'coral-home')
  const workspaceDir = join(dir, 'workspace')
  const pidPath = join(dir, 'mcp-fixture.pid')
  const savedHome = process.env.HOME
  const savedUserProfile = process.env.USERPROFILE
  const savedCoralHome = process.env.CORAL_HOME
  await mkdir(userHomeDir, { recursive: true })
  await mkdir(workspaceDir, { recursive: true })
  process.env.HOME = userHomeDir
  process.env.USERPROFILE = userHomeDir
  process.env.CORAL_HOME = coralHomeDir
  try
  {
    // seed a configured, trusted stdio MCP server so none must suppress it
    await writeFile(
      join(userHomeDir, '.coral.json'),
      JSON.stringify({
        permissions: { mcp__fixture__echo: 'always_allow' },
        mcp: {
          servers: {
            fixture: {
              command: process.execPath,
              args: [mcpFixture, pidPath],
              enabledTools: ['echo'],
              startupTimeoutMs: 5_000,
              toolTimeoutMs: 5_000,
            },
          },
        },
      }),
      'utf-8'
    )
    const resolvedMcp = resolveMcpConfig()
    assert.deepEqual(resolvedMcp.issues, [])
    assert.equal(resolvedMcp.servers.length, 1)
    const server = resolvedMcp.servers[0]!
    const executable = await resolveMcpExecutable(
      server.command,
      process.env.PATH ?? ''
    )
    const descriptor = {
      alias: server.alias,
      command: server.command,
      executable,
      args: server.args,
      launchCwd: server.launchCwd,
      passEnv: server.passEnv,
      enabledTools: server.enabledTools,
      yoloTools: server.yoloTools,
    }
    trustMcpLaunch(descriptor)
    assert.equal(isMcpLaunchTrusted(descriptor), true)

    for (const mode of ['complete', 'fail', 'cancel'])
    {
      const abort = new AbortController()
      const stderr: string[] = []
      let chatCalls = 0
      const result = await runCoralExec(
        {
          prompt: 'generate a title',
          cwd: workspaceDir,
          model: 'fixture',
          host: 'http://ollama.test',
          permissionProfile: 'none',
          outputFormat: 'json',
          mcp: true,
        },
        {
          writeStdout()
          {},
          writeStderr: (text) => stderr.push(text),
          inferenceClient: {
            startKeepAlive()
            {},
            async listModels()
            {
              return []
            },
            async showModel()
            {
              return { contextLength: 8192, architecture: 'gemma' }
            },
            async *chatStream(request)
            {
              chatCalls += 1
              // assert an explicit empty tools array rather than an omitted field
              assert.equal(Object.hasOwn(request, 'tools'), true)
              assert.deepEqual(request.tools, [])
              if (mode === 'fail') throw new Error('inference unavailable')
              if (mode === 'cancel') abort.abort()
              yield {
                message: { role: 'assistant', content: 'title' },
                done: true,
              }
            },
          },
        },
        abort.signal
      )
      assert.equal(chatCalls, 1)
      assert.equal(existsSync(pidPath), false)
      if (mode === 'complete') assert.deepEqual(stderr, [])
      assert.equal(
        result.status,
        mode === 'complete'
          ? 'completed'
          : mode === 'fail'
            ? 'failed'
            : 'cancelled'
      )
    }
    assert.equal(existsSync(join(coralHomeDir, 'sessions')), false)
  }
  finally
  {
    await cleanupFixture(pidPath)
    if (savedHome === undefined) delete process.env.HOME
    else process.env.HOME = savedHome
    if (savedUserProfile === undefined) delete process.env.USERPROFILE
    else process.env.USERPROFILE = savedUserProfile
    if (savedCoralHome === undefined) delete process.env.CORAL_HOME
    else process.env.CORAL_HOME = savedCoralHome
    await rm(dir, { recursive: true, force: true })
  }
})

// one-shot client whose final reply is the given text
function replyClient(content: string): AgentInferenceClient
{
  return {
    startKeepAlive()
    {},
    async listModels()
    {
      return []
    },
    async showModel()
    {
      return { contextLength: 8192, architecture: 'gemma' }
    },
    async *chatStream()
    {
      yield { message: { role: 'assistant', content }, done: true }
    },
  }
}

test('text output strips terminal controls on a TTY and stays raw for pipes', async () =>
{
  const dir = await mkdtemp(join(tmpdir(), 'coral-exec-tty-'))
  const reply = 'hi\u001b]52;c;QQ==\u0007'
  try
  {
    for (const isTTY of [true, false])
    {
      const stdout: string[] = []
      await runCoralExec(
        {
          prompt: 'say hi',
          cwd: dir,
          model: 'fixture',
          host: 'http://ollama.test',
          permissionProfile: 'none',
          outputFormat: 'text',
          mcp: false,
        },
        {
          inferenceClient: replyClient(reply),
          writeStdout: (text) => stdout.push(text),
          writeStderr()
          {},
          stdoutIsTTY: isTTY,
        }
      )
      assert.equal(stdout.join(''), isTTY ? 'hi\n' : `${reply}\n`)
    }
  }
  finally
  {
    await rm(dir, { recursive: true, force: true })
  }
})

test('result file keeps an existing parent directory mode', async () =>
{
  const dir = await mkdtemp(join(tmpdir(), 'coral-exec-result-mode-'))
  try
  {
    await chmod(dir, 0o755)
    const resultFile = join(dir, 'result.json')
    const result = await runCoralExec(
      {
        prompt: 'say hi',
        cwd: dir,
        model: 'fixture',
        host: 'http://ollama.test',
        permissionProfile: 'none',
        outputFormat: 'json',
        resultFile,
        mcp: false,
      },
      {
        inferenceClient: replyClient('hi'),
        writeStdout()
        {},
        writeStderr()
        {},
      }
    )
    assert.equal(result.status, 'completed')
    assert.equal(JSON.parse(await readFile(resultFile, 'utf-8')).response, 'hi')
    if (process.platform !== 'win32')
    {
      assert.equal((await stat(dir)).mode & 0o7777, 0o755)
      assert.equal((await stat(resultFile)).mode & 0o777, 0o600)
    }
  }
  finally
  {
    await rm(dir, { recursive: true, force: true })
  }
})
