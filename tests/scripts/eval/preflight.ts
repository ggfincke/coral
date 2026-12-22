// tests/scripts/eval/preflight.ts
// check each task's grader against its broken & reference states, w/o a model

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { toErrorMessage } from '../../../src/utils/errors.js'
import type { EvalTask } from './types.js'

export interface PreflightResult
{
  taskId: string
  status: 'ok' | 'skipped' | 'broken'
  detail: string
}

async function preflightTask(
  task: EvalTask,
  applyReference: (dir: string) => Promise<void>
): Promise<PreflightResult>
{
  const dir = await mkdtemp(join(tmpdir(), 'coral-preflight-'))
  const broken = (detail: string): PreflightResult => ({
    taskId: task.id,
    status: 'broken',
    detail,
  })
  try
  {
    const ctx = { dir, messages: [], finalText: '' }
    await task.setup(dir)
    const before = await task.grade(ctx)
    if (before.passed) return broken('the unsolved fixture passes its check')
    await applyReference(dir)
    const after = await task.grade(ctx)
    if (!after.passed) return broken(`the reference fails: ${after.detail}`)
    return {
      taskId: task.id,
      status: 'ok',
      detail: `unsolved fails (${before.detail}), reference passes`,
    }
  }
  catch (err)
  {
    return broken(toErrorMessage(err))
  }
  finally
  {
    await rm(dir, { recursive: true, force: true })
  }
}

// run every task that has a reference; the rest are graded on the answer text
export async function runPreflight(
  tasks: EvalTask[]
): Promise<PreflightResult[]>
{
  const results: PreflightResult[] = []
  for (const task of tasks)
  {
    results.push(
      task.applyReference
        ? await preflightTask(task, task.applyReference)
        : { taskId: task.id, status: 'skipped', detail: 'has no reference' }
    )
  }
  return results
}
