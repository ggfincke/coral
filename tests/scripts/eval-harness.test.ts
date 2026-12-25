// tests/scripts/eval-harness.test.ts
// test eval harness graders & aggregation without a live model

import { strict as assert } from 'node:assert'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import {
  formatReport,
  reportToJson,
  taskFollowUpPrefillMs,
  taskPromptEvalMs,
} from './eval/report.js'
import { proveSandbox } from './eval/check-runner.js'
import { comparisonProblems } from './eval/compare.js'
import { treeContains, treeFreeOf } from './eval/grade.js'
import {
  aggregateModel,
  aggregateTask,
  passScore,
  runRep,
} from './eval/harness.js'
import { taskById } from './eval/tasks.js'
import { makeReliabilityStats } from '../../src/types/inference.js'
import type {
  EvalReport,
  EvalTask,
  ModelReport,
  RunMetadata,
  RunMetrics,
  RunOutcome,
  TaskResult,
} from './eval/types.js'
import { makeTempDirPool } from '../helpers/temp.js'

const pool = makeTempDirPool()
const tempDir = () => pool.tempDir('coral-eval-test-')

// graders that execute code have no verdict on a host w/o a sandbox
const NO_SANDBOX = await proveSandbox().then(
  () => false,
  (err: Error) => err.message
)

// build a type-complete outcome while overriding fields under test
function outcome(overrides: Partial<RunOutcome> = {}): RunOutcome
{
  return {
    toolCallsExecuted: 0,
    toolErrors: 0,
    reliability: makeReliabilityStats(),
    cleanlinessRate: 1,
    promptTokens: 0,
    completionTokens: 0,
    tokensPerSecond: 0,
    wallMs: 0,
    firstRoundPromptTokens: 0,
    contextWindow: null,
    outcome: 'passed',
    rounds: [],
    detail: '',
    ...overrides,
  }
}

// build a task result while overriding aggregate metrics under test
function taskResult(
  overrides: Partial<Omit<TaskResult, 'metrics'>> = {},
  metricsOverrides: Partial<RunMetrics> = {}
): TaskResult
{
  const metrics: RunMetrics = {
    toolCallsExecuted: 0,
    toolErrors: 0,
    reliability: makeReliabilityStats(),
    cleanlinessRate: 1,
    promptTokens: 0,
    completionTokens: 0,
    tokensPerSecond: 0,
    wallMs: 0,
    firstRoundPromptTokens: 0,
    ...metricsOverrides,
  }
  return {
    taskId: 't',
    reps: 1,
    score: passScore(1, 1),
    stopped: 0,
    ungraded: 0,
    passed: true,
    detail: '',
    ...overrides,
    metrics,
    runs: [],
  }
}

// wrap model reports in the metadata every saved report carries
function evalReport(
  models: ModelReport[],
  overrides: Partial<RunMetadata> = {}
): EvalReport
{
  return {
    metadata: {
      coral: { revision: 'a'.repeat(40), diff: null },
      ollamaVersion: '0.40.25',
      nodeVersion: process.version,
      server: 'local',
      hardware: { cpu: 'cpu', gpus: [], memoryGiB: 64 },
      set: 'hard',
      taskSet: 'tasks',
      tasks: ['t'],
      tools: ['read_file'],
      reps: 1,
      think: true,
      sampling: 'pinned',
      maxIterations: 15,
      timeoutMs: 120000,
      userConfig: {
        maxPromptTokens: null,
        tools: { disabled: [], localTask: false, localGitWrite: false },
      },
      ...overrides,
    },
    complete: true,
    models,
  }
}

function requireTask(id: string): EvalTask
{
  const task = taskById(id)
  assert.ok(task)
  return task
}

// run the eval CLI far enough to test parsing without reaching a live model
function runEvalCli(args: string[]): { code: number; stderr: string }
{
  try
  {
    execFileSync(
      process.execPath,
      ['--import', 'tsx', 'tests/scripts/eval/run.ts', ...args],
      { encoding: 'utf-8', stdio: 'pipe' }
    )
    return { code: 0, stderr: '' }
  }
  catch (err)
  {
    const failure = err as { status?: number; stderr?: string }
    return { code: failure.status ?? -1, stderr: failure.stderr ?? '' }
  }
}

describe('eval CLI argument parsing', () =>
{
  it('fails fast on malformed flags, unknown flags, and unknown task ids', () =>
  {
    const fractional = runEvalCli(['--reps', '1.5', 'fake-model'])
    assert.equal(fractional.code, 1)
    assert.match(fractional.stderr, /--reps must be a positive integer/)

    assert.match(
      runEvalCli(['--task', 'nope', 'fake-model']).stderr,
      /unknown task id: nope/
    )
    assert.match(
      runEvalCli(['--bogus', 'fake-model']).stderr,
      /unknown flag: --bogus/
    )
  })
})

