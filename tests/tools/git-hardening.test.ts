// tests/tools/git-hardening.test.ts
// git tools ignore config-driven commands, report cut output, & refuse unsafe pushes

import { strict as assert } from 'node:assert'
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { appendFile, chmod, mkdir, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { buildGitContextMessage } from '../../src/agent/request/git-context.js'
import {
  gitAddTool,
  gitCommitTool,
  gitDiffTool,
  gitLogTool,
  gitPushTool,
  gitStatusTool,
} from '../../src/tools/git.js'
import { makeTempDirPool } from '../helpers/temp.js'
import { isolateFixtureEnv } from '../helpers/fixture-env.js'
import { HAS_GIT, initTestRepo } from '../helpers/git.js'

const { tempDir, tempDirSync, cleanup } = makeTempDirPool({
  autoCleanup: false,
})

const restoreEnv = isolateFixtureEnv(tempDirSync('coral-git-home-'))
after(async () =>
{
  restoreEnv()
  await cleanup()
})

function toolContext(cwd: string)
{
  return { cwd, ollamaHost: 'http://unused' }
}

// marker script that records it ran, so a test can prove git never invoked it
async function markerScript(dir: string, name: string): Promise<string>
{
  const script = join(dir, `${name}.sh`)
  await writeFile(script, `#!/bin/sh\ntouch "${join(dir, `${name}.ran`)}"\n`)
  await chmod(script, 0o755)
  return script
}

async function committedRepo(prefix: string)
{
  const dir = await tempDir(prefix)
  const run = initTestRepo(dir)
  await writeFile(join(dir, 'a.txt'), 'one\n')
  assert.equal(run('add', '-A').status, 0)
  assert.equal(run('commit', '-m', 'base').status, 0)
  return { dir, run }
}

test(
  'read-side git ignores repo-local fsmonitor, diff.external, & color',
  { skip: !HAS_GIT },
  async () =>
  {
    const { dir, run } = await committedRepo('coral-git-config-')
    run('config', 'core.fsmonitor', await markerScript(dir, 'fsmonitor'))
    run('config', 'diff.external', await markerScript(dir, 'extdiff'))
    run('config', 'color.ui', 'always')
    await writeFile(join(dir, 'a.txt'), 'two\n')

    const context = await buildGitContextMessage(dir)
    const status = await gitStatusTool.execute({}, toolContext(dir))
    const diff = await gitDiffTool.execute({}, toolContext(dir))

    assert.ok(context)
    assert.equal(existsSync(join(dir, 'fsmonitor.ran')), false)
    assert.equal(existsSync(join(dir, 'extdiff.ran')), false)
    assert.match(status.output, /^ M a\.txt$/m)
    assert.match(diff.output, /^\+two$/m)
    assert.equal(`${status.output}${diff.output}`.includes('\u001b['), false)
  }
)

test(
  'read-side git runs no config-defined hook or filter driver',
  { skip: !HAS_GIT },
  async () =>
  {
    const { dir, run } = await committedRepo('coral-git-cfg-hook-')
    await writeFile(join(dir, '.gitattributes'), '* filter=marker\n')
    run('config', 'hook.marker.command', await markerScript(dir, 'hook'))
    run('config', 'hook.marker.event', 'post-index-change')
    run('config', 'filter.marker.clean', await markerScript(dir, 'clean'))
    run('config', 'filter.marker.required', 'true')
    await writeFile(join(dir, 'a.txt'), 'two\n')

    const context = await buildGitContextMessage(dir)
    const status = await gitStatusTool.execute({}, toolContext(dir))
    const diff = await gitDiffTool.execute({}, toolContext(dir))
    const stat = await gitDiffTool.execute({ stat: true }, toolContext(dir))

    assert.ok(context)
    assert.equal(existsSync(join(dir, 'hook.ran')), false)
    assert.equal(existsSync(join(dir, 'clean.ran')), false)
    assert.match(status.output, /^ M a\.txt$/m)
    assert.match(diff.output, /^\+two$/m)
    assert.match(stat.output, /a\.txt/)
  }
)

test(
  'read-side git fails cleanly on a hook or filter config too large to override',
  { skip: !HAS_GIT },
  async () =>
  {
    const { dir } = await committedRepo('coral-git-cfg-many-')
    const config = join(dir, '.git', 'config')
    const hook = await markerScript(dir, 'hook')
    const hooks = Array.from(
      { length: 2000 },
      (_, index) =>
        `[hook "h${index}"]\n\tcommand = ${hook}\n\tevent = post-index-change\n`
    )
    await appendFile(config, hooks.join(''))
    await writeFile(join(dir, 'a.txt'), 'two\n')

    // many hook names on one event need a single event-level override
    const hooked = await gitStatusTool.execute({}, toolContext(dir))
    assert.equal(hooked.error, undefined)
    assert.match(hooked.output, /^ M a\.txt$/m)

    const clean = await markerScript(dir, 'clean')
    await writeFile(join(dir, '.gitattributes'), '* filter=f0\n')
    const filters = Array.from(
      { length: 3000 },
      (_, index) => `[filter "f${index}"]\n\tclean = ${clean}\n`
    )
    await appendFile(config, filters.join(''))
    await writeFile(join(dir, 'a.txt'), 'three\n')

    const status = await gitStatusTool.execute({}, toolContext(dir))
    const context = await buildGitContextMessage(dir)

    assert.match(status.error ?? '', /too many hook or filter entries/)
    assert.equal(context, null)
    assert.equal(existsSync(join(dir, 'hook.ran')), false)
    assert.equal(existsSync(join(dir, 'clean.ran')), false)
  }
)

test(
  'an approved git_commit still runs repository hooks',
  { skip: !HAS_GIT },
  async () =>
  {
    const { dir, run } = await committedRepo('coral-git-hook-')
    const hook = join(dir, '.git', 'hooks', 'pre-commit')
    await writeFile(hook, `#!/bin/sh\ntouch "${join(dir, 'hook.ran')}"\n`)
    await chmod(hook, 0o755)
    run('config', 'hook.marker.command', await markerScript(dir, 'cfghook'))
    run('config', 'hook.marker.event', 'pre-commit')
    await writeFile(join(dir, 'a.txt'), 'two\n')
    assert.equal(run('add', '-A').status, 0)

    const result = await gitCommitTool.execute(
      { message: 'hooked' },
      toolContext(dir)
    )

    assert.equal(result.error, undefined)
    assert.equal(existsSync(join(dir, 'hook.ran')), true)
    assert.equal(existsSync(join(dir, 'cfghook.ran')), true)
  }
)

test(
  'git_diff over the output buffer reports truncation, not a partial diff',
  { skip: !HAS_GIT },
  async () =>
  {
    const { dir } = await committedRepo('coral-git-bigdiff-')
    const lines = Array.from(
      { length: 40_000 },
      (_, index) => `line ${index} ${'y'.repeat(40)}`
    )
    await writeFile(join(dir, 'a.txt'), `${lines.join('\n')}\n`)

    const diff = await gitDiffTool.execute({}, toolContext(dir))

    assert.equal(diff.output, '')
    assert.match(diff.error ?? '', /exceeded \d+ bytes and was cut off/)
  }
)

test(
  'git_push refuses refspecs & unconfigured remotes but pushes a plain branch',
  { skip: !HAS_GIT },
  async () =>
  {
    const bare = await tempDir('coral-git-bare-')
    assert.equal(spawnSync('git', ['init', '--bare', bare]).status, 0)
    const { dir, run } = await committedRepo('coral-git-push-')
    assert.equal(run('switch', '-c', 'feat/x').status, 0)
    assert.equal(run('remote', 'add', 'origin', bare).status, 0)

    for (const branch of [':main', '+main', 'HEAD:main'])
    {
      const result = await gitPushTool.execute(
        { remote: 'origin', branch },
        toolContext(dir)
      )
      assert.match(result.error ?? '', /Invalid branch/, branch)
    }
    const pathRemote = await gitPushTool.execute(
      { remote: bare, branch: 'feat/x' },
      toolContext(dir)
    )
    assert.match(pathRemote.error ?? '', /Unknown remote/)
    const before = spawnSync('git', ['-C', bare, 'branch', '--list'], {
      encoding: 'utf-8',
    })
    assert.equal(before.stdout.trim(), '')

    const pushed = await gitPushTool.execute(
      { remote: 'origin', branch: 'feat/x', setUpstream: true },
      toolContext(dir)
    )
    const upstream = run('rev-parse', '--abbrev-ref', '@{u}')

    assert.equal(pushed.error, undefined)
    assert.equal(upstream.stdout.trim(), 'origin/feat/x')
  }
)

test('git_push refuses a mirror remote', { skip: !HAS_GIT }, async () =>
{
  const bare = await tempDir('coral-git-mirror-')
  assert.equal(spawnSync('git', ['init', '--bare', bare]).status, 0)
  const { dir, run } = await committedRepo('coral-git-mirror-push-')
  assert.equal(run('remote', 'add', 'origin', bare).status, 0)
  assert.equal(run('config', 'remote.origin.mirror', 'true').status, 0)

  const named = await gitPushTool.execute(
    { remote: 'origin' },
    toolContext(dir)
  )
  const implicit = await gitPushTool.execute({}, toolContext(dir))
  const refs = spawnSync('git', ['-C', bare, 'for-each-ref'], {
    encoding: 'utf-8',
  })

  assert.match(named.error ?? '', /mirror remote/)
  assert.match(implicit.error ?? '', /mirror remote/)
  assert.equal(refs.stdout.trim(), '')
})

test(
  'git_push refuses a remote whose configured refspec forces',
  { skip: !HAS_GIT },
  async () =>
  {
    const bare = await tempDir('coral-git-force-')
    assert.equal(spawnSync('git', ['init', '--bare', bare]).status, 0)
    const { dir, run } = await committedRepo('coral-git-force-push-')
    const remoteTip = () =>
      spawnSync('git', ['-C', bare, 'for-each-ref'], { encoding: 'utf-8' })
        .stdout
    assert.equal(run('branch', '-M', 'main').status, 0)
    assert.equal(run('remote', 'add', 'origin', bare).status, 0)
    assert.equal(run('push', 'origin', 'main').status, 0)
    run('config', 'remote.origin.push', '+HEAD:refs/heads/main')
    assert.equal(run('commit', '--amend', '-m', 'rewritten').status, 0)
    const published = remoteTip()
    assert.match(published, /refs\/heads\/main/)

    // plain git would rewrite the remote branch here
    const plain = run('push', '--dry-run', '--porcelain', 'origin')
    assert.match(plain.stdout, /^\+.*forced update/m)

    for (const args of [{}, { remote: 'origin' }])
    {
      const result = await gitPushTool.execute(args, toolContext(dir))
      assert.match(result.error ?? '', /refspec forces or deletes: origin/)
      assert.equal(remoteTip(), published)
    }
  }
)

// a repo whose root & nested workspace hold a file of the same name, each
// committed on its own & then edited
async function nestedWorkspace()
{
  const { dir, run } = await committedRepo('coral-git-nested-')
  const cwd = join(dir, 'ws')
  await mkdir(cwd)
  await writeFile(join(cwd, 'a.txt'), 'one\n')
  assert.equal(run('add', '-A').status, 0)
  assert.equal(run('commit', '-m', 'nested').status, 0)
  await writeFile(join(dir, 'a.txt'), 'root edit\n')
  await writeFile(join(cwd, 'a.txt'), 'nested edit\n')
  const staged = () =>
    run('diff', '--cached', '--name-only').stdout.split('\n').filter(Boolean)
  return { dir, cwd, staged }
}

test(
  'git_diff, git_log & git_add refuse paths that leave a nested workspace',
  { skip: !HAS_GIT },
  async () =>
  {
    const { dir, cwd, staged } = await nestedWorkspace()
    await symlink(dir, join(cwd, 'up'), 'dir')

    const refused: [string, RegExp][] = [
      [':(top)a.txt', /Pathspec magic/],
      [':/', /Pathspec magic/],
      ['../a.txt', /outside workspace requires approval/],
      ['up/a.txt', /through symlink/],
    ]
    for (const [path, reason] of refused)
    {
      const results = [
        await gitDiffTool.execute({ path }, toolContext(cwd)),
        await gitLogTool.execute({ path }, toolContext(cwd)),
        await gitAddTool.execute({ paths: ['a.txt', path] }, toolContext(cwd)),
      ]
      for (const result of results)
      {
        assert.match(result.error ?? '', reason, path)
        assert.equal(result.output, '')
      }
    }
    // one refused path keeps the whole add from running
    assert.deepEqual(staged(), [])
  }
)

test(
  'git paths are read from a nested workspace & git_add takes names literally',
  { skip: !HAS_GIT },
  async () =>
  {
    const { cwd, staged } = await nestedWorkspace()

    for (const args of [{}, { path: 'a.txt' }])
    {
      const diff = await gitDiffTool.execute(args, toolContext(cwd))
      assert.match(diff.output, /^\+nested edit$/m)
      assert.doesNotMatch(diff.output, /root edit/)
    }
    const log = await gitLogTool.execute({ path: 'a.txt' }, toolContext(cwd))
    assert.match(log.output, /^\w+ nested$/)

    // as a pattern this name would also match a.txt
    await writeFile(join(cwd, '[ab].txt'), 'literal\n')
    const literal = await gitAddTool.execute(
      { paths: ['[ab].txt'] },
      toolContext(cwd)
    )
    assert.equal(literal.error, undefined)
    assert.deepEqual(staged(), ['ws/[ab].txt'])

    const all = await gitAddTool.execute({ all: true }, toolContext(cwd))
    assert.equal(all.error, undefined)
    assert.deepEqual(staged(), ['ws/[ab].txt', 'ws/a.txt'])
  }
)
