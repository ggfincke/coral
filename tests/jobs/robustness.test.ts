// tests/jobs/robustness.test.ts
// keep unstorable requests and commands from wedging the task queue or worker

import assert from 'node:assert/strict'
import { ChildProcess, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import {
  chmod,
  mkdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { join } from 'node:path'
import { after, test } from 'node:test'
import type { AgentInferenceClient } from '../../src/agent/inference-client.js'
import type { ToolPermissions } from '../../src/config/permissions.js'
import { sendJobRequest } from '../../src/jobs/client.js'
import {
  ensureJobWorktree,
  getJobDiff,
  resolveJobRepository,
} from '../../src/jobs/git.js'
import { createJobPlan } from '../../src/jobs/plan.js'
import { jobRuntimePaths } from '../../src/jobs/runtime.js'
import {
  jobSpecDigest,
  readJob,
  readJobEvents,
  writeJob,
} from '../../src/jobs/store.js'
import {
  readSupervisorOwner,
  runJobSupervisor,
} from '../../src/jobs/supervisor.js'
import type { JobRecord } from '../../src/jobs/types.js'
import { executeJob } from '../../src/jobs/worker.js'
import { renderUnifiedDiff } from '../../src/tui/transcript/diff.js'
import type { ChatRequest } from '../../src/types/inference.js'
import { sanitizeUntrustedText } from '../../src/utils/untrusted-text.js'
import { makeFakeAgent, type FakeChunk } from '../helpers/agent-harness.js'
import { isolateFixtureEnv } from '../helpers/fixture-env.js'
import { HAS_GIT, initTestRepo } from '../helpers/git.js'
import { makeTempDirPool } from '../helpers/temp.js'

const pool = makeTempDirPool({ autoCleanup: false })
const restoreHome = isolateFixtureEnv(pool.tempDirSync('coral-job-home-'))
after(async () =>
{
  restoreHome()
  await pool.cleanup()
})

// an approved record whose worktree is a plain temp dir; worker tests stub git
async function approvedJob(
  status: JobRecord['status']
): Promise<{ dir: string; job: JobRecord }>
{
  const dir = await pool.tempDir('coral-job-robustness-')
  process.env.CORAL_HOME = join(dir, 'home')
  const now = new Date().toISOString()
  const spec: JobRecord['spec'] = {
    objective: 'Write a file',
    model: 'fake-model',
    host: 'http://localhost:11434',
    repository: {
      source: join(dir, 'missing'),
      commonDir: join(dir, 'missing', '.git'),
      commit: 'a'.repeat(40),
    },
    plan: 'Write it.',
    setup: [],
    checks: [],
    activeTimeLimitMs: 60_000,
    maxRepairs: 0,
  }
  const job: JobRecord = {
    version: 1,
    id: randomBytes(4).toString('hex'),
    createdAt: now,
    updatedAt: now,
    status,
    ...(status === 'running' ? { activeSince: now } : {}),
    consumedMs: 0,
    repairs: 0,
    commandResults: [],
    spec,
    approval: { digest: jobSpecDigest(spec), hostShell: true, approvedAt: now },
  }
  writeJob(job)
  return { dir, job }
}

function bashTurns(args: Record<string, unknown>): FakeChunk[][]
{
  return [
    [
      {
        message: {
          role: 'assistant',
          content: '',
          tool_calls: [{ function: { name: 'bash', arguments: args } }],
        },
        done: true,
      },
    ],
    [{ message: { role: 'assistant', content: 'done' }, done: true }],
  ]
}

function runWorker(
  dir: string,
  job: JobRecord,
  script:
    FakeChunk[][] | ((request?: ChatRequest) => AsyncGenerator<FakeChunk>),
  runJobCommand?: NonNullable<Parameters<typeof executeJob>[1]>['runJobCommand']
): Promise<JobRecord>
{
  return executeJob(job.id, {
    createAgent: (_record, options) =>
      makeFakeAgent(dir, script, {
        ...options,
        inferenceClient: {
          async showModel()
          {
            return { contextLength: 131_072, architecture: 'gemma' }
          },
        },
      }).agent,
    async ensureJobWorktree(record)
    {
      return {
        ...record,
        worktree: { path: dir, branch: `coral/job-${record.id}` },
      }
    },
    async assertJobWorktree()
    {},
    ...(runJobCommand ? { runJobCommand } : {}),
  })
}

test('resume instructions the record cannot store fail without stopping the supervisor', async () =>
{
  const { job } = await approvedJob('interrupted')
  const controller = new AbortController()
  const supervisor = runJobSupervisor(controller.signal)
  try
  {
    while (!readSupervisorOwner())
      await new Promise((resolve) => setTimeout(resolve, 25))
    let ping
    do ping = await sendJobRequest({ action: 'ping' }).catch(() => undefined)
    while (!ping?.ok)
    const response = await sendJobRequest({
      action: 'resume',
      id: job.id,
      instructions: 'fix the h\0e\0ader',
      environment: {},
    })
    assert.equal(response.ok, false)
    assert.match(response.error ?? '', /Invalid continuation instructions/)
    // a fail-closed supervisor would refuse this and exit within a second
    await new Promise((resolve) => setTimeout(resolve, 1200))
    assert.deepEqual(await sendJobRequest({ action: 'ping' }), { ok: true })
    assert.equal(readJob(job.id).status, 'interrupted')
    assert.deepEqual(readJobEvents(job.id), [])
  }
  finally
  {
    controller.abort()
    await supervisor
    await rm(jobRuntimePaths().directory, { recursive: true, force: true })
  }
})

test('a bash command the record cannot hold is a tool error, not a worker failure', async () =>
{
  for (const command of [
    `cat > big.txt <<'EOF'\n${'x'.repeat(17_000)}\nEOF`,
    '   ',
  ])
  {
    const { dir, job } = await approvedJob('running')
    let commandsRun = 0
    const settled = await runWorker(
      dir,
      job,
      bashTurns({ command }),
      async () =>
      {
        commandsRun++
        return { ok: true, output: '' }
      }
    )
    assert.equal(settled.status, 'ready_for_review')
    assert.equal(commandsRun, 0)
    const stored = readJob(job.id)
    assert.equal(stored.status, 'ready_for_review')
    assert.equal(stored.unsettledShells, undefined)
    const result = readJobEvents(job.id).find(
      (event) => event.type === 'tool_result'
    )
    assert.match(result?.text ?? '', /16384|nonempty command/)
  }
})

test('a bash timeout of zero runs the command under the default deadline', async () =>
{
  const { dir, job } = await approvedJob('running')
  const settled = await runWorker(
    dir,
    job,
    bashTurns({ command: 'sleep 0.2; echo finished', timeout: 0 })
  )
  assert.equal(settled.status, 'ready_for_review')
  const result = readJobEvents(job.id).find(
    (event) => event.type === 'shell_result'
  )
  const parsed = JSON.parse(result!.text) as { ok: boolean; output: string }
  assert.equal(parsed.ok, true)
  assert.match(parsed.output, /finished/)
})

test('task Agents load the standing AGENTS_HOME instructions', async () =>
{
  const { dir, job } = await approvedJob('running')
  const agentsHome = join(dir, 'agents')
  await mkdir(agentsHome)
  await writeFile(join(agentsHome, 'AGENTS.md'), 'Always use pnpm here.\n')
  process.env.AGENTS_HOME = agentsHome
  let system = ''
  await runWorker(dir, job, async function* (request)
  {
    system ||= String(request?.messages[0]?.content ?? '')
    yield { message: { role: 'assistant', content: 'done' }, done: true }
  })
  assert.match(system, /Always use pnpm here\./)
})

test('planning rejects an objective with a NUL byte before any model call', async () =>
{
  const root = await pool.tempDir('coral-job-plan-')
  process.env.CORAL_HOME = join(root, 'home')
  const git = initTestRepo(root)
  await writeFile(join(root, 'source.txt'), 'before\n')
  git('add', 'source.txt')
  assert.equal(git('commit', '-m', 'initial').status, 0)
  let modelCalls = 0
  await assert.rejects(
    createJobPlan(
      {
        cwd: root,
        objective: 'fix the h\0e\0ader',
        model: 'fake-model',
        host: 'http://localhost:11434',
      },
      {
        client: {
          // eslint-disable-next-line require-yield
          async *chatStream()
          {
            modelCalls++
            throw new Error('planning reached the model')
          },
        } as never,
      }
    ),
    /field objective/
  )
  assert.equal(modelCalls, 0)
})

interface ChildProcessSpawnOptions
{
  file?: string
  args?: string[]
  detached?: boolean
  envPairs?: string[]
}

interface ChildProcessInternal
{
  spawn(options: ChildProcessSpawnOptions): unknown
}

const DONE_TURN: FakeChunk[] = [
  { message: { role: 'assistant', content: 'done' }, done: true },
]

function toolTurn(name: string, args: Record<string, unknown>): FakeChunk[]
{
  return [
    {
      message: {
        role: 'assistant',
        content: '',
        tool_calls: [{ function: { name, arguments: args } }],
      },
      done: true,
    },
  ]
}

function jobToolResults(id: string)
{
  return readJobEvents(id)
    .filter((event) => event.type === 'tool_result')
    .map((event) => JSON.parse(event.text) as { name: string; error?: string })
}

// private parent directory holding both CORAL_HOME and an isolated git repo so
// outside-workspace paths and markers stay inside this test's temp tree
async function repoFixture(prefix: string): Promise<{
  parent: string
  repo: string
  git: ReturnType<typeof initTestRepo>
}>
{
  const parent = await pool.tempDir(prefix)
  const repo = join(parent, 'repo')
  await mkdir(repo)
  process.env.CORAL_HOME = join(parent, 'home')
  process.env.AGENTS_HOME = join(parent, 'agents')
  const git = initTestRepo(repo)
  await writeFile(join(repo, 'source.txt'), 'before\n')
  await writeFile(join(repo, 'gone.txt'), 'gone\n')
  await mkdir(join(repo, 'pkg'))
  await writeFile(join(repo, 'pkg', 'b.txt'), 'b\n')
  git('add', '-A')
  assert.equal(git('commit', '-m', 'initial').status, 0)
  return { parent, repo, git }
}

async function createRepoJob(
  repo: string,
  status: JobRecord['status'],
  options: { folder?: string; ref?: string; setup?: string[] } = {}
): Promise<JobRecord>
{
  const repository = await resolveJobRepository(repo, options.ref ?? 'HEAD')
  if (options.folder) repository.folder = options.folder
  const now = new Date().toISOString()
  const spec: JobRecord['spec'] = {
    objective: 'Update the source',
    model: 'fake-model',
    host: 'http://127.0.0.1:1',
    repository,
    plan: 'Update the source.',
    setup: options.setup ?? [],
    checks: [],
    activeTimeLimitMs: 60_000,
    maxRepairs: 0,
  }
  const job: JobRecord = {
    version: 1,
    id: randomBytes(4).toString('hex'),
    createdAt: now,
    updatedAt: now,
    status,
    ...(status === 'running' ? { activeSince: now } : {}),
    ...(status === 'queued' ? { queuedAt: now, queueOrder: 1 } : {}),
    consumedMs: 0,
    repairs: 0,
    commandResults: [],
    spec,
    approval: { digest: jobSpecDigest(spec), hostShell: true, approvedAt: now },
  }
  writeJob(job)
  return job
}

// block detached worker launches at the ChildProcess spawn boundary while
// letting supervisor identity probes (/bin/ps) pass through
async function withNoWorkerSpawnGuard<T>(
  run: (blockedSpawns: string[]) => Promise<T>
): Promise<T>
{
  const proto = ChildProcess.prototype as unknown as ChildProcessInternal
  assert.equal(typeof proto.spawn, 'function')
  const originalSpawn = proto.spawn
  const blockedSpawns: string[] = []
  proto.spawn = function guardedSpawn(options: ChildProcessSpawnOptions)
  {
    const args = options.args ?? []
    const isWorkerLaunch =
      options.detached === true ||
      args.includes('_worker') ||
      Boolean(
        options.envPairs?.some((entry) =>
          entry.startsWith('CORAL_JOB_PROCESS_TOKEN=')
        )
      )
    if (isWorkerLaunch)
    {
      blockedSpawns.push(`${options.file ?? ''} ${args.join(' ')}`.trim())
      throw new Error('Blocked unexpected detached worker spawn')
    }
    return originalSpawn.call(this, options)
  }
  try
  {
    return await run(blockedSpawns)
  }
  finally
  {
    proto.spawn = originalSpawn
  }
}

test(
  'worker enforces the union of always_deny rules across worktree, source, and subfolder configs',
  { skip: !HAS_GIT },
  async () =>
  {
    const { repo, git } = await repoFixture('coral-job-policy-')
    await mkdir(join(repo, 'packages', 'api'), { recursive: true })
    await writeFile(
      join(repo, 'packages', 'api', 'index.ts'),
      'export const v = 1\n'
    )
    // committed configs land in the worktree; overwritten source configs stay
    // local so all four union folders deny distinct tools
    await writeFile(
      join(repo, '.coral.json'),
      JSON.stringify({ permissions: { edit_file: 'always_deny' } })
    )
    await writeFile(
      join(repo, 'packages', 'api', '.coral.json'),
      JSON.stringify({ permissions: { glob: 'always_deny' } })
    )
    git('add', '-A')
    assert.equal(git('commit', '-m', 'add committed policies').status, 0)
    await writeFile(
      join(repo, '.coral.json'),
      JSON.stringify({ permissions: { bash: 'always_deny' } })
    )
    await writeFile(
      join(repo, 'packages', 'api', '.coral.json'),
      JSON.stringify({ permissions: { grep: 'always_deny' } })
    )

    const job = await createRepoJob(repo, 'running', {
      folder: 'packages/api',
      ref: 'HEAD',
    })
    let capturedPermissions: ToolPermissions | undefined
    let commandsRun = 0
    const settled = await executeJob(job.id, {
      createAgent(record, options)
      {
        capturedPermissions = options.permissions
        return makeFakeAgent(
          record.worktree!.path,
          [
            toolTurn('bash', { command: 'echo should-not-run' }),
            toolTurn('edit_file', {
              path: 'source.txt',
              old_string: 'before',
              new_string: 'after',
            }),
            toolTurn('glob', { pattern: '*.ts' }),
            toolTurn('grep', { pattern: 'export' }),
            toolTurn('write_file', { path: 'allowed.txt', content: 'ok\n' }),
            DONE_TURN,
          ],
          {
            ...options,
            inferenceClient: {
              async showModel()
              {
                return { contextLength: 131_072, architecture: 'gemma' }
              },
            },
          }
        ).agent
      },
      async runJobCommand()
      {
        commandsRun++
        return { ok: true, output: '' }
      },
    })

    assert.equal(settled.status, 'ready_for_review')
    assert.equal(capturedPermissions?.bash, 'always_deny')
    assert.equal(capturedPermissions?.edit_file, 'always_deny')
    assert.equal(capturedPermissions?.glob, 'always_deny')
    assert.equal(capturedPermissions?.grep, 'always_deny')
    assert.equal(capturedPermissions?.write_file, 'always_allow')
    assert.equal(commandsRun, 0)
    assert.equal(
      await readFile(join(settled.worktree!.path, 'source.txt'), 'utf8'),
      'before\n'
    )
    assert.equal(
      await readFile(join(settled.worktree!.path, 'allowed.txt'), 'utf8'),
      'ok\n'
    )
    const toolResults = jobToolResults(job.id)
    for (const deniedTool of ['bash', 'edit_file', 'glob', 'grep'])
    {
      const result = toolResults.find((entry) => entry.name === deniedTool)
      assert.match(
        result?.error ?? '',
        /denied by permission policy/,
        deniedTool
      )
    }
  }
)

test(
  'worker declines outside-workspace and protected-path writes while allowing worktree writes',
  { skip: !HAS_GIT },
  async () =>
  {
    const { parent, repo } = await repoFixture('coral-job-boundary-')
    const job = await createRepoJob(repo, 'running')
    const outsideAbsolute = join(parent, 'outside-abs.txt')
    const settled = await executeJob(job.id, {
      createAgent(record, options)
      {
        return makeFakeAgent(
          record.worktree!.path,
          [
            toolTurn('write_file', { path: outsideAbsolute, content: 'x\n' }),
            toolTurn('write_file', {
              path: '../outside-rel.txt',
              content: 'x\n',
            }),
            toolTurn('write_file', {
              path: '.coral.json',
              content: '{"permissions":{}}\n',
            }),
            toolTurn('write_file', {
              path: '.git/hooks/pre-commit',
              content: '#!/bin/sh\n',
            }),
            toolTurn('write_file', { path: '.git', content: 'corrupt\n' }),
            toolTurn('write_file', { path: 'in.txt', content: 'safe\n' }),
            DONE_TURN,
          ],
          {
            ...options,
            inferenceClient: {
              async showModel()
              {
                return { contextLength: 131_072, architecture: 'gemma' }
              },
            },
          }
        ).agent
      },
    })

    const worktree = settled.worktree!.path
    assert.equal(settled.status, 'ready_for_review')
    assert.equal(await readFile(join(worktree, 'in.txt'), 'utf8'), 'safe\n')
    assert.equal(existsSync(outsideAbsolute), false)
    assert.equal(existsSync(join(worktree, '..', 'outside-rel.txt')), false)
    assert.equal(existsSync(join(worktree, '.coral.json')), false)
    assert.equal(
      existsSync(join(worktree, '.git', 'hooks', 'pre-commit')),
      false
    )
    assert.match(await readFile(join(worktree, '.git'), 'utf8'), /^gitdir: /)

    const writeResults = jobToolResults(job.id).filter(
      (entry) => entry.name === 'write_file'
    )
    assert.equal(writeResults.length, 6)
    for (const refused of writeResults.slice(0, 5))
    {
      assert.match(refused.error ?? '', /requires approval.*non-interactive/i)
    }
    assert.equal(writeResults[5]?.error, undefined)
  }
)

test(
  'getJobDiff renders staged, unstaged, deleted, untracked, escaped, and moved-HEAD changes',
  { skip: !HAS_GIT },
  async () =>
  {
    const { repo } = await repoFixture('coral-job-diff-')
    const record = await ensureJobWorktree(await createRepoJob(repo, 'running'))
    const tree = record.worktree!.path
    const treeGit = (...args: string[]) =>
      spawnSync('git', ['-C', tree, ...args], { encoding: 'utf8' })

    await writeFile(join(tree, 'pkg', 'b.txt'), 'staged-row\n')
    assert.equal(treeGit('add', 'pkg/b.txt').status, 0)
    await writeFile(join(tree, 'source.txt'), 'working-row\n')
    await rm(join(tree, 'gone.txt'))
    await writeFile(
      join(tree, 'new.txt'),
      'untracked-row\n\x1b]0;osc-title\nhidden-payload\n\x07\n--- fake-header\n'
    )
    await symlink('source.txt', join(tree, 'link'))
    await writeFile(join(tree, 'blob.bin'), Buffer.from([0, 1, 2]))
    await writeFile(join(tree, 'large.txt'), 'a'.repeat(65 * 1024))

    const checkUnreadable = process.getuid?.() !== 0
    const lockedPath = join(tree, 'locked.txt')
    if (checkUnreadable)
    {
      await writeFile(lockedPath, 'unreadable\n')
      await chmod(lockedPath, 0o000)
    }
    try
    {
      const initialDiff = await getJobDiff(record)
      assert.doesNotMatch(initialDiff, /Note: HEAD moved/)
      for (const expected of [
        'Staged changes\n',
        '+staged-row',
        'Unstaged changes\n',
        '+working-row',
        '-gone',
        'Untracked files\n',
        '@@ -0,0 +1,5 @@\n+untracked-row\n',
        '+\\x1b]0;osc-title\n+hidden-payload\n+\\x07\n',
        '+--- fake-header\n',
        '[symbolic link -> source.txt]',
        '[binary file]',
        '[file content omitted: 66560 bytes]',
        ...(checkUnreadable ? ['[unreadable file:'] : []),
      ])
      {
        assert.ok(initialDiff.includes(expected), `missing: ${expected}`)
      }
      assert.equal(initialDiff.includes('\x1b'), false)
      assert.equal(initialDiff.includes('\x07'), false)

      assert.equal(treeGit('commit', '-m', 'task commit').status, 0)
      const movedHead = treeGit('rev-parse', 'HEAD').stdout.trim()
      assert.notEqual(movedHead, record.spec.repository.commit)

      const movedDiff = await getJobDiff(record)
      for (const expected of [
        `Note: HEAD moved from approved commit ${record.spec.repository.commit} to ${movedHead}; showing changes since the approved commit.`,
        'Committed and staged changes\n',
        '+staged-row',
        '+working-row',
        '-gone',
        '+untracked-row',
        '+hidden-payload',
        '+--- fake-header',
        '[symbolic link -> source.txt]',
      ])
      {
        assert.ok(
          movedDiff.includes(expected),
          `moved diff missing: ${expected}`
        )
      }
      assert.equal(movedDiff.includes('\x1b'), false)
      assert.equal(movedDiff.includes('\x07'), false)

      const rendered = sanitizeUntrustedText(
        renderUnifiedDiff(movedDiff, 100).join('\n')
      )
      for (const visible of [
        'Note: HEAD moved',
        'Committed and staged changes',
        'staged-row',
        'working-row',
        'gone',
        'untracked-row',
        'hidden-payload',
        '--- fake-header',
        '[symbolic link -> source.txt]',
      ])
      {
        assert.ok(rendered.includes(visible), `rendered missing: ${visible}`)
      }
      assert.match(rendered, /\+\s*--- fake-header/)
    }
    finally
    {
      if (checkUnreadable) await chmod(lockedPath, 0o600).catch(() =>
      {})
    }
  }
)

test(
  'supervisor parks a queued task whose shell environment is lost without spawning a worker',
  { skip: !HAS_GIT, timeout: 30_000 },
  async () =>
  {
    const { parent, repo } = await repoFixture('coral-job-lost-env-')
    const marker = join(parent, 'setup-ran')
    const record = await createRepoJob(repo, 'queued', {
      setup: [`touch '${marker}'`],
    })

    await withNoWorkerSpawnGuard(async (blockedSpawns) =>
    {
      const stop = new AbortController()
      const supervisor = runJobSupervisor(stop.signal)
      try
      {
        const deadline = Date.now() + 10_000
        while (
          readJob(record.id).status === 'queued' &&
          blockedSpawns.length === 0 &&
          Date.now() < deadline
        )
        {
          await new Promise((resolve) => setTimeout(resolve, 25))
        }
      }
      finally
      {
        stop.abort()
        await supervisor
        await rm(jobRuntimePaths().directory, { recursive: true, force: true })
      }
      assert.deepEqual(blockedSpawns, [])
      assert.equal(existsSync(marker), false)
      const settled = readJob(record.id)
      assert.equal(settled.status, 'needs_input')
      assert.match(settled.error ?? '', /environment of the shell/)
      assert.ok(
        readJobEvents(record.id).some((event) => event.type === 'needs_input')
      )
    })
  }
)

test(
  'planning refuses a dirty checkout without an explicit ref and binds the requested commit with one',
  { skip: !HAS_GIT },
  async () =>
  {
    const { repo, git } = await repoFixture('coral-job-dirty-')
    const firstCommit = git('rev-parse', 'HEAD').stdout.trim()
    await writeFile(join(repo, 'source.txt'), 'second\n')
    git('add', 'source.txt')
    assert.equal(git('commit', '-m', 'second').status, 0)
    const headCommit = git('rev-parse', 'HEAD').stdout.trim()

    await writeFile(join(repo, 'source.txt'), 'dirty\n')
    await writeFile(join(repo, 'untracked.txt'), 'local scratch\n')

    const requests: ChatRequest[] = []
    let showCalls = 0
    const client: AgentInferenceClient = {
      startKeepAlive()
      {},
      async showModel()
      {
        showCalls++
        return { contextLength: 32_768, architecture: 'gemma' }
      },
      async listModels()
      {
        return []
      },
      async *chatStream(request)
      {
        requests.push(request)
        yield {
          message: {
            role: 'assistant',
            content: JSON.stringify({
              plan: 'Update source.',
              setup: [],
              checks: [],
            }),
          },
          done: true,
        }
      },
    }

    await assert.rejects(
      createJobPlan(
        {
          cwd: repo,
          objective: 'Update source',
          model: 'fake-model',
          host: 'http://127.0.0.1:1',
        },
        { client }
      ),
      /uncommitted or untracked/
    )
    assert.equal(requests.length, 0)
    assert.equal(showCalls, 0)

    // untracked files alone must also fail closed without an explicit ref
    await writeFile(join(repo, 'source.txt'), 'second\n')
    await assert.rejects(resolveJobRepository(repo), /uncommitted or untracked/)

    const draft = await createJobPlan(
      {
        cwd: repo,
        ref: 'HEAD',
        objective: 'Update source',
        model: 'fake-model',
        host: 'http://127.0.0.1:1',
      },
      { client }
    )
    assert.equal(draft.status, 'draft')
    assert.equal(draft.spec.repository.commit, headCommit)
    assert.equal(requests.length, 1)
    const prompt = String(requests[0]?.messages[1]?.content ?? '')
    assert.match(prompt, /source\.txt/)
    assert.doesNotMatch(prompt, /untracked\.txt/)

    const earlier = await resolveJobRepository(repo, firstCommit)
    assert.equal(earlier.commit, firstCommit)
  }
)