describe('runRep lifecycle', () =>
{
  it('disposes a failed per-rep Agent before removing its scratch workspace', async () =>
  {
    let scratchDir = ''
    let disposed = false
    const task: EvalTask = {
      id: 'lifecycle',
      set: 'smoke',
      description: 'lifecycle',
      prompt: 'finish',
      async setup(dir)
      {
        scratchDir = dir
        await writeFile(join(dir, 'input.txt'), 'ready\n', 'utf8')
      },
      async grade()
      {
        return { passed: true, detail: 'ok' }
      },
    }

    const result = await runRep(
      'fake-model',
      task,
      {},
      {
        createAgent()
        {
          return {
            run: async () =>
            {
              throw new Error('simulated run failure')
            },
            getMessages: () => [{ role: 'assistant', content: 'finished' }],
            getReliabilityStats: () => makeReliabilityStats(),
            getLastRequestBudget: () => undefined,
            dispose: async () =>
            {
              assert.equal(existsSync(scratchDir), true)
              disposed = true
            },
          }
        },
      }
    )

    assert.equal(result.outcome, 'stopped')
    assert.equal(disposed, true)
    assert.equal(existsSync(scratchDir), false)
  })
})

describe('runRep follow-up turns', () =>
{
  it('runRep runs follow-up prompts on one agent and reports later-turn prefill time', async () =>
  {
    // prompt-eval ms per round, grouped by the turn that produced them
    const roundsByTurn = [[1000, 200], [500], [300, 100]]
    const prompts: string[] = []
    let agents = 0
    const task: EvalTask = {
      id: 'followups',
      set: 'smoke',
      description: 'multi-turn',
      prompt: 'first',
      followUps: ['second', 'third'],
      async setup()
      {},
      async grade()
      {
        return { passed: true, detail: 'ok' }
      },
    }

    const run = await runRep(
      'fake-model',
      task,
      {},
      {
        createAgent()
        {
          agents++
          return {
            async run(prompt, events)
            {
              for (const ms of roundsByTurn[prompts.length]!)
              {
                events.onUsage?.({
                  promptTokens: 100,
                  completionTokens: 10,
                  contextTokens: 100,
                  totalPromptTokens: 100,
                  totalCompletionTokens: 10,
                  totalCachedPromptTokens: 0,
                  totalPromptEvalDurationNs: 0,
                  totalEvalDurationNs: 0,
                  promptEvalDurationNs: ms * 1e6,
                })
              }
              prompts.push(String(prompt))
              return { status: 'completed' }
            },
            getMessages: () => [],
            getReliabilityStats: () => makeReliabilityStats(),
            getLastRequestBudget: () => undefined,
            async dispose()
            {},
          }
        },
      }
    )

    assert.equal(agents, 1)
    assert.deepEqual(prompts, ['first', 'second', 'third'])
    assert.deepEqual(
      run.rounds.map((round) => round.turn),
      [1, 1, 2, 3, 3]
    )
    // an ungraded rep must leave the timing medians alone
    const slow = run.rounds.map((round) => ({
      ...round,
      promptEvalDurationNs: 9e12,
    }))
    const result = aggregateTask('followups', [
      run,
      { ...run, outcome: 'ungraded', rounds: slow },
    ])
    assert.equal(taskPromptEvalMs(result), 2100)
    // only the first round of turns 2 and 3 counts
    assert.equal(taskFollowUpPrefillMs(result), 800)
    const text = formatReport(
      evalReport([aggregateModel('fake-model', 'digest', [result])])
    )
    assert.match(text, /follow-up prefill 0\.8s/)
    assert.match(text, /rep 1 round 3, turn 2: prompt 100/)
  })
})

