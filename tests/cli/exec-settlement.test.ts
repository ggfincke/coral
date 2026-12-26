// tests/cli/exec-settlement.test.ts
// prove exec settles from the Agent outcome and keeps configured denies

import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import type { AgentInferenceClient } from '../../src/agent/agent.js'
import { runCoralExec, type CoralExecOptions } from '../../src/cli/exec.js'

// client whose first reply calls one tool; later replies repeat it or finish
function toolCallClient(
  name: string,
  args: Record<string, unknown>,
  repeat: boolean
): AgentInferenceClient
{
  let requests = 0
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
      requests++
      yield repeat || requests === 1
        ? {
            message: {
              role: 'assistant',
              content: '',
              tool_calls: [{ function: { name, arguments: args } }],
            },
            done: true,
          }
        : { message: { role: 'assistant', content: 'done' }, done: true }
    },
  }
}

async function runInTempDir(
  options: Pick<CoralExecOptions, 'permissionProfile'>,
  inferenceClient: AgentInferenceClient,
  prepare: (dir: string) => Promise<void> = async () =>
  {}
)
{
  const dir = await mkdtemp(join(tmpdir(), 'coral-exec-settlement-'))
  const stdout: string[] = []
  try
  {
    await prepare(dir)
    const result = await runCoralExec(
      {
        prompt: 'work',
        think: false,
        cwd: dir,
        model: 'fixture',
        host: 'http://ollama.test',
        outputFormat: 'stream-json',
        mcp: false,
        ...options,
      },
      {
        inferenceClient,
        writeStdout: (text) => stdout.push(text),
        writeStderr()
        {},
      }
    )
    const events = stdout
      .join('')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>)
    return { result, events }
  }
  finally
  {
    await rm(dir, { recursive: true, force: true })
  }
}

test('a declined doom loop settles as doom_loop_stopped, not completed', async () =>
{
  const { result, events } = await runInTempDir(
    { permissionProfile: 'read-only' },
    toolCallClient('read_file', { path: 'missing.txt' }, true)
  )

  assert.equal(result.status, 'doom_loop_stopped')
  assert.match(result.error ?? '', /doom-loop guard/)
  assert.ok(events.some((event) => event.type === 'doom_loop_stopped'))
  assert.equal(events.at(-1)?.status, 'doom_loop_stopped')
})

test('a configured always_deny wins over the workspace-write profile', async () =>
{
  const { result, events } = await runInTempDir(
    { permissionProfile: 'workspace-write' },
    toolCallClient('bash', { command: 'echo hi' }, false),
    (dir) =>
      writeFile(
        join(dir, '.coral.json'),
        JSON.stringify({ permissions: { bash: 'always_deny' } })
      )
  )

  assert.equal(result.status, 'completed')
  const bashResult = events.find(
    (event) => event.type === 'tool_result' && event.name === 'bash'
  )
  assert.match(String(bashResult?.error), /denied by permission policy/)
})

test('workspace-write declines outside and protected writes before running write_file', async () =>
{
  // keep sibling outside targets inside a private parent and verify before cleanup
  const parent = await mkdtemp(join(tmpdir(), 'coral-exec-boundary-'))
  const workspace = join(parent, 'workspace')
  const outsideRelative = join(parent, 'outside.txt')
  const outsideSibling = join(parent, 'sibling.txt')
  const protectedHook = join(workspace, '.git', 'hooks', 'pre-commit')
  const insideFile = join(workspace, 'allowed.txt')
  const stdout: string[] = []
  let requests = 0
  try
  {
    await mkdir(join(workspace, '.git', 'hooks'), { recursive: true })
    const result = await runCoralExec(
      {
        prompt: 'write files',
        think: false,
        cwd: workspace,
        model: 'fixture',
        host: 'http://ollama.test',
        permissionProfile: 'workspace-write',
        outputFormat: 'stream-json',
        mcp: false,
      },
      {
        writeStdout: (text) => stdout.push(text),
        writeStderr()
        {},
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
          async *chatStream()
          {
            requests += 1
            if (requests === 1)
            {
              yield {
                message: {
                  role: 'assistant',
                  content: '',
                  tool_calls: [
                    '../outside.txt',
                    outsideSibling,
                    '.git/hooks/pre-commit',
                    'allowed.txt',
                  ].map((path) => ({
                    function: {
                      name: 'write_file',
                      arguments: { path, content: 'inside\n' },
                    },
                  })),
                },
                done: true,
              }
              return
            }
            yield {
              message: { role: 'assistant', content: 'done' },
              done: true,
            }
          },
        },
      }
    )

    const events = stdout
      .join('')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>)
    const rejected = events.filter(
      (event) => event.type === 'approval_rejected'
    )
    const writeResults = events.filter(
      (event) => event.type === 'tool_result' && event.name === 'write_file'
    )

    assert.equal(result.status, 'completed')
    assert.equal(existsSync(outsideRelative), false)
    assert.equal(existsSync(outsideSibling), false)
    assert.equal(existsSync(protectedHook), false)
    assert.equal(await readFile(insideFile, 'utf-8'), 'inside\n')
    assert.deepEqual(
      rejected.map((event) => [
        event.name,
        (event.args as Record<string, unknown> | undefined)?.path,
      ]),
      [
        ['write_file', '../outside.txt'],
        ['write_file', outsideSibling],
        ['write_file', '.git/hooks/pre-commit'],
      ]
    )
    assert.equal(writeResults.length, 4)
    for (const denied of writeResults.slice(0, 3))
    {
      assert.ok(typeof denied.error === 'string' && denied.error.length > 0)
    }
    assert.equal(writeResults[3]?.error, undefined)
  }
  finally
  {
    await rm(parent, { recursive: true, force: true })
  }
})
