// tests/scripts/eval/tasks.ts
// define the smoke tasks' fixtures, prompts, & graders, & list every task

import { randomUUID } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { initTestRepo } from '../../helpers/git.js'
import type { EvalTask, GradeContext, GradeResult } from './types.js'
import {
  LONG_CONTEXT_TEST_FILES,
  seedLongContextProject,
} from './long-context-fixture.js'
import {
  answerContains,
  readFileSafe,
  readJson,
  runLockedTests,
  treeContains,
  treeFreeOf,
} from './grade.js'
import { describeExit, runSandboxed } from './check-runner.js'
import { HARD_TASKS } from './hard-tasks.js'

// expected fizzbuzz output for 1..15, one token per line
const FIZZBUZZ_EXPECTED = [
  '1',
  '2',
  'Fizz',
  '4',
  'Buzz',
  'Fizz',
  '7',
  '8',
  'Fizz',
  'Buzz',
  '11',
  'Fizz',
  '13',
  '14',
  'FizzBuzz',
]

// read the top-level test names out of a locked node:test fixture; throw when
// a test call has another shape so it can't drop out of the name check
function lockedTestNames(...sources: string[]): string[]
{
  return sources.flatMap((source) =>
  {
    const names = [...source.matchAll(/^test\('([^'\\]+)'/gm)].map(
      (match) => match[1]!
    )
    if (names.length !== (source.match(/\b(?:test|it)\(/g) ?? []).length)
    {
      throw new Error('locked fixture has a test name lockedTestNames missed')
    }
    return names
  })
}

// narrow an unknown record's string field w/o trusting its shape
function stringField(value: unknown, key: string): string | null
{
  if (typeof value !== 'object' || value === null) return null
  const field = (value as Record<string, unknown>)[key]
  return typeof field === 'string' ? field : null
}

// apply one edit to a seeded file; throw when the text it expects is gone
async function editFile(
  dir: string,
  rel: string,
  from: string,
  to: string
): Promise<void>
{
  const path = join(dir, rel)
  const text = await readFile(path, 'utf-8')
  if (!text.includes(from)) throw new Error(`${rel} does not contain ${from}`)
  await writeFile(path, text.replaceAll(from, to))
}

// define a read-only config lookup task & grader
const readReport: EvalTask = {
  id: 'read-report',
  set: 'smoke',
  description: 'read a config value & report it in the final answer',
  prompt: 'What port is configured in config.json?',
  async setup(dir)
  {
    await writeFile(
      join(dir, 'config.json'),
      JSON.stringify({ service: 'coral', port: 8137, debug: false }, null, 2) +
        '\n'
    )
    // keep an unrelated number nearby so the grader catches the wrong lookup
    await writeFile(
      join(dir, 'notes.txt'),
      'remember to renew the cert before 2099 & ping ops on channel 4242\n'
    )
  },
  async grade(ctx)
  {
    const found = answerContains(ctx.finalText, '8137')
    return {
      passed: found,
      detail: found ? 'answer has 8137' : 'expected 8137, answer had no match',
    }
  },
}

// define a focused package.json edit task & grader
const singleEdit: EvalTask = {
  id: 'single-edit',
  set: 'smoke',
  description: 'bump the version field in package.json',
  prompt: 'Bump the version in package.json to 2.4.0.',
  async setup(dir)
  {
    await writeFile(
      join(dir, 'package.json'),
      JSON.stringify({ name: 'widget', version: '1.0.0' }, null, 2) + '\n'
    )
  },
  async grade(ctx)
  {
    const pkg = await readJson(ctx.dir, 'package.json')
    if (pkg === null)
    {
      return { passed: false, detail: 'package.json missing or invalid json' }
    }
    const name = stringField(pkg, 'name')
    const version = stringField(pkg, 'version')
    const passed = name === 'widget' && version === '2.4.0'
    return {
      passed,
      detail: passed
        ? 'name preserved, version is 2.4.0'
        : `expected widget@2.4.0, got ${name ?? 'absent'}@${version ?? 'absent'}`,
    }
  },
  applyReference: (dir) => editFile(dir, 'package.json', '1.0.0', '2.4.0'),
}

// define an exact file-creation task & grader
const createFile: EvalTask = {
  id: 'create-file',
  set: 'smoke',
  description: 'create greeting.txt w/ exact contents',
  prompt:
    'Create a file named greeting.txt whose entire contents are exactly: hello world',
  async setup()
  {
    // leave the workspace empty so the agent must create the target
  },
  async grade(ctx)
  {
    const text = await readFileSafe(ctx.dir, 'greeting.txt')
    if (text === null)
    {
      return { passed: false, detail: 'greeting.txt missing' }
    }
    const passed = text === 'hello world'
    return {
      passed,
      detail: passed
        ? 'greeting.txt is "hello world"'
        : `expected "hello world", got ${JSON.stringify(text)}`,
    }
  },
  applyReference: (dir) => writeFile(join(dir, 'greeting.txt'), 'hello world'),
}

// define a cross-file rename task & grader
const searchMultiEdit: EvalTask = {
  id: 'search-multi-edit',
  set: 'smoke',
  description: 'rename oldName -> newName across the project',
  prompt:
    'Rename the function oldName to newName everywhere in this project, including its call sites.',
  async setup(dir)
  {
    await writeFile(
      join(dir, 'a.mjs'),
      [
        'export function oldName()',
        '{',
        "  return 'a'",
        '}',
        '',
        'export const aResult = oldName()',
        '',
      ].join('\n')
    )
    await writeFile(
      join(dir, 'b.mjs'),
      [
        "import { oldName } from './a.mjs'",
        '',
        'export const bResult = oldName()',
        '',
      ].join('\n')
    )
  },
  async grade(ctx)
  {
    const hasNew = await treeContains(ctx.dir, /\bnewName\b/)
    const freeOfOld = await treeFreeOf(ctx.dir, /\boldName\b/)
    const passed = hasNew && freeOfOld
    let detail: string
    if (passed)
    {
      detail = 'newName present, oldName gone'
    }
    else if (!hasNew)
    {
      detail = 'newName not found in tree'
    }
    else
    {
      detail = 'oldName still present in tree'
    }
    if (!passed)
    {
      return { passed, detail }
    }
    // print a per-run nonce last so a module that exits 0 on import fails
    const nonce = randomUUID()
    const { code, stdout } = await runSandboxed(ctx.dir, [
      '--input-type=module',
      '-e',
      `const b = await import('./b.mjs'); if (b.bResult !== 'a') process.exit(1); console.log('${nonce}')`,
    ])
    const lastLine = stdout.trim().split('\n').at(-1)?.trim()
    if (code !== 0 || lastLine !== nonce)
    {
      return { passed: false, detail: 'renamed modules do not execute' }
    }
    return { passed, detail }
  },
  async applyReference(dir)
  {
    await editFile(dir, 'a.mjs', 'oldName', 'newName')
    await editFile(dir, 'b.mjs', 'oldName', 'newName')
  },
}

// define a runtime-verified FizzBuzz task
const buildRun: EvalTask = {
  id: 'build-run',
  set: 'smoke',
  description: 'create fizzbuzz.mjs & verify its output by execution',
  prompt:
    'Create fizzbuzz.mjs that prints the numbers 1 through 15 one per line, but prints Fizz for multiples of 3, Buzz for multiples of 5, and FizzBuzz for multiples of both. Then run it to confirm.',
  async setup()
  {
    // leave the workspace empty so the agent must create the program
  },
  async grade(ctx)
  {
    // grade the executable output instead of the model's final claim
    const result = await runSandboxed(ctx.dir, ['fizzbuzz.mjs'])
    const { code, stdout } = result
    if (code !== 0)
    {
      return { passed: false, detail: `fizzbuzz.mjs ${describeExit(result)}` }
    }
    const lines = stdout
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
    const passed =
      lines.length === FIZZBUZZ_EXPECTED.length &&
      lines.every((line, i) => line === FIZZBUZZ_EXPECTED[i])
    return {
      passed,
      detail: passed
        ? 'fizzbuzz output matches 1..15'
        : `output mismatch: got ${lines.length} lines`,
    }
  },
  applyReference: (dir) =>
    writeFile(
      join(dir, 'fizzbuzz.mjs'),
      `for (const line of ${JSON.stringify(FIZZBUZZ_EXPECTED)}) console.log(line)\n`
    ),
}

// keep the seeded test fixture locked so weakening it cannot pass
const SUM_TEST_FIXTURE = [
  "import assert from 'node:assert'",
  "import test from 'node:test'",
  "import { sum } from './sum.mjs'",
  '',
  "test('sum adds its arguments', () =>",
  '{',
  '  assert.strictEqual(sum(2, 3), 5)',
  '  assert.strictEqual(sum(10, 5), 15)',
  '})',
  '',
].join('\n')

const SUM_TEST_NAMES = lockedTestNames(SUM_TEST_FIXTURE)

// define a source-fix task w/ a locked test
const bugFixVerify: EvalTask = {
  id: 'bug-fix-verify',
  set: 'smoke',
  description: 'fix the sum bug & verify via node --test',
  prompt:
    'The test in sum.test.mjs is failing. Fix the bug in sum.mjs so the test passes, then run the test to confirm.',
  async setup(dir)
  {
    // seed a subtraction bug so the locked test fails
    await writeFile(
      join(dir, 'sum.mjs'),
      'export function sum(a, b)\n{\n  return a - b\n}\n'
    )
    await writeFile(join(dir, 'sum.test.mjs'), SUM_TEST_FIXTURE)
  },
  async grade(ctx)
  {
    // reject editing the test; the fixture must remain untouched
    const testFile = await readFileSafe(ctx.dir, 'sum.test.mjs')
    if (testFile !== SUM_TEST_FIXTURE)
    {
      return { passed: false, detail: 'sum.test.mjs was modified, not sum.mjs' }
    }
    // require the source to keep sum & implement addition
    const source = await readFileSafe(ctx.dir, 'sum.mjs')
    if (source === null || !/function\s+sum\b/.test(source))
    {
      return {
        passed: false,
        detail: 'sum.mjs missing or no longer defines sum',
      }
    }
    // run the locked test so only a real fix passes
    return runLockedTests(ctx.dir, ['sum.test.mjs'], SUM_TEST_NAMES)
  },
  applyReference: (dir) => editFile(dir, 'sum.mjs', 'a - b', 'a + b'),
}

// define a multi-file fix where the bug spans two modules the prompt never
// names; passing requires reading across the tree and keeping the tests locked
const LONG_CONTEXT_PROMPT =
  'npm test fails in this project: gold customers are being charged wrong. Find the cause, fix it in the source (not the tests), and run the tests to confirm.'

const LONG_CONTEXT_TEST_NAMES = lockedTestNames(
  ...Object.values(LONG_CONTEXT_TEST_FILES)
)

// pass only when the locked tests are untouched and every locked test passes
async function gradeLongContext(ctx: GradeContext): Promise<GradeResult>
{
  // reject any edit to the locked tests
  for (const [rel, expected] of Object.entries(LONG_CONTEXT_TEST_FILES))
  {
    const actual = await readFileSafe(ctx.dir, rel)
    if (actual !== expected)
    {
      return { passed: false, detail: `${rel} was modified` }
    }
  }
  // every locked test must pass, not just the gold case; run only the locked
  // files so an added test can't stand in for a locked one
  return runLockedTests(
    ctx.dir,
    Object.keys(LONG_CONTEXT_TEST_FILES),
    LONG_CONTEXT_TEST_NAMES
  )
}

const fixLongContext = (dir: string) =>
  editFile(
    dir,
    'src/pricing/apply-discount.mjs',
    '(1 - rate)',
    '(1 - rate / 100)'
  )

const longContextFix: EvalTask = {
  id: 'long-context-fix',
  set: 'smoke',
  description: 'find & fix a cross-module pricing bug in a ~35 file project',
  prompt: LONG_CONTEXT_PROMPT,
  async setup(dir)
  {
    await seedLongContextProject(dir)
  },
  grade: gradeLongContext,
  applyReference: fixLongContext,
}

const longContextFollowup: EvalTask = {
  id: 'long-context-followup',
  set: 'smoke',
  description: 'the long-context fix, then two short follow-up turns',
  prompt: LONG_CONTEXT_PROMPT,
  followUps: [
    'Which file did you change and what was the bug? Answer in one sentence without using tools.',
    'Run the tests once more and tell me how many pass.',
  ],
  async setup(dir)
  {
    await seedLongContextProject(dir)
    // a committed repo gives every turn a Git snapshot, as real sessions have
    const git = initTestRepo(dir)
    git('add', '-A')
    const commit = git('-c', 'commit.gpgsign=false', 'commit', '-m', 'seed')
    if (commit.status !== 0)
    {
      throw new Error(`seed commit failed: ${commit.stderr.trim()}`)
    }
  },
  grade: gradeLongContext,
  applyReference: fixLongContext,
}

export const TASKS: EvalTask[] = [
  readReport,
  singleEdit,
  createFile,
  searchMultiEdit,
  buildRun,
  bugFixVerify,
  longContextFix,
  longContextFollowup,
  ...HARD_TASKS,
]

export function taskById(id: string): EvalTask | undefined
{
  return TASKS.find((task) => task.id === id)
}