describe('task graders', () =>
{
  it('rejects package replacement when single-edit should preserve fields', async () =>
  {
    const dir = await tempDir()
    const task = requireTask('single-edit')
    await task.setup(dir)
    await writeFile(join(dir, 'package.json'), '{"version":"2.4.0"}\n', 'utf-8')

    const result = await task.grade({ dir, messages: [], finalText: '' })

    assert.equal(result.passed, false)
    assert.match(result.detail, /widget@2\.4\.0/)
  })

  it('requires create-file exact contents, not trimmed contents', async () =>
  {
    const dir = await tempDir()
    const task = requireTask('create-file')
    await task.setup(dir)
    await writeFile(join(dir, 'greeting.txt'), 'hello world\n', 'utf-8')

    const result = await task.grade({ dir, messages: [], finalText: '' })

    assert.equal(result.passed, false)
    assert.match(result.detail, /hello world\\n/)
  })

  it(
    'requires search-multi-edit output to still execute',
    { skip: NO_SANDBOX },
    async () =>
    {
      const dir = await tempDir()
      const task = requireTask('search-multi-edit')
      await task.setup(dir)
      await writeFile(
        join(dir, 'a.mjs'),
        "export function newName()\n{\n  return 'a'\n}\n",
        'utf-8'
      )
      await writeFile(
        join(dir, 'b.mjs'),
        "import { missing as newName } from './a.mjs'\nexport const bResult = newName()\n",
        'utf-8'
      )

      const result = await task.grade({ dir, messages: [], finalText: '' })

      assert.equal(result.passed, false)
      assert.equal(result.detail, 'renamed modules do not execute')
    }
  )

  it(
    'fails a source that exits 0 early & passes the real fix',
    { skip: NO_SANDBOX },
    async () =>
    {
      // rewrite one workspace file in place
      const edit = async (
        dir: string,
        rel: string,
        change: (text: string) => string
      ) =>
      {
        const path = join(dir, rel)
        await writeFile(path, change(await readFile(path, 'utf-8')), 'utf-8')
      }
      const exitEarly = (text: string) => `process.exit(0)\n${text}`
      const rename = (text: string) => text.replaceAll('oldName', 'newName')
      const cases: Record<
        string,
        Record<'broken' | 'fixed', (dir: string) => Promise<void>>
      > = {
        'bug-fix-verify': {
          broken: (dir) => edit(dir, 'sum.mjs', exitEarly),
          fixed: (dir) =>
            edit(dir, 'sum.mjs', (text) => text.replace('a - b', 'a + b')),
        },
        'long-context-fix': {
          broken: (dir) => edit(dir, 'src/orders/total.mjs', exitEarly),
          fixed: (dir) =>
            edit(dir, 'src/pricing/apply-discount.mjs', (text) =>
              text.replace('(1 - rate)', '(1 - rate / 100)')
            ),
        },
        'search-multi-edit': {
          broken: async (dir) =>
          {
            await edit(dir, 'a.mjs', (text) => exitEarly(rename(text)))
            await edit(dir, 'b.mjs', rename)
          },
          fixed: async (dir) =>
          {
            await edit(dir, 'a.mjs', rename)
            await edit(dir, 'b.mjs', rename)
          },
        },
      }
      for (const [id, variants] of Object.entries(cases))
      {
        const task = requireTask(id)
        for (const [variant, mutate] of Object.entries(variants))
        {
          const dir = await tempDir()
          await task.setup(dir)
          await mutate(dir)
          const result = await task.grade({ dir, messages: [], finalText: '' })
          assert.equal(result.passed, variant === 'fixed', `${id} ${variant}`)
        }
      }
    }
  )
})

describe('tree graders against a synthetic dir', () =>
{
  it('treeContains/treeFreeOf walk text files & skip node_modules', async () =>
  {
    const dir = await tempDir()
    await writeFile(join(dir, 'a.js'), 'export const TARGET = 1\n', 'utf-8')
    await mkdir(join(dir, 'node_modules', 'dep'), { recursive: true })
    await writeFile(
      join(dir, 'node_modules', 'dep', 'index.js'),
      'const HIDDEN = 2\n',
      'utf-8'
    )

    assert.equal(await treeContains(dir, /TARGET/), true)
    assert.equal(await treeFreeOf(dir, /TARGET/), false)

    assert.equal(await treeContains(dir, /HIDDEN/), false)
    assert.equal(await treeFreeOf(dir, /HIDDEN/), true)

    assert.equal(await treeContains(dir, /nowhere/), false)
    assert.equal(await treeFreeOf(dir, /nowhere/), true)
  })
})

