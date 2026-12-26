// tests/helpers/controlled-child.ts
// observe shell descendants and clean up only processes bearing the fixture marker

import { strict as assert } from 'node:assert'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { bashTool } from '../../src/tools/bash.js'
import { withDeadline } from './deadline.js'

// a zombie may keep its pid until the host reaps it
function isAlive(pid: number): boolean
{
  if (process.platform === 'linux')
  {
    try
    {
      const status = readFileSync(`/proc/${pid}/status`, 'utf8')
      return !/^State:\s+[ZX]\b/m.test(status)
    }
    catch (error)
    {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
      throw error
    }
  }
  const state = spawnSync('ps', ['-o', 'state=', '-p', String(pid)], {
    encoding: 'utf8',
    timeout: 1000,
  })
  if (state.error) throw state.error
  return state.status === 0 && !state.stdout.trim().startsWith('Z')
}

export async function cleanupFixture(marker: string): Promise<void>
{
  if (!existsSync(marker)) return
  const pid = Number(readFileSync(marker, 'utf8').trim())
  if (!Number.isSafeInteger(pid) || pid <= 0) return
  for (const signal of ['SIGTERM', 'SIGKILL'] as const)
  {
    const command = spawnSync('ps', ['-ww', '-o', 'args=', '-p', String(pid)], {
      encoding: 'utf8',
      timeout: 1000,
    })
    if (command.status !== 0 || !command.stdout.includes(marker)) return
    try
    {
      process.kill(pid, signal)
    }
    catch (error)
    {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') return
      throw error
    }
    for (let i = 0; i < 25 && isAlive(pid); i++) await delay(20)
    if (!isAlive(pid)) return
  }
}

export function controlledChild(t: TestContext, dir: string)
{
  const marker = join(dir, 'started')
  const script = join(import.meta.dirname, '../fixtures/controlled-child.ts')
  const command = [process.execPath, script, marker]
    .map((part) => "'" + part.replaceAll("'", "'\\''") + "'")
    .join(' ')
  t.after(() => cleanupFixture(marker))
  return {
    command,
    marker,
    async started()
    {
      await t.waitFor(() => assert.ok(existsSync(marker)), { timeout: 5000 })
      const pid = Number(readFileSync(marker, 'utf8'))
      assert.ok(Number.isSafeInteger(pid) && pid > 0 && isAlive(pid))
      return () => t.waitFor(() => assert.ok(!isAlive(pid)), { timeout: 5000 })
    },
  }
}

export async function assertBashCancellation(
  t: TestContext,
  dir: string,
  compound: boolean
)
{
  const child = controlledChild(t, dir)
  const controller = new AbortController()
  const command = compound
    ? child.command + '; touch after; echo done'
    : child.command
  const running = bashTool.execute(
    { command },
    { cwd: dir, ollamaHost: 'http://unused', signal: controller.signal }
  )
  try
  {
    const waitForExit = await Promise.race([
      child.started(),
      running.then(() => assert.fail('bash settled before child startup')),
    ])
    controller.abort()
    const result = await withDeadline(running, 'cancelled shell', 5000)
    assert.match(result.error ?? '', /cancelled/)
    await waitForExit()
    assert.ok(existsSync(child.marker + '.terminated'))
    if (compound)
    {
      assert.equal(existsSync(join(dir, 'after')), false)
      assert.equal(result.output.includes('done'), false)
    }
  }
  finally
  {
    controller.abort()
  }
}