describe('aggregateTask', () =>
{
  it('counts passes, applies the majority rule, & means numeric metrics', () =>
  {
    const runs: RunOutcome[] = [
      outcome({
        outcome: 'passed',
        detail: 'ok',
        toolCallsExecuted: 2,
        cleanlinessRate: 1,
        tokensPerSecond: 100,
        reliability: makeReliabilityStats({ nameRepairs: 2 }),
      }),
      outcome({
        outcome: 'failed',
        detail: 'first failure',
        toolCallsExecuted: 4,
        cleanlinessRate: 0.5,
        tokensPerSecond: 50,
        reliability: makeReliabilityStats({ nameRepairs: 4 }),
      }),
      outcome({
        outcome: 'passed',
        detail: 'ok2',
        toolCallsExecuted: 6,
        cleanlinessRate: 0.6,
        tokensPerSecond: 0,
        reliability: makeReliabilityStats({ nameRepairs: 0 }),
      }),
    ]

    const result = aggregateTask('demo', runs)

    assert.equal(result.taskId, 'demo')
    assert.equal(result.reps, 3)
    assert.equal(result.score?.passes, 2)
    // two of three passes satisfy the strict majority
    assert.equal(result.passed, true)
    // preserve the first failing detail
    assert.equal(result.detail, 'first failure')
    // average each numeric metric across the three runs
    assert.equal(result.metrics.toolCallsExecuted, 4)
    assert.equal(result.metrics.tokensPerSecond, 50)
    assert.equal(result.metrics.cleanlinessRate, (1 + 0.5 + 0.6) / 3)
    assert.equal(result.metrics.reliability.nameRepairs, 2)

    const tie = aggregateTask('tie', [
      outcome({ outcome: 'passed', detail: 'a' }),
      outcome({ outcome: 'failed', detail: 'b' }),
    ])
    assert.equal(tie.score?.passes, 1)
    assert.equal(tie.passed, false)

    // one failing rep is enough to fail a one-rep task
    const lost = aggregateTask('lost', [
      outcome({ outcome: 'failed', detail: 'x' }),
    ])
    assert.equal(lost.passed, false)

    // use the first detail when every rep passes
    const won = aggregateTask('won', [
      outcome({ outcome: 'passed', detail: 'firstpass' }),
      outcome({ outcome: 'passed', detail: 'secondpass' }),
    ])
    assert.equal(won.passed, true)
    assert.equal(won.detail, 'firstpass')
  })
})

describe('aggregateModel', () =>
{
  it('computes passRate weighted by reps & means cleanliness/throughput', () =>
  {
    const results: TaskResult[] = [
      taskResult(
        { taskId: 'a', reps: 3, score: passScore(3, 3), passed: true },
        { cleanlinessRate: 1, tokensPerSecond: 120 }
      ),
      taskResult(
        { taskId: 'b', reps: 1, score: passScore(0, 1), passed: false },
        { cleanlinessRate: 0.5, tokensPerSecond: 80 }
      ),
    ]

    const report = aggregateModel('gemma', 'digest', results)

    assert.equal(report.model, 'gemma')
    // weight the pass rate by the number of reps
    assert.equal(report.score?.rate, 0.75)
    assert.equal(report.meanCleanliness, (1 + 0.5) / 2)
    assert.equal(report.meanTokensPerSecond, (120 + 80) / 2)

    const empty = aggregateModel('empty', 'digest', [])
    assert.equal(empty.score, null)
    assert.equal(empty.meanCleanliness, 0)
    assert.equal(empty.meanTokensPerSecond, 0)
  })
})

describe('ungraded runs', () =>
{
  it('a grader that breaks leaves the score instead of counting as a miss', async () =>
  {
    const task: EvalTask = {
      id: 'broken-grader',
      set: 'smoke',
      description: 'grader crash',
      prompt: 'finish',
      async setup()
      {},
      async grade()
      {
        throw new Error('no sandbox')
      },
    }
    const ungraded = await runRep(
      'fake-model',
      task,
      {},
      {
        createAgent: () => ({
          run: async () => ({ status: 'completed' }),
          getMessages: () => [],
          getReliabilityStats: () => makeReliabilityStats(),
          getLastRequestBudget: () => undefined,
          async dispose()
          {},
        }),
      }
    )
    assert.equal(ungraded.outcome, 'ungraded')
    assert.match(ungraded.detail, /no sandbox/)

    const mixed = aggregateTask('mixed', [
      outcome(),
      outcome({ outcome: 'stopped' }),
      ungraded,
    ])
    assert.equal(mixed.score?.passes, 1)
    assert.equal(mixed.score?.scored, 2)
    assert.equal(mixed.ungraded, 1)

    const none = aggregateTask('none', [ungraded])
    assert.equal(none.score, null)
    assert.equal(none.passed, false)

    const model = aggregateModel('fake-model', 'digest', [mixed, none])
    assert.equal(model.score?.scored, 2)
    assert.equal(model.ungraded, 2)
    const text = formatReport({ ...evalReport([model]), complete: false })
    assert.match(text, /INCOMPLETE: 2 of 4 runs/)
  })
})

describe('compare', () =>
{
  const report = (
    model: string,
    overrides: Partial<RunMetadata> = {},
    digest = 'digest',
    contextWindow: number | null = 65536
  ) =>
    evalReport(
      [{ ...aggregateModel(model, digest, [taskResult()]), contextWindow }],
      overrides
    )
  const base = report('a')
  const newer = { coral: { revision: 'b'.repeat(40), diff: 'c'.repeat(64) } }

  it('accepts only a different Coral build by default', () =>
  {
    const builds = { acrossModels: false }
    assert.deepEqual(comparisonProblems(base, report('a', newer), builds), [])

    const mismatches: [EvalReport, RegExp][] = [
      [report('b'), /model list/],
      [report('a', {}, 'other'), /digest/],
      [report('a', {}, 'digest', 8192), /context window differs/],
      [report('a', {}, 'digest', null), /context window is unknown/],
      [report('a', { ollamaVersion: '0.41.0' }), /ollamaVersion/],
      [report('a', { think: false }), /think/],
      [report('a', { sampling: 'model' }), /sampling/],
      [report('a', { taskSet: 'edited' }), /taskSet/],
      [report('a', { hardware: null }), /hardware/],
      [report('a', { think: undefined }), /does not record think/],
      [evalReport([...base.models, ...base.models]), /lists a more than once/],
    ]
    for (const [other, expected] of mismatches)
    {
      assert.match(comparisonProblems(base, other, builds).join(), expected)
      assert.match(comparisonProblems(other, base, builds).join(), expected)
    }
  })

  it('--models accepts another model but not another build or window', () =>
  {
    const models = { acrossModels: true }
    const other = report('b', {}, 'other')
    assert.deepEqual(comparisonProblems(base, other, models), [])
    assert.match(
      comparisonProblems(base, report('b', newer), models).join(),
      /coral/
    )
    assert.match(
      comparisonProblems(base, report('b', {}, 'x', 8192), models).join(),
      /CORAL_NUM_CTX=8192/
    )
  })

  it('refuses a report saved before run metadata existed', async () =>
  {
    const path = join(await tempDir(), 'old.json')
    await writeFile(path, '{"models":[],"host":"fake","reps":1}')
    const result = runEvalCli(['compare', path, path])
    assert.equal(result.code, 1)
    assert.match(result.stderr, /has no run metadata/)
  })
})

describe('per-round diagnostics', () =>
{
  it('retains every usage callback by task and rep in JSON and text reports', async () =>
  {
    const task: EvalTask = {
      id: 'rounds',
      set: 'smoke',
      description: 'round capture',
      prompt: 'inspect',
      async setup()
      {},
      async grade()
      {
        return { passed: true, detail: 'ok' }
      },
    }
    const run = await runRep(
      'fake-model',
      task,
      {},
      {
        createAgent: () => ({
          async run(_prompt, events)
          {
            events.onUsage?.({
              promptTokens: 100,
              completionTokens: 20,
              contextTokens: 110,
              totalPromptTokens: 100,
              totalCompletionTokens: 20,
              totalCachedPromptTokens: 0,
              totalPromptEvalDurationNs: 1000,
              totalEvalDurationNs: 2000,
              promptEvalDurationNs: 1000,
              evalDurationNs: 2000,
              doneReason: 'stop',
            })
            events.onUsage?.({
              promptTokens: 150,
              completionTokens: 30,
              contextTokens: 170,
              totalPromptTokens: 250,
              totalCompletionTokens: 50,
              totalCachedPromptTokens: 0,
              totalPromptEvalDurationNs: 1000,
              totalEvalDurationNs: 2000,
            })
            return { status: 'completed' }
          },
          getMessages: () => [],
          getReliabilityStats: () => makeReliabilityStats(),
          getLastRequestBudget: () => undefined,
          async dispose()
          {},
        }),
      }
    )
    assert.equal(run.promptTokens, 250)
    assert.equal(run.rounds.length, 2)
    assert.deepEqual(
      run.rounds.map((round) => round.promptTokens),
      [100, 150]
    )
    assert.equal(run.rounds[1]!.promptEvalDurationNs, null)
    assert.equal(run.rounds[1]!.doneReason, null)
    const report = evalReport([
      aggregateModel('fake-model', 'digest', [
        aggregateTask('rounds', [run, run]),
      ]),
    ])
    const json = JSON.parse(reportToJson(report))
    assert.deepEqual(json.models[0].results[0].runs[1].rounds, run.rounds)
    const text = formatReport(report)
    assert.match(text, /rep 1 round 1: prompt 100/)
    assert.match(text, /rep 2 round 2: prompt 150/)
    assert.match(text, /prompt time unavailable/)
    assert.match(text, /reason unavailable/)
  })
})
